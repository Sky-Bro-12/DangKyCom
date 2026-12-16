/**
 * notificationService.js - Dịch vụ thông báo và nhắc nhở đăng ký cơm
 * Hỗ trợ:
 * 1. Web Notifications API (Thông báo đẩy trên trình duyệt Desktop/Mobile)
 * 2. Âm thanh chuông báo (Web Audio API không cần file ngoài)
 * 3. Tích hợp Telegram Bot API & Webhook (Zalo/Discord/Lark)
 * 4. Quản lý mẫu tin nhắn nhắc nhở cho Zalo/Telegram
 */

const NotificationService = {
    STORAGE_CONFIG_KEY: "meal_reminder_bot_config",

    // Kiểm tra trình duyệt có hỗ trợ Web Notification không
    isNotificationSupported() {
        return "Notification" in window;
    },

    // Lấy quyền hiện tại: "default" | "granted" | "denied"
    getPermission() {
        if (!this.isNotificationSupported()) return "unsupported";
        return Notification.permission;
    },

    // Yêu cầu quyền thông báo từ người dùng
    async requestPermission() {
        if (!this.isNotificationSupported()) {
            return "unsupported";
        }
        try {
            const perm = await Notification.requestPermission();
            return perm;
        } catch (e) {
            console.error("Lỗi khi yêu cầu cấp quyền thông báo:", e);
            return "denied";
        }
    },

    // Bắn thông báo đẩy trên trình duyệt
    showBrowserNotification(title, body, options = {}) {
        if (!this.isNotificationSupported() || Notification.permission !== "granted") {
            return false;
        }

        try {
            const notif = new Notification(title, {
                body: body,
                icon: "assets/icon-192.png",
                badge: "assets/favicon-32x32.png",
                tag: options.tag || "meal-reminder",
                renotify: true,
                ...options
            });

            notif.onclick = () => {
                window.focus();
                if (typeof options.onClick === "function") {
                    options.onClick();
                } else if (options.url) {
                    window.location.hash = options.url;
                }
                notif.close();
            };

            // Kèm âm thanh chuông báo nhẹ
            if (options.sound !== false) {
                this.playReminderChime();
            }

            return true;
        } catch (e) {
            console.warn("Không thể hiển thị Web Notification:", e);
            return false;
        }
    },

    // Phát chuông báo nhẹ bằng Web Audio API (không cần tải file audio bên ngoài)
    playReminderChime() {
        try {
            const AudioContext = window.AudioContext || window.webkitAudioContext;
            if (!AudioContext) return;

            const ctx = new AudioContext();
            const now = ctx.currentTime;

            // Nốt 1
            const osc1 = ctx.createOscillator();
            const gain1 = ctx.createGain();
            osc1.type = "sine";
            osc1.frequency.setValueAtTime(587.33, now); // D5
            gain1.gain.setValueAtTime(0.15, now);
            gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
            osc1.connect(gain1);
            gain1.connect(ctx.destination);
            osc1.start(now);
            osc1.stop(now + 0.3);

            // Nốt 2 cao hơn
            const osc2 = ctx.createOscillator();
            const gain2 = ctx.createGain();
            osc2.type = "sine";
            osc2.frequency.setValueAtTime(880, now + 0.15); // A5
            gain2.gain.setValueAtTime(0.2, now + 0.15);
            gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.5);
            osc2.connect(gain2);
            gain2.connect(ctx.destination);
            osc2.start(now + 0.15);
            osc2.stop(now + 0.5);
        } catch (e) {
            // Trình duyệt có thể chặn autoplay nếu chưa có tương tác
        }
    },

    // ==========================================
    // CẤU HÌNH NHÓM ZALO & WEBHOOK
    // ==========================================
    getZaloConfig() {
        try {
            const raw = localStorage.getItem(this.STORAGE_CONFIG_KEY);
            return raw ? JSON.parse(raw) : {
                zaloGroupUrl: "",
                webhookUrl: ""
            };
        } catch (e) {
            return { zaloGroupUrl: "", webhookUrl: "" };
        }
    },

    saveZaloConfig(config) {
        localStorage.setItem(this.STORAGE_CONFIG_KEY, JSON.stringify(config));
    },

    // Tương thích ngược
    getBotConfig() {
        return this.getZaloConfig();
    },

    saveBotConfig(config) {
        this.saveZaloConfig(config);
    },

    // Gửi nhắc nhở tới nhóm Zalo (Sao chép tin nhắn + Mở nhóm Zalo / Zalo Web để dán ngay)
    async sendZaloReminder(messageText) {
        const config = this.getZaloConfig();

        // 1. Luôn sao chép nội dung tin nhắn nhắc nhở vào bộ nhớ tạm
        await this.copyToClipboard(messageText);

        // 2. Nếu có cấu hình Webhook URL, gửi thêm qua webhook
        if (config.webhookUrl) {
            this.sendWebhookMessage(messageText).catch(e => console.warn("Lỗi gửi webhook Zalo:", e));
        }

        // 3. Mở Zalo nhóm đích hoặc Zalo Web
        const targetUrl = config.zaloGroupUrl && config.zaloGroupUrl.trim()
            ? config.zaloGroupUrl.trim()
            : "https://chat.zalo.me/";

        window.open(targetUrl, "_blank");

        return {
            success: true,
            openedUrl: targetUrl,
            message: config.zaloGroupUrl
                ? "Đã sao chép tin nhắn nhắc nhở và mở nhóm Zalo! Hãy nhấn Ctrl + V để dán và gửi ngay."
                : "Đã sao chép tin nhắn và mở Zalo Web! Bạn hãy chọn nhóm cần nhắc rồi nhấn Ctrl + V để gửi."
        };
    },

    // Gửi tin nhắn qua Webhook tùy chọn (Zalo OA Webhook, Lark, Discord...)
    async sendWebhookMessage(messageText) {
        const config = this.getZaloConfig();
        if (!config.webhookUrl) {
            return {
                success: false,
                message: "Vui lòng cấu hình Webhook URL trước khi gửi!"
            };
        }

        try {
            const response = await fetch(config.webhookUrl.trim(), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    content: messageText,
                    text: messageText
                })
            });

            if (response.ok) {
                return { success: true, message: "Đã gửi thông báo qua Webhook thành công!" };
            } else {
                return { success: false, message: `Webhook trả về mã lỗi: ${response.status}` };
            }
        } catch (error) {
            return { success: false, message: `Lỗi mạng khi gọi Webhook: ${error.message}` };
        }
    },

    // Sao chép tin nhắn vào Clipboard
    async copyToClipboard(text) {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            } else {
                // Fallback cho trình duyệt cũ
                const textarea = document.createElement("textarea");
                textarea.value = text;
                textarea.style.position = "fixed";
                textarea.style.opacity = "0";
                document.body.appendChild(textarea);
                textarea.select();
                const successful = document.execCommand("copy");
                document.body.removeChild(textarea);
                return successful;
            }
        } catch (e) {
            console.error("Không thể sao chép vào bộ nhớ tạm:", e);
            return false;
        }
    },

    // ==========================================
    // 5. SERVICE WORKER & WEB PUSH NỀN (KHI ĐÓNG TRANG WEB)
    // ==========================================
    getOrCreateDeviceId() {
        const key = (typeof CONFIG !== "undefined" && CONFIG.STORAGE_KEYS && CONFIG.STORAGE_KEYS.PUSH_DEVICE_ID)
            ? CONFIG.STORAGE_KEYS.PUSH_DEVICE_ID
            : "meal_app_push_device_id";
        let id = "";
        try {
            id = localStorage.getItem(key) || "";
            if (!id) {
                id = `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
                localStorage.setItem(key, id);
            }
        } catch (e) {
            id = `dev_${Date.now()}`;
        }
        return id;
    },

    getPushWorkerUrl() {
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

    getVapidPublicKey() {
        return (typeof PUSH_WORKER_CONFIG !== "undefined" && PUSH_WORKER_CONFIG.vapidPublicKey)
            ? String(PUSH_WORKER_CONFIG.vapidPublicKey).trim()
            : "";
    },

    isBackgroundPushConfigured() {
        const url = this.getPushWorkerUrl();
        const key = this.getVapidPublicKey();
        return Boolean((url.startsWith("https://") || url.startsWith("http://localhost")) && key.length > 20);
    },

    urlBase64ToUint8Array(base64String) {
        const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
        const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
        const rawData = atob(base64);
        const outputArray = new Uint8Array(rawData.length);
        for (let i = 0; i < rawData.length; ++i) {
            outputArray[i] = rawData.charCodeAt(i);
        }
        return outputArray;
    },

    async registerServiceWorker() {
        if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
            return null;
        }
        try {
            const reg = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
            return reg;
        } catch (e) {
            console.warn("Không thể đăng ký Service Worker (sw.js):", e);
            return null;
        }
    },

    PUSH_SYNC_META_KEY: "meal_app_push_sub_synced",
    PUSH_SYNC_TTL_MS: 12 * 60 * 60 * 1000,

    async subscribeBackgroundPushAsync(force = false) {
        if (!this.isBackgroundPushConfigured()) {
            return { success: false, reason: "not_configured", message: "Chưa cấu hình link Cloudflare Push Worker." };
        }
        if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || typeof PushManager === "undefined") {
            return { success: false, reason: "unsupported", message: "Trình duyệt/máy này chưa hỗ trợ Web Push nền." };
        }
        if (this.getPermission() !== "granted") {
            return { success: false, reason: "no_permission", message: "Chưa cấp quyền thông báo trình duyệt." };
        }

        const idToken = (typeof DB !== "undefined" && typeof DB.getFirebaseIdToken === "function")
            ? await DB.getFirebaseIdToken()
            : null;
        if (!idToken) {
            return { success: false, reason: "no_auth_token", message: "Cần đăng nhập tài khoản để đăng ký nhận thông báo." };
        }

        const reg = await this.registerServiceWorker();
        if (!reg || !reg.pushManager) {
            return { success: false, reason: "sw_failed", message: "Không thể khởi tạo Service Worker." };
        }

        const readyReg = (navigator.serviceWorker.ready) ? await navigator.serviceWorker.ready : reg;
        let sub = await readyReg.pushManager.getSubscription();
        if (!sub) {
            sub = await readyReg.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: this.urlBase64ToUint8Array(this.getVapidPublicKey())
            });
        }

        const workerUrl = this.getPushWorkerUrl();
        const subJson = sub.toJSON ? sub.toJSON() : sub;
        const currentUser = (typeof AuthService !== "undefined" && typeof AuthService.getCurrentUser === "function")
            ? AuthService.getCurrentUser()
            : null;
        const userSig = currentUser ? `${currentUser.role || ""}:${currentUser.memberId || 0}:${currentUser.userName || ""}` : "";
        const endpoint = subJson && subJson.endpoint ? String(subJson.endpoint) : "";

        if (!force && endpoint) {
            try {
                const rawMeta = localStorage.getItem(this.PUSH_SYNC_META_KEY);
                const meta = rawMeta ? JSON.parse(rawMeta) : null;
                if (meta &&
                    meta.workerUrl === workerUrl &&
                    meta.endpoint === endpoint &&
                    meta.userSig === userSig &&
                    (Date.now() - Number(meta.syncedAt || 0)) < this.PUSH_SYNC_TTL_MS) {
                    return { success: true, cached: true };
                }
            } catch (e) {}
        }

        const res = await fetch(`${workerUrl}/subscribe`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${idToken}`
            },
            body: JSON.stringify({
                subscription: subJson,
                deviceId: this.getOrCreateDeviceId()
            })
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
            return { success: false, reason: "worker_error", message: data.error || "Không thể đăng ký nhận Push trên Worker." };
        }

        try {
            localStorage.setItem(this.PUSH_SYNC_META_KEY, JSON.stringify({
                workerUrl,
                endpoint,
                userSig,
                syncedAt: Date.now()
            }));
        } catch (e) {}

        return { success: true };
    },

    async unsubscribeBackgroundPushAsync() {
        try {
            localStorage.removeItem(this.PUSH_SYNC_META_KEY);
        } catch (e) {}
        if (!this.isBackgroundPushConfigured()) return { success: true };
        const idToken = (typeof DB !== "undefined" && typeof DB.getFirebaseIdToken === "function")
            ? await DB.getFirebaseIdToken()
            : null;
        if (!idToken) return { success: false };

        try {
            await fetch(`${this.getPushWorkerUrl()}/unsubscribe`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${idToken}`
                },
                body: JSON.stringify({ deviceId: this.getOrCreateDeviceId() })
            });
            return { success: true };
        } catch (e) {
            return { success: false };
        }
    },

    async sendBackgroundChatPushAsync(roomId, msgObj) {
        if (!this.isBackgroundPushConfigured()) return { ok: false, reason: "not_configured" };
        if (typeof navigator !== "undefined" && navigator.onLine === false) return { ok: false, reason: "offline" };

        const idToken = (typeof DB !== "undefined" && typeof DB.getFirebaseIdToken === "function")
            ? await DB.getFirebaseIdToken()
            : null;
        if (!idToken) return { ok: false, reason: "no_auth_token" };

        try {
            const safeText = (msgObj && msgObj.text && msgObj.text.trim())
                ? (msgObj.imageData ? `📷 [Ảnh] ${msgObj.text.trim()}` : msgObj.text.trim())
                : (msgObj && msgObj.imageData ? "📷 Đã gửi một hình ảnh" : "");
            const pushMsg = {
                id: msgObj.id,
                senderName: msgObj.senderName,
                senderNickname: msgObj.senderNickname || "",
                senderRole: msgObj.senderRole,
                text: safeText,
                createdAt: msgObj.createdAt
            };
            const res = await fetch(`${this.getPushWorkerUrl()}/send-chat`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${idToken}`
                },
                body: JSON.stringify({
                    roomId,
                    message: pushMsg,
                    deviceId: this.getOrCreateDeviceId()
                })
            });
            return await res.json().catch(() => ({ ok: res.ok }));
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }
};

