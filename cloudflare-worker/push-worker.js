/**
 * cloudflare-worker/push-worker.js
 * Cloudflare Worker gửi Web Push (VAPID + RFC 8291 aes128gcm) không cần thư viện ngoài.
 *
 * Biến môi trường cần cấu hình trong Cloudflare Worker Settings -> Variables & Secrets:
 * - KV Namespace Binding: PUSH_SUBS
 * - Secret (encrypted): VAPID_PRIVATE_JWK  (JSON JWK của khóa riêng P-256)
 * - Plaintext Variable: VAPID_PUBLIC_KEY   (Khóa công khai Base64URL)
 * - Plaintext Variable (tùy chọn): FIREBASE_API_KEY, FIREBASE_PROJECT_ID, ADMIN_UID, ADMIN_EMAIL
 */

const DEFAULT_FIREBASE_API_KEY = "AIzaSyBnto8gvDBgSTQjXeWZ0PPsVegfYWZQ__c";
const DEFAULT_FIREBASE_PROJECT_ID = "dangkycom-f7ebe";
const DEFAULT_ADMIN_UID = "pt7EdnYXI9g3gYiWkSRkoONYIE52";
const DEFAULT_ADMIN_EMAIL = "admin@dangkycom.local";

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Expose-Headers": "Date"
};

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            ...CORS_HEADERS
        }
    });
}

function base64UrlEncode(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = "";
    for (let i = 0; i < arr.length; i++) {
        binary += String.fromCharCode(arr[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str) {
    const padded = String(str).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(str).length + 3) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i);
    }
    return out;
}

function concatBytes(...arrays) {
    const total = arrays.reduce((sum, a) => sum + a.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const arr of arrays) {
        out.set(arr, offset);
        offset += arr.length;
    }
    return out;
}

async function hmacSha256(keyBytes, dataBytes) {
    const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
    return new Uint8Array(sig);
}

async function hkdfExpand(prk, info, length) {
    const infoWithCounter = concatBytes(info, new Uint8Array([1]));
    const block = await hmacSha256(prk, infoWithCounter);
    return block.slice(0, length);
}

async function createVapidAuthHeader(endpoint, env) {
    const url = new URL(endpoint);
    const aud = `${url.protocol}//${url.host}`;
    const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
    const sub = env.VAPID_SUBJECT || "mailto:admin@dangkycom.local";

    const enc = new TextEncoder();
    const headerB64 = base64UrlEncode(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
    const payloadB64 = base64UrlEncode(enc.encode(JSON.stringify({ aud, exp, sub })));
    const unsigned = `${headerB64}.${payloadB64}`;

    const privJwk = typeof env.VAPID_PRIVATE_JWK === "string"
        ? JSON.parse(env.VAPID_PRIVATE_JWK)
        : env.VAPID_PRIVATE_JWK;

    const signingKey = await crypto.subtle.importKey(
        "jwk",
        privJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"]
    );
    const signatureBuf = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        signingKey,
        enc.encode(unsigned)
    );
    const jwt = `${unsigned}.${base64UrlEncode(new Uint8Array(signatureBuf))}`;
    return `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`;
}

// Mã hóa payload theo chuẩn RFC 8291 (aes128gcm)
async function encryptWebPushPayload(subscription, payloadObj) {
    const enc = new TextEncoder();
    const plaintext = enc.encode(JSON.stringify(payloadObj));

    const uaPublicBytes = base64UrlDecode(subscription.keys.p256dh);
    const authSecret = base64UrlDecode(subscription.keys.auth);

    const uaPublicKey = await crypto.subtle.importKey(
        "raw",
        uaPublicBytes,
        { name: "ECDH", namedCurve: "P-256" },
        false,
        []
    );

    const asKeyPair = await crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        true,
        ["deriveBits"]
    );
    const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));
    const sharedSecret = new Uint8Array(
        await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublicKey }, asKeyPair.privateKey, 256)
    );

    const salt = crypto.getRandomValues(new Uint8Array(16));

    // RFC 8291 Key Schedule
    const prkKey = await hmacSha256(authSecret, sharedSecret);
    const keyInfo = concatBytes(enc.encode("WebPush: info\0"), uaPublicBytes, asPublicBytes);
    const ikm = await hkdfExpand(prkKey, keyInfo, 32);

    const prk = await hmacSha256(salt, ikm);
    const cek = await hkdfExpand(prk, enc.encode("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdfExpand(prk, enc.encode("Content-Encoding: nonce\0"), 12);

    const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
    const paddedPlaintext = concatBytes(plaintext, new Uint8Array([2]));
    const ciphertext = new Uint8Array(
        await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, paddedPlaintext)
    );

    const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.length);
    header.set(salt, 0);
    new DataView(header.buffer).setUint32(16, 4096, false);
    header[20] = asPublicBytes.length;
    header.set(asPublicBytes, 21);

    return concatBytes(header, ciphertext);
}

function normalizeRole(role) {
    const clean = String(role || "").trim().toLowerCase();
    if (clean === "admin") return "Admin";
    if (clean === "cha" || clean === "cha/thầy" || clean === "cha/thay" || clean === "priest") return "Cha";
    return "Dự tu";
}

function canRoleAccessRoom(role, roomId) {
    const norm = normalizeRole(role);
    if (norm === "Admin") return true;
    if (roomId === "general") return true;
    if (roomId === "priests") return norm === "Cha";
    if (roomId === "dutu") return norm === "Dự tu";
    return false;
}

function readFirestoreStringField(docJson, fieldName) {
    const fields = docJson && docJson.fields ? docJson.fields : {};
    const f = fields[fieldName];
    if (!f) return null;
    if (f.stringValue !== undefined) return f.stringValue;
    if (f.integerValue !== undefined) return Number(f.integerValue);
    return null;
}

async function verifyFirebaseUser(request, env) {
    const authHeader = request.headers.get("Authorization") || "";
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!idToken) return null;

    const apiKey = env.FIREBASE_API_KEY || DEFAULT_FIREBASE_API_KEY;
    const projectId = env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID;
    const adminUid = env.ADMIN_UID || DEFAULT_ADMIN_UID;
    const adminEmail = env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL;

    const lookupRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken })
    });
    if (!lookupRes.ok) return null;

    const lookupJson = await lookupRes.json();
    const user = lookupJson && Array.isArray(lookupJson.users) ? lookupJson.users[0] : null;
    if (!user || !user.localId) return null;

    const uid = user.localId;
    const email = String(user.email || "").toLowerCase();
    if (uid === adminUid || email === adminEmail.toLowerCase()) {
        return { uid, role: "Admin", senderKey: "admin", memberId: 0 };
    }

    const baseDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;
    const linkRes = await fetch(`${baseDocUrl}/auth_links/${encodeURIComponent(uid)}`, {
        headers: { Authorization: `Bearer ${idToken}` }
    });
    if (!linkRes.ok) return null;

    const linkDoc = await linkRes.json();
    const memberId = readFirestoreStringField(linkDoc, "memberId");
    if (memberId === null) return null;

    let memberRes = await fetch(`${baseDocUrl}/members/${encodeURIComponent("member_" + memberId)}`, {
        headers: { Authorization: `Bearer ${idToken}` }
    });
    if (!memberRes.ok) {
        memberRes = await fetch(`${baseDocUrl}/members/${encodeURIComponent(String(memberId))}`, {
            headers: { Authorization: `Bearer ${idToken}` }
        });
    }
    if (!memberRes.ok) return null;

    const memberDoc = await memberRes.json();
    const role = normalizeRole(readFirestoreStringField(memberDoc, "role"));
    return {
        uid,
        role,
        senderKey: `member_${memberId}`,
        memberId: Number(memberId)
    };
}

async function listAllSubscriptions(kv) {
    const out = [];
    let cursor = undefined;
    do {
        const page = await kv.list({ prefix: "sub_", cursor });
        const values = await Promise.all(
            page.keys.map(async (k) => {
                const raw = await kv.get(k.name);
                if (!raw) return null;
                try {
                    return { key: k.name, ...JSON.parse(raw) };
                } catch (e) {
                    return null;
                }
            })
        );
        values.forEach(v => { if (v) out.push(v); });
        cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return out;
}

const VISIT_KV_PREFIX = "visit_day_";
const MAX_RECENT_VISITS_PER_DAY = 150;
const MAX_UNIQUE_DEVICES_PER_DAY = 500;
const TURNSTILE_VISIT_ACTION = "visit";

async function verifyTurnstileToken(token, request, env, expectedAction = TURNSTILE_VISIT_ACTION) {
    const secret = env.TURNSTILE_SECRET;
    if (!secret) {
        // Nếu chưa cấu hình secret thì bỏ qua xác minh
        return { ok: true, skipped: true };
    }
    const expectedHostnames = new Set(
        String(env.TURNSTILE_HOSTNAMES || "")
            .split(",")
            .map(h => h.trim().toLowerCase())
            .filter(Boolean)
    );
    if (
        typeof token !== "string" ||
        token.length === 0 ||
        token.length > 2048 ||
        expectedHostnames.size === 0
    ) {
        return { ok: false, error: "Turnstile verification required" };
    }

    const clientIp = request.headers.get("CF-Connecting-IP") || "";
    try {
        const params = new URLSearchParams({
            secret,
            response: token
        });
        if (clientIp) params.set("remoteip", clientIp);

        const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            signal: AbortSignal.timeout(10000),
            body: params
        });
        if (!r.ok) {
            return { ok: false, error: `Siteverify HTTP ${r.status}` };
        }
        const result = await r.json();
        const hostname = String((result && result.hostname) || "").toLowerCase();
        if (
            !result ||
            result.success !== true ||
            result.action !== expectedAction ||
            !expectedHostnames.has(hostname)
        ) {
            return { ok: false, error: "Turnstile check failed" };
        }
        return { ok: true, hostname };
    } catch (e) {
        // Lỗi mạng hoặc phản hồi không hợp lệ -> chặn (fail closed)
        return { ok: false, error: "Turnstile verification error" };
    }
}

function getVnDateString(ms = Date.now()) {
    const vnMs = ms + 7 * 3600 * 1000;
    const d = new Date(vnMs);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function sanitizeShortText(value, maxLen = 120) {
    if (value === null || value === undefined) return "";
    return String(value).replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, maxLen);
}

function incrementBucket(obj, key, fallback = "Khác") {
    const cleanKey = sanitizeShortText(key || fallback, 48) || fallback;
    obj[cleanKey] = (Number(obj[cleanKey]) || 0) + 1;
}

function parseServerClientInfo(request) {
    const cf = request.cf || {};
    const h = request.headers;
    const chModel = sanitizeShortText((h.get("Sec-CH-UA-Model") || "").replace(/^"|"$/g, ""), 60);
    const chPlatform = sanitizeShortText((h.get("Sec-CH-UA-Platform") || "").replace(/^"|"$/g, ""), 40);
    const chPlatformVersion = sanitizeShortText((h.get("Sec-CH-UA-Platform-Version") || "").replace(/^"|"$/g, ""), 24);
    const ua = sanitizeShortText(h.get("User-Agent") || "", 240);

    return {
        country: sanitizeShortText(cf.country || "", 8),
        city: sanitizeShortText(cf.city || "", 60),
        region: sanitizeShortText(cf.region || "", 60),
        colo: sanitizeShortText(cf.colo || "", 12),
        isp: sanitizeShortText(cf.asOrganization || "", 80),
        httpProtocol: sanitizeShortText(cf.httpProtocol || "", 16),
        chModel,
        chPlatform,
        chPlatformVersion,
        ua
    };
}

function createEmptyVisitDay(dateStr) {
    return {
        date: dateStr,
        total: 0,
        uniqueCount: 0,
        deviceIds: [],
        byDeviceType: {},
        byOS: {},
        byBrowser: {},
        byView: {},
        recent: []
    };
}

async function recordVisit(request, env) {
    let body = {};
    try {
        body = await request.json();
    } catch (e) {
        return jsonResponse({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    // Xác minh chống bot/AI bằng Cloudflare Turnstile (server-side Siteverify)
    const tsCheck = await verifyTurnstileToken(body.turnstileToken, request, env, TURNSTILE_VISIT_ACTION);
    if (!tsCheck.ok) {
        return jsonResponse({ ok: false, error: "Forbidden" }, 403);
    }

    const now = Date.now();
    const dateStr = getVnDateString(now);
    const kvKey = `${VISIT_KV_PREFIX}${dateStr}`;
    const serverInfo = parseServerClientInfo(request);

    // Nếu người dùng đã đăng nhập và có token hợp lệ thì gắn thông tin người dùng (không cho giả mạo)
    let userInfo = null;
    const authHeader = request.headers.get("Authorization") || "";
    if (authHeader.startsWith("Bearer ")) {
        try {
            const caller = await verifyFirebaseUser(request, env);
            if (caller) {
                const displayName = sanitizeShortText(body.userName || "", 60);
                userInfo = {
                    role: caller.role,
                    memberId: caller.memberId || 0,
                    name: displayName || (caller.role === "Admin" ? "Admin" : `Thành viên #${caller.memberId}`)
                };
            }
        } catch (e) {
            userInfo = null;
        }
    }

    const deviceId = sanitizeShortText(body.deviceId || "", 64).replace(/[^a-zA-Z0-9_-]/g, "");
    const deviceType = sanitizeShortText(body.deviceType || "Không rõ", 24) || "Không rõ";
    const osName = sanitizeShortText(body.os || serverInfo.chPlatform || "Không rõ", 48) || "Không rõ";
    const osBucket = sanitizeShortText(osName.split(" ")[0] || osName, 24) || "Khác";
    const browserName = sanitizeShortText(body.browser || "Không rõ", 48) || "Không rõ";
    const browserBucket = sanitizeShortText(browserName.split(" ")[0] || browserName, 24) || "Khác";
    const modelFromClient = sanitizeShortText(body.deviceModel || serverInfo.chModel || "", 80);
    const deviceName = sanitizeShortText(body.deviceName || modelFromClient || osName || "Thiết bị không rõ", 90);
    const view = sanitizeShortText(body.view || "#login", 40) || "#login";

    const visitRecord = {
        at: now,
        deviceId: deviceId || "",
        deviceName,
        deviceModel: modelFromClient,
        deviceType,
        os: osName,
        browser: browserName,
        screen: sanitizeShortText(body.screen || "", 40),
        cpuCores: Number.isFinite(Number(body.cpuCores)) && Number(body.cpuCores) > 0 ? Number(body.cpuCores) : null,
        ramGb: Number.isFinite(Number(body.ramGb)) && Number(body.ramGb) > 0 ? Number(body.ramGb) : null,
        network: sanitizeShortText(body.network || "", 24),
        language: sanitizeShortText(body.language || "", 16),
        isPwa: Boolean(body.isPwa),
        view,
        referrer: sanitizeShortText(body.referrer || "", 80),
        country: serverInfo.country,
        city: serverInfo.city,
        region: serverInfo.region,
        colo: serverInfo.colo,
        isp: serverInfo.isp,
        user: userInfo
    };

    let dayData = createEmptyVisitDay(dateStr);
    const raw = await env.PUSH_SUBS.get(kvKey);
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object") {
                dayData = {
                    ...createEmptyVisitDay(dateStr),
                    ...parsed,
                    deviceIds: Array.isArray(parsed.deviceIds) ? parsed.deviceIds : [],
                    byDeviceType: parsed.byDeviceType && typeof parsed.byDeviceType === "object" ? parsed.byDeviceType : {},
                    byOS: parsed.byOS && typeof parsed.byOS === "object" ? parsed.byOS : {},
                    byBrowser: parsed.byBrowser && typeof parsed.byBrowser === "object" ? parsed.byBrowser : {},
                    byView: parsed.byView && typeof parsed.byView === "object" ? parsed.byView : {},
                    recent: Array.isArray(parsed.recent) ? parsed.recent : []
                };
            }
        } catch (e) {
            dayData = createEmptyVisitDay(dateStr);
        }
    }

    dayData.total = (Number(dayData.total) || 0) + 1;
    if (deviceId) {
        if (!dayData.deviceIds.includes(deviceId)) {
            if (dayData.deviceIds.length < MAX_UNIQUE_DEVICES_PER_DAY) {
                dayData.deviceIds.push(deviceId);
            }
            dayData.uniqueCount = (Number(dayData.uniqueCount) || 0) + 1;
        }
    }

    incrementBucket(dayData.byDeviceType, deviceType, "Không rõ");
    incrementBucket(dayData.byOS, osBucket, "Khác");
    incrementBucket(dayData.byBrowser, browserBucket, "Khác");
    incrementBucket(dayData.byView, view, "#login");

    dayData.recent.unshift(visitRecord);
    if (dayData.recent.length > MAX_RECENT_VISITS_PER_DAY) {
        dayData.recent = dayData.recent.slice(0, MAX_RECENT_VISITS_PER_DAY);
    }

    await env.PUSH_SUBS.put(kvKey, JSON.stringify(dayData));
    return jsonResponse({ ok: true, date: dateStr, totalToday: dayData.total });
}

async function getVisitStats(kv, daysParam) {
    const days = Math.max(1, Math.min(30, Number(daysParam) || 7));
    const now = Date.now();
    const dateKeys = [];
    for (let i = 0; i < days; i++) {
        dateKeys.push(getVnDateString(now - i * 24 * 3600 * 1000));
    }

    const dayValues = await Promise.all(
        dateKeys.map(async (dateStr) => {
            const raw = await kv.get(`${VISIT_KV_PREFIX}${dateStr}`);
            if (!raw) return null;
            try {
                return JSON.parse(raw);
            } catch (e) {
                return null;
            }
        })
    );

    let totalVisits = 0;
    const uniqueDeviceSet = new Set();
    const byDeviceType = {};
    const byOS = {};
    const byBrowser = {};
    const byView = {};
    const daily = [];
    const recent = [];

    const mergeBuckets = (target, source) => {
        if (!source || typeof source !== "object") return;
        for (const [k, v] of Object.entries(source)) {
            target[k] = (Number(target[k]) || 0) + (Number(v) || 0);
        }
    };

    for (let i = 0; i < dateKeys.length; i++) {
        const dateStr = dateKeys[i];
        const d = dayValues[i];
        if (!d) {
            daily.push({ date: dateStr, total: 0, uniqueDevices: 0 });
            continue;
        }
        const dayTotal = Number(d.total) || 0;
        const ids = Array.isArray(d.deviceIds) ? d.deviceIds : [];
        ids.forEach(id => { if (id) uniqueDeviceSet.add(id); });
        totalVisits += dayTotal;
        daily.push({
            date: dateStr,
            total: dayTotal,
            uniqueDevices: ids.length || Number(d.uniqueCount) || 0
        });
        mergeBuckets(byDeviceType, d.byDeviceType);
        mergeBuckets(byOS, d.byOS);
        mergeBuckets(byBrowser, d.byBrowser);
        mergeBuckets(byView, d.byView);
        if (Array.isArray(d.recent)) {
            d.recent.forEach(item => recent.push(item));
        }
    }

    recent.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));

    return {
        ok: true,
        days,
        today: dateKeys[0],
        todayVisits: daily[0] ? daily[0].total : 0,
        totalVisits,
        uniqueDevices: uniqueDeviceSet.size,
        byDeviceType,
        byOS,
        byBrowser,
        byView,
        daily,
        recent: recent.slice(0, 200)
    };
}

async function clearVisitDays(kv, keepDays = 30) {
    const keep = Math.max(0, Math.min(365, Number(keepDays) || 0));
    const cutoffDate = keep > 0 ? getVnDateString(Date.now() - keep * 24 * 3600 * 1000) : "9999-99-99";
    let cursor = undefined;
    let deleted = 0;

    do {
        const page = await kv.list({ prefix: VISIT_KV_PREFIX, cursor });
        const toDelete = page.keys.filter(k => {
            const dStr = k.name.slice(VISIT_KV_PREFIX.length);
            return dStr < cutoffDate;
        });
        await Promise.all(toDelete.map(k => kv.delete(k.name)));
        deleted += toDelete.length;
        cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);

    return { ok: true, deleted, keepDays: keep };
}

export default {
    async fetch(request, env) {
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        const url = new URL(request.url);
        const path = url.pathname;

        if (request.method === "GET" && (path === "/" || path === "/health")) {
            return jsonResponse({
                ok: true,
                service: "dangkycom-web-push",
                serverTimeMs: Date.now(),
                configured: Boolean(env.PUSH_SUBS && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK),
                analytics: Boolean(env.PUSH_SUBS),
                turnstile: Boolean(env.TURNSTILE_SECRET)
            });
        }

        // Ghi nhận lượt truy cập & thông tin thiết bị (công khai cho cả trang QR chưa đăng nhập)
        if (request.method === "POST" && path === "/visit") {
            if (!env.PUSH_SUBS) {
                return jsonResponse({ ok: false, error: "Worker thiếu PUSH_SUBS KV" }, 500);
            }
            return recordVisit(request, env);
        }

        if (!env.PUSH_SUBS) {
            return jsonResponse({ ok: false, error: "Worker thiếu PUSH_SUBS KV" }, 500);
        }

        // Xem thống kê lượt truy cập (chỉ Admin)
        if (request.method === "GET" && path === "/visits") {
            const caller = await verifyFirebaseUser(request, env);
            if (!caller) return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
            if (caller.role !== "Admin") return jsonResponse({ ok: false, error: "Forbidden" }, 403);
            const days = url.searchParams.get("days") || "7";
            const stats = await getVisitStats(env.PUSH_SUBS, days);
            return jsonResponse(stats);
        }

        // Dọn dẹp log lượt truy cập cũ (chỉ Admin)
        if (request.method === "POST" && path === "/visits/clear") {
            const caller = await verifyFirebaseUser(request, env);
            if (!caller) return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
            if (caller.role !== "Admin") return jsonResponse({ ok: false, error: "Forbidden" }, 403);
            let body = {};
            try { body = await request.json(); } catch (e) {}
            const keepDays = body && body.keepDays !== undefined ? Number(body.keepDays) : 30;
            const res = await clearVisitDays(env.PUSH_SUBS, keepDays);
            return jsonResponse(res);
        }

        if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) {
            return jsonResponse({ ok: false, error: "Worker thiếu VAPID keys" }, 500);
        }

        const caller = await verifyFirebaseUser(request, env);
        if (!caller) {
            return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
        }

        if (request.method === "POST" && path === "/subscribe") {
            const body = await request.json();
            const sub = body && body.subscription;
            const deviceId = String((body && body.deviceId) || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
            if (!deviceId || !sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
                return jsonResponse({ ok: false, error: "Invalid subscription payload" }, 400);
            }

            await env.PUSH_SUBS.put(`sub_${deviceId}`, JSON.stringify({
                deviceId,
                uid: caller.uid,
                senderKey: caller.senderKey,
                role: caller.role,
                endpoint: sub.endpoint,
                keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
                updatedAt: Date.now()
            }));
            return jsonResponse({ ok: true, role: caller.role });
        }

        if (request.method === "POST" && path === "/unsubscribe") {
            const body = await request.json();
            const deviceId = String((body && body.deviceId) || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
            if (deviceId) {
                const raw = await env.PUSH_SUBS.get(`sub_${deviceId}`);
                if (raw) {
                    const existing = JSON.parse(raw);
                    if (existing.uid === caller.uid || caller.role === "Admin") {
                        await env.PUSH_SUBS.delete(`sub_${deviceId}`);
                    }
                }
            }
            return jsonResponse({ ok: true });
        }

        if (request.method === "POST" && path === "/send-chat") {
            const body = await request.json();
            const roomId = String((body && body.roomId) || "");
            const msg = body && body.message;
            const callerDeviceId = String((body && body.deviceId) || "");

            if (!["general", "dutu", "priests"].includes(roomId)) {
                return jsonResponse({ ok: false, error: "Invalid roomId" }, 400);
            }
            if (!canRoleAccessRoom(caller.role, roomId)) {
                return jsonResponse({ ok: false, error: "Forbidden for room" }, 403);
            }
            if (!msg || !msg.text) {
                return jsonResponse({ ok: false, error: "Missing message text" }, 400);
            }

            const roomLabels = {
                general: "🌐 Nhóm Chung",
                dutu: "👤 Nhóm Dự Tu",
                priests: "⛪ Nhóm Cha/Thầy"
            };
            const nickPart = msg.senderNickname ? ` (${msg.senderNickname})` : "";
            const pushPayload = {
                roomId,
                title: `${roomLabels[roomId]} • ${msg.senderName || "Thành viên"}${nickPart}`,
                body: String(msg.text).slice(0, 140),
                tag: `chat_msg_${msg.id || Date.now()}`
            };

            const subs = await listAllSubscriptions(env.PUSH_SUBS);
            const targets = subs.filter(s =>
                canRoleAccessRoom(s.role, roomId) &&
                s.deviceId !== callerDeviceId &&
                s.senderKey !== caller.senderKey
            );

            let sent = 0;
            let failed = 0;
            let pruned = 0;

            await Promise.all(targets.map(async (sub) => {
                try {
                    const authHeader = await createVapidAuthHeader(sub.endpoint, env);
                    const encryptedBody = await encryptWebPushPayload(sub, pushPayload);
                    const res = await fetch(sub.endpoint, {
                        method: "POST",
                        headers: {
                            Authorization: authHeader,
                            "Content-Encoding": "aes128gcm",
                            "Content-Type": "application/octet-stream",
                            TTL: "86400",
                            Urgency: "high"
                        },
                        body: encryptedBody
                    });
                    if (res.status === 201 || res.status === 200 || res.status === 202) {
                        sent++;
                    } else if (res.status === 404 || res.status === 410) {
                        pruned++;
                        await env.PUSH_SUBS.delete(sub.key);
                    } else {
                        failed++;
                    }
                } catch (e) {
                    failed++;
                }
            }));

            return jsonResponse({ ok: true, sent, failed, pruned });
        }

        return jsonResponse({ ok: false, error: "Not found" }, 404);
    }
};
