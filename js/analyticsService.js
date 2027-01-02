/**
 * analyticsService.js - Ghi nhận & tra cứu lượt truy cập, tên thiết bị và cấu hình máy qua Cloudflare Worker
 * Dùng chung Cloudflare Worker đã cấu hình trong PUSH_WORKER_CONFIG (không cần cài thư viện ngoài).
 */

/**
 * TurnstileGuard - Kiểm tra chống bot/AI ngầm bằng Cloudflare Turnstile (Managed + interaction-only).
 * Bình thường hoàn toàn ẩn (không hiện thông báo trên màn hình).
 * Chỉ hiện khung xác minh khi Cloudflare thực sự yêu cầu người dùng thao tác.
 */
const TurnstileGuard = {
    SITEKEY: "0x4AAAAAAHN04ma0k823TPce",
    ACTION: "visit",
    _scriptPromise: null,
    _widgetId: null,
    _tokenPromise: null,
    _resolveToken: null,
    _timeoutId: null,

    loadScript() {
        if (window.turnstile && typeof window.turnstile.render === "function") {
            return Promise.resolve(true);
        }
        if (this._scriptPromise) return this._scriptPromise;
        this._scriptPromise = new Promise((resolve) => {
            const existing = document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]');
            if (existing) {
                existing.addEventListener("load", () => resolve(Boolean(window.turnstile)), { once: true });
                existing.addEventListener("error", () => resolve(false), { once: true });
                setTimeout(() => resolve(Boolean(window.turnstile)), 8000);
                return;
            }
            const s = document.createElement("script");
            s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
            s.async = true;
            s.defer = true;
            s.onload = () => resolve(Boolean(window.turnstile));
            s.onerror = () => resolve(false);
            document.head.appendChild(s);
        });
        return this._scriptPromise;
    },

    setOverlayVisible(visible) {
        const el = document.getElementById("turnstileChallengeOverlay");
        if (!el) return;
        if (visible) {
            el.classList.remove("d-none");
        } else {
            el.classList.add("d-none");
        }
    },

    clearPendingTimeout() {
        if (this._timeoutId) {
            clearTimeout(this._timeoutId);
            this._timeoutId = null;
        }
    },

    finishToken(token) {
        this.clearPendingTimeout();
        this.setOverlayVisible(false);
        const resolver = this._resolveToken;
        this._resolveToken = null;
        this._tokenPromise = null;
        if (typeof resolver === "function") {
            resolver(token || "");
        }
    },

    async getToken(forceRefresh = false) {
        if (this._tokenPromise) return this._tokenPromise;

        const loaded = await this.loadScript();
        if (!loaded || !window.turnstile || typeof window.turnstile.render !== "function") {
            return "";
        }

        const mount = document.getElementById("turnstileWidgetMount");
        if (!mount) return "";

        this._tokenPromise = new Promise((resolve) => {
            this._resolveToken = resolve;
            this.clearPendingTimeout();
            this._timeoutId = setTimeout(() => {
                // Nếu kiểm tra ngầm không xong trong 15s (mạng chậm/chặn script), đóng gọn không treo web
                this.finishToken("");
            }, 15000);

            try {
                if (this._widgetId === null) {
                    this._widgetId = window.turnstile.render(mount, {
                        sitekey: this.SITEKEY,
                        action: this.ACTION,
                        appearance: "interaction-only",
                        "before-interactive-callback": () => {
                            // Chỉ hiện khung xác minh khi Cloudflare thực sự yêu cầu người dùng thao tác
                            this.clearPendingTimeout();
                            this.setOverlayVisible(true);
                        },
                        "after-interactive-callback": () => {
                            this.setOverlayVisible(false);
                        },
                        callback: (token) => {
                            this.finishToken(token);
                        },
                        "expired-callback": () => {
                            this.finishToken("");
                        },
                        "error-callback": () => {
                            this.finishToken("");
                        }
                    });
                } else if (forceRefresh || typeof window.turnstile.reset === "function") {
                    window.turnstile.reset(this._widgetId);
                }
            } catch (e) {
                this.finishToken("");
            }
        });

        return this._tokenPromise;
    }
};

const AnalyticsService = {
    DEVICE_ID_KEY: "meal_app_analytics_device_id",
    SESSION_TRACKED_KEY: "meal_app_visit_tracked_session",
    SESSION_USER_TRACKED_KEY: "meal_app_visit_tracked_user_sig",

    getWorkerUrl() {
        const staticUrl = (typeof PUSH_WORKER_CONFIG !== "undefined" && PUSH_WORKER_CONFIG.workerUrl)
            ? PUSH_WORKER_CONFIG.workerUrl
            : "";
        let localUrl = "";
        try {
            if (typeof DB !== "undefined" && typeof CONFIG !== "undefined" && CONFIG.STORAGE_KEYS && CONFIG.STORAGE_KEYS.PUSH_WORKER_URL) {
                localUrl = DB.get(CONFIG.STORAGE_KEYS.PUSH_WORKER_URL, "") || "";
            }
        } catch (e) {}
        return String(staticUrl || localUrl || "").trim().replace(/\/+$/, "");
    },

    getOrCreateDeviceId() {
        try {
            let id = localStorage.getItem(this.DEVICE_ID_KEY);
            if (!id) {
                const rand = Math.random().toString(36).slice(2, 10);
                id = `dv_${Date.now().toString(36)}_${rand}`;
                localStorage.setItem(this.DEVICE_ID_KEY, id);
            }
            return id;
        } catch (e) {
            return `dv_tmp_${Date.now().toString(36)}`;
        }
    },

    parseBrowserFromUA(ua) {
        if (!ua) return "Không rõ";
        let m;
        if ((m = ua.match(/EdgA?\/([\d.]+)/))) return `Edge ${m[1].split(".")[0]}`;
        if ((m = ua.match(/OPR\/([\d.]+)/))) return `Opera ${m[1].split(".")[0]}`;
        if ((m = ua.match(/SamsungBrowser\/([\d.]+)/))) return `Samsung Internet ${m[1].split(".")[0]}`;
        if ((m = ua.match(/CriOS\/([\d.]+)/))) return `Chrome ${m[1].split(".")[0]}`;
        if ((m = ua.match(/FxiOS\/([\d.]+)/))) return `Firefox ${m[1].split(".")[0]}`;
        if ((m = ua.match(/Zalo/i))) return "Zalo Browser";
        if ((m = ua.match(/FBAN|FBAV/i))) return "Facebook Browser";
        if ((m = ua.match(/Chrome\/([\d.]+)/))) return `Chrome ${m[1].split(".")[0]}`;
        if ((m = ua.match(/Firefox\/([\d.]+)/))) return `Firefox ${m[1].split(".")[0]}`;
        if ((m = ua.match(/Version\/([\d.]+).*Safari/))) return `Safari ${m[1].split(".")[0]}`;
        if (/Safari/i.test(ua)) return "Safari";
        return "Trình duyệt khác";
    },

    parseOsFromUA(ua) {
        if (!ua) return "Không rõ";
        let m;
        if ((m = ua.match(/Android ([\d.]+)/i))) return `Android ${m[1]}`;
        if ((m = ua.match(/OS ([\d_]+) like Mac OS X/i))) return `iOS ${m[1].replace(/_/g, ".")}`;
        if (/iPad/i.test(ua)) return "iPadOS";
        if (/Windows NT 10\.0/i.test(ua)) return "Windows 10/11";
        if (/Windows NT 6\.3/i.test(ua)) return "Windows 8.1";
        if (/Windows NT 6\.1/i.test(ua)) return "Windows 7";
        if ((m = ua.match(/Mac OS X ([\d_]+)/i))) return `macOS ${m[1].replace(/_/g, ".")}`;
        if (/CrOS/i.test(ua)) return "ChromeOS";
        if (/Linux/i.test(ua)) return "Linux";
        return "Hệ điều hành khác";
    },

    inferDeviceModelFromUA(ua) {
        if (!ua) return "";
        if (/iPhone/i.test(ua)) return "iPhone";
        if (/iPad/i.test(ua)) return "iPad";
        if (/Macintosh/i.test(ua)) return "Mac";
        if (/Windows/i.test(ua)) return "Windows PC";
        const androidMatch = ua.match(/Android\s[\d.]+;\s*([^;)]+?)(?:\s+Build\/|\))/i);
        if (androidMatch && androidMatch[1]) {
            return androidMatch[1].trim().slice(0, 60);
        }
        return "";
    },

    async collectDeviceInfo(viewOverride = "") {
        const ua = navigator.userAgent || "";
        let browser = this.parseBrowserFromUA(ua);
        let os = this.parseOsFromUA(ua);
        let deviceModel = this.inferDeviceModelFromUA(ua);
        let isMobile = /Mobi|Android|iPhone/i.test(ua);
        let isTablet = /iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua));

        // Client Hints API (Chrome/Edge/Android) giúp lấy tên/mã máy chính xác hơn
        try {
            if (navigator.userAgentData) {
                if (typeof navigator.userAgentData.mobile === "boolean") {
                    isMobile = navigator.userAgentData.mobile;
                }
                if (typeof navigator.userAgentData.getHighEntropyValues === "function") {
                    const hints = await navigator.userAgentData.getHighEntropyValues([
                        "model",
                        "platform",
                        "platformVersion",
                        "architecture",
                        "bitness"
                    ]);
                    if (hints.model) {
                        deviceModel = String(hints.model).trim();
                    }
                    if (hints.platform) {
                        let platVer = hints.platformVersion ? String(hints.platformVersion).split(".")[0] : "";
                        if (hints.platform === "Windows" && Number(platVer) >= 13) {
                            os = "Windows 11";
                        } else if (hints.platform === "Windows" && Number(platVer) > 0) {
                            os = "Windows 10";
                        } else if (platVer && platVer !== "0") {
                            os = `${hints.platform} ${platVer}`;
                        } else {
                            os = hints.platform;
                        }
                    }
                }
            }
        } catch (e) {}

        let deviceType = "Desktop";
        if (isTablet) {
            deviceType = "Tablet";
        } else if (isMobile) {
            deviceType = "Mobile";
        }

        const deviceName = deviceModel
            ? (deviceModel === "iPhone" || deviceModel === "iPad" || deviceModel === "Mac" || deviceModel === "Windows PC"
                ? `${deviceModel} (${os})`
                : `${deviceModel}`)
            : `${deviceType === "Mobile" ? "Điện thoại" : (deviceType === "Tablet" ? "Máy tính bảng" : "Máy tính")} (${os})`;

        const sw = window.screen && window.screen.width ? window.screen.width : 0;
        const sh = window.screen && window.screen.height ? window.screen.height : 0;
        const dpr = window.devicePixelRatio ? Math.round(window.devicePixelRatio * 10) / 10 : 1;
        const screenStr = (sw && sh) ? `${sw}×${sh}${dpr > 1 ? ` @${dpr}x` : ""}` : "";

        const cpuCores = navigator.hardwareConcurrency || null;
        const ramGb = navigator.deviceMemory || null;

        let network = "";
        try {
            const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
            if (conn && conn.effectiveType) {
                network = String(conn.effectiveType).toUpperCase();
            }
        } catch (e) {}

        let isPwa = false;
        try {
            isPwa = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
        } catch (e) {}

        let referrer = "";
        try {
            if (document.referrer) {
                const refUrl = new URL(document.referrer);
                if (refUrl.host && refUrl.host !== window.location.host) {
                    referrer = refUrl.host;
                }
            }
        } catch (e) {}

        const currentHash = String(viewOverride || window.location.hash || "#login").split("?")[0] || "#login";

        return {
            deviceId: this.getOrCreateDeviceId(),
            deviceName,
            deviceModel,
            deviceType,
            os,
            browser,
            screen: screenStr,
            cpuCores,
            ramGb,
            network,
            language: navigator.language || "",
            isPwa,
            view: currentHash,
            referrer
        };
    },

    async trackVisit(options = {}) {
        const workerUrl = this.getWorkerUrl();
        if (!workerUrl || (!workerUrl.startsWith("https://") && !workerUrl.startsWith("http://localhost"))) {
            return { ok: false, skipped: true, reason: "no_worker_url" };
        }

        const currentUser = (typeof AuthService !== "undefined" && typeof AuthService.getCurrentUser === "function")
            ? AuthService.getCurrentUser()
            : null;
        const userSig = currentUser
            ? `${currentUser.role || ""}:${currentUser.memberId || 0}:${currentUser.username || ""}`
            : "guest";

        const force = Boolean(options.force);
        if (!force) {
            try {
                const alreadyTrackedSession = sessionStorage.getItem(this.SESSION_TRACKED_KEY) === "1";
                const prevUserSig = sessionStorage.getItem(this.SESSION_USER_TRACKED_KEY) || "";
                // Mỗi phiên chỉ gửi 1 lần cho khách, hoặc gửi lại 1 lần duy nhất nếu vừa đăng nhập
                if (alreadyTrackedSession && (userSig === "guest" || prevUserSig === userSig)) {
                    return { ok: true, skipped: true, reason: "already_tracked_session" };
                }
            } catch (e) {}
        }

        try {
            const payload = await this.collectDeviceInfo(options.view || "");
            if (typeof TurnstileGuard !== "undefined" && typeof TurnstileGuard.getToken === "function") {
                const tsToken = await TurnstileGuard.getToken(Boolean(options.force || userSig !== "guest"));
                if (tsToken) {
                    payload.turnstileToken = tsToken;
                }
            }
            const headers = { "Content-Type": "application/json" };

            if (currentUser) {
                payload.userName = currentUser.fullName || currentUser.name || currentUser.username || "";
                const idToken = (typeof DB !== "undefined" && typeof DB.getFirebaseIdToken === "function")
                    ? await DB.getFirebaseIdToken()
                    : null;
                if (idToken) {
                    headers.Authorization = `Bearer ${idToken}`;
                }
            }

            const res = await fetch(`${workerUrl}/visit`, {
                method: "POST",
                headers,
                body: JSON.stringify(payload),
                keepalive: true
            });

            if (res.ok) {
                try {
                    sessionStorage.setItem(this.SESSION_TRACKED_KEY, "1");
                    sessionStorage.setItem(this.SESSION_USER_TRACKED_KEY, userSig);
                } catch (e) {}
                return await res.json();
            }
            return { ok: false, status: res.status };
        } catch (e) {
            return { ok: false, error: e.message || String(e) };
        }
    },

    async fetchStats(days = 7) {
        const workerUrl = this.getWorkerUrl();
        if (!workerUrl) {
            return { ok: false, error: "Chưa cấu hình Cloudflare Worker URL." };
        }
        const idToken = (typeof DB !== "undefined" && typeof DB.getFirebaseIdToken === "function")
            ? await DB.getFirebaseIdToken()
            : null;
        if (!idToken) {
            return { ok: false, error: "Bạn cần đăng nhập bằng tài khoản Admin." };
        }

        const safeDays = Math.max(1, Math.min(30, Number(days) || 7));
        const res = await fetch(`${workerUrl}/visits?days=${safeDays}`, {
            method: "GET",
            headers: {
                Authorization: `Bearer ${idToken}`
            }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            return {
                ok: false,
                status: res.status,
                error: data.error || (res.status === 404
                    ? "Cloudflare Worker chưa được cập nhật code thống kê (/visits). Hãy dán code mới từ cloudflare-worker/push-worker.js."
                    : `Lỗi máy chủ (${res.status})`)
            };
        }
        return data;
    },

    async clearOldStats(keepDays = 30) {
        const workerUrl = this.getWorkerUrl();
        if (!workerUrl) {
            return { ok: false, error: "Chưa cấu hình Cloudflare Worker URL." };
        }
        const idToken = (typeof DB !== "undefined" && typeof DB.getFirebaseIdToken === "function")
            ? await DB.getFirebaseIdToken()
            : null;
        if (!idToken) {
            return { ok: false, error: "Bạn cần đăng nhập bằng tài khoản Admin." };
        }

        const res = await fetch(`${workerUrl}/visits/clear`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${idToken}`
            },
            body: JSON.stringify({ keepDays })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            return { ok: false, error: data.error || `Lỗi máy chủ (${res.status})` };
        }
        return data;
    }
};
