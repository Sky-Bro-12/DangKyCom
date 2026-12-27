/**
 * timeSimulator.js - Quản lý thời gian thực tế hệ thống (Production Mode)
 * Sử dụng 100% thời gian thực tế của thiết bị / trình duyệt, đảm bảo tính chính xác và an toàn cho dữ liệu thật.
 */

// Xóa triệt để các cờ và dữ liệu thời gian giả lập còn sót lại trong bộ nhớ
try {
    localStorage.removeItem("meal_app_simulated_time");
    localStorage.removeItem("meal_app_simulation_active");
} catch (e) {}

const TimeSimulator = {
    _serverOffsetMs: 0,
    _hasSyncedServerTime: false,
    _lastServerSyncAt: 0,
    _syncPromise: null,
    _syncSource: null,

    // Trả về thời gian chuẩn (đã bù chênh lệch với đồng hồ máy chủ nếu đã đồng bộ)
    now() {
        const offset = this._hasSyncedServerTime ? this._serverOffsetMs : 0;
        return new Date(Date.now() + offset);
    },

    isServerTimeSynced() {
        return Boolean(this._hasSyncedServerTime);
    },

    // Chênh lệch đồng hồ thiết bị so với máy chủ (dương = đồng hồ máy chạy nhanh hơn thực tế)
    getClockSkewMs() {
        return this._hasSyncedServerTime ? -this._serverOffsetMs : 0;
    },

    isDeviceClockSkewed(thresholdMs = 60000) {
        return this._hasSyncedServerTime && Math.abs(this._serverOffsetMs) >= thresholdMs;
    },

    getServerSyncInfo() {
        const skewMs = this.getClockSkewMs();
        return {
            synced: Boolean(this._hasSyncedServerTime),
            offsetMs: this._serverOffsetMs,
            skewMs,
            skewMinutes: Math.round(skewMs / 60000),
            source: this._syncSource,
            lastSyncedAt: this._lastServerSyncAt
        };
    },

    async syncServerTime(force = false) {
        if (typeof window === "undefined" || typeof fetch !== "function") {
            return { ok: false, reason: "unsupported" };
        }
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
            return { ok: false, reason: "offline" };
        }
        if (this._syncPromise) {
            return this._syncPromise;
        }
        const ageMs = Date.now() - this._lastServerSyncAt;
        if (!force && this._hasSyncedServerTime && ageMs < 60000) {
            return { ok: true, cached: true, offsetMs: this._serverOffsetMs };
        }

        this._syncPromise = (async () => {
            const applyOffset = (serverMs, source, rttMidMs) => {
                if (!Number.isFinite(serverMs) || serverMs <= 0) return false;
                const nextOffset = Math.round(serverMs - rttMidMs);
                const prevOffset = this._serverOffsetMs;
                const wasSynced = this._hasSyncedServerTime;
                this._serverOffsetMs = nextOffset;
                this._hasSyncedServerTime = true;
                this._lastServerSyncAt = Date.now();
                this._syncSource = source;

                if (!wasSynced || Math.abs(nextOffset - prevOffset) >= 10000) {
                    try {
                        window.dispatchEvent(new CustomEvent("server-time-synced", {
                            detail: this.getServerSyncInfo()
                        }));
                    } catch (e) {}
                }
                return true;
            };

            // 1. Ưu tiên đọc HTTP Date header từ chính origin hiện tại (GitHub Pages / hosting)
            try {
                if (window.location && window.location.protocol !== "file:") {
                    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
                    const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
                    try {
                        const baseUrl = `${window.location.origin}${window.location.pathname || "/"}`;
                        const sep = baseUrl.includes("?") ? "&" : "?";
                        const t0 = Date.now();
                        const res = await fetch(`${baseUrl}${sep}_tsync=${t0}`, {
                            method: "HEAD",
                            cache: "no-store",
                            signal: controller ? controller.signal : undefined
                        });
                        const t1 = Date.now();
                        const dateHeader = res && res.headers ? res.headers.get("Date") : null;
                        if (dateHeader) {
                            const parsedMs = Date.parse(dateHeader);
                            if (applyOffset(parsedMs, "same-origin-head", Math.round((t0 + t1) / 2))) {
                                return { ok: true, source: "same-origin-head", offsetMs: this._serverOffsetMs };
                            }
                        }
                    } finally {
                        if (timer) clearTimeout(timer);
                    }
                }
            } catch (e) {}

            // 2. Dự phòng: lấy giờ từ Cloudflare Worker /health
            try {
                const workerUrl = (typeof PUSH_WORKER_CONFIG !== "undefined" && PUSH_WORKER_CONFIG && PUSH_WORKER_CONFIG.workerUrl)
                    ? String(PUSH_WORKER_CONFIG.workerUrl).trim().replace(/\/+$/, "")
                    : "";
                if (workerUrl) {
                    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
                    const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
                    try {
                        const t0 = Date.now();
                        const res = await fetch(`${workerUrl}/health?_tsync=${t0}`, {
                            method: "GET",
                            cache: "no-store",
                            signal: controller ? controller.signal : undefined
                        });
                        const t1 = Date.now();
                        const mid = Math.round((t0 + t1) / 2);
                        const dateHeader = res && res.headers ? res.headers.get("Date") : null;
                        let serverMs = dateHeader ? Date.parse(dateHeader) : NaN;
                        if (!Number.isFinite(serverMs) && res && res.ok) {
                            const data = await res.json().catch(() => null);
                            if (data && Number.isFinite(Number(data.serverTimeMs))) {
                                serverMs = Number(data.serverTimeMs);
                            }
                        }
                        if (applyOffset(serverMs, "push-worker", mid)) {
                            return { ok: true, source: "push-worker", offsetMs: this._serverOffsetMs };
                        }
                    } finally {
                        if (timer) clearTimeout(timer);
                    }
                }
            } catch (e) {}

            return { ok: false, reason: "sync_unavailable" };
        })();

        try {
            return await this._syncPromise;
        } finally {
            this._syncPromise = null;
        }
    },

    // Chế độ giả lập đã bị xóa bỏ hoàn toàn cho môi trường thực tế
    isSimulating() {
        return false;
    },

    // Định dạng chuỗi ngày YYYY-MM-DD
    formatDate(date) {
        const d = date || this.now();
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, "0");
        const day = String(d.getDate()).padStart(2, "0");
        return `${year}-${month}-${day}`;
    },

    // Định dạng chuỗi giờ HH:mm:ss
    formatTime(date) {
        const d = date || this.now();
        const hours = String(d.getHours()).padStart(2, "0");
        const minutes = String(d.getMinutes()).padStart(2, "0");
        const seconds = String(d.getSeconds()).padStart(2, "0");
        return `${hours}:${minutes}:${seconds}`;
    },

    // Định dạng ngày giờ chuẩn hiển thị: DD/MM/YYYY HH:mm
    formatDateTimeDisplay(date) {
        if (!date) return "";
        const d = typeof date === "string" ? new Date(date) : date;
        const day = String(d.getDate()).padStart(2, "0");
        const month = String(d.getMonth() + 1).padStart(2, "0");
        const year = d.getFullYear();
        const hours = String(d.getHours()).padStart(2, "0");
        const minutes = String(d.getMinutes()).padStart(2, "0");
        return `${day}/${month}/${year} ${hours}:${minutes}`;
    },

    // Lấy chuỗi ngày hôm nay YYYY-MM-DD
    getTodayString() {
        return this.formatDate(this.now());
    }
};
