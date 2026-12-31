/**
 * db.js - Tầng lưu trữ dữ liệu đa tầng (Hybrid Data Layer)
 * 
 * Hỗ trợ đồng thời:
 * 1. Google Firebase Firestore (Chế độ Cloud Realtime Đa người dùng - Multi-user)
 * 2. LocalStorage Cache (Dự phòng Offline, khởi động tức thì không độ trễ)
 */

const DB = {
    firestore: null,
    auth: null,
    secAuthApp: null,
    usersUnsub: null,
    adminMembersUnsub: null,
    ownMemberUnsub: null,
    ownMemberSyncId: null,
    chatRoomUnsub: null,
    activeChatSyncRoomId: null,
    chatPushUnsubs: [],
    chatPushLatestIds: {},
    chatPushInitializedRooms: new Set(),
    chatPushRoomSignature: "",
    skipReportsUnsub: null,
    skipReportsKnownPendingIds: new Set(),
    skipReportsSyncInitialized: false,
    isCloudReady: false,
    unsubscribers: [],
    syncedCollections: new Set(),
    loadedPastDates: new Set(),
    loadedHistoryDates: new Set(),
    loadedMemberHistoryIds: new Set(),
    loadedMemberSkipIds: new Set(),
    isUsersSyncActive: false,
    isAdminMembersSyncActive: false,
    isMembersFallbackActive: false,
    isMutatingCloud: false,
    isCleaningOldHistory: false,
    _isSigningIn: false,
    _initialAuthChecked: false,
    lastCloudError: null,
    cloudSyncStartedAt: null,
    PENDING_REGS_KEY: "meal_app_pending_registrations",
    LAST_AUTO_CLEANUP_KEY: "meal_app_last_auto_cleanup_date",
    LAST_CLOUD_SYNC_AT_KEY: "meal_app_last_cloud_sync_at",
    MONTHLY_EGRESS_KEY: "meal_app_monthly_egress_stats",
    CLOUD_MEASURE_LOCK_KEY: "meal_app_last_cloud_measure_at",
    CLOUD_MEASURE_COOLDOWN_MS: 3 * 24 * 60 * 60 * 1000,
    REALTIME_REG_FUTURE_DAYS: 7,
    _cloudMeasureLockSynced: false,

    // ==========================================
    // 1. TẦNG BỘ NHỚ ĐỆM CỤC BỘ (LOCAL CACHE)
    // ==========================================
    get(key, defaultValue = []) {
        try {
            const data = localStorage.getItem(key);
            return data ? JSON.parse(data) : defaultValue;
        } catch (e) {
            console.error(`Lỗi khi đọc ${key} từ localStorage:`, e);
            return defaultValue;
        }
    },

    set(key, value) {
        try {
            const serialized = JSON.stringify(value);
            if (localStorage.getItem(key) === serialized) {
                return true;
            }
            localStorage.setItem(key, serialized);
            return true;
        } catch (e) {
            console.error(`Lỗi khi ghi ${key} vào localStorage:`, e);
            return false;
        }
    },

    remove(key) {
        localStorage.removeItem(key);
    },

    // ==========================================
    // 2. CÁC HÀM TRUY XUẤT THỰC THỂ
    // ==========================================
    getMembers() {
        return this.get(CONFIG.STORAGE_KEYS.MEMBERS, []);
    },

    saveMembers(members) {
        const ok = this.set(CONFIG.STORAGE_KEYS.MEMBERS, members);
        if (this.isCloudReady) {
            this.pushCollectionToCloud("members", members);
            this.saveMembersBundleToCloud(members);
        }
        return ok;
    },

    getUsers() {
        return this.get(CONFIG.STORAGE_KEYS.USERS, []);
    },

    saveUsers(users) {
        const ok = this.set(CONFIG.STORAGE_KEYS.USERS, users);
        if (this.isCloudReady) {
            this.pushCollectionToCloud("users", users);
        }
        return ok;
    },

    getRegistrations() {
        return this.get(CONFIG.STORAGE_KEYS.REGISTRATIONS, []);
    },

    saveRegistrations(regs) {
        const ok = this.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, regs);
        if (this.isCloudReady) {
            this.pushCollectionToCloud("registrations", regs);
        }
        return ok;
    },

    getHistories() {
        return this.get(CONFIG.STORAGE_KEYS.HISTORIES, []);
    },

    getSkipReports() {
        return this.get(CONFIG.STORAGE_KEYS.SKIP_REPORTS, []);
    },

    saveSkipReportsLocal(reports) {
        return this.set(CONFIG.STORAGE_KEYS.SKIP_REPORTS, Array.isArray(reports) ? reports : []);
    },

    saveHistories(histories) {
        const ok = this.set(CONFIG.STORAGE_KEYS.HISTORIES, histories);
        if (this.isCloudReady) {
            this.pushCollectionToCloud("histories", histories);
        }
        return ok;
    },

    // ==========================================
    // 3. TÍCH HỢP CLOUD FIREBASE FIRESTORE
    // ==========================================
    initFirebase() {
        if (!isFirebaseConfigured()) {
            console.info("💡 Firebase chưa được cấu hình. Hệ thống đang hoạt động ở chế độ LocalStorage cục bộ.");
            this.updateCloudStatusBadge(false);
            return;
        }

        if (typeof firebase === "undefined") {
            console.warn("⚠️ Firebase SDK chưa được tải từ CDN.");
            this.updateCloudStatusBadge(false);
            return;
        }

        try {
            // Khởi tạo Firebase nếu chưa có
            if (!firebase.apps.length) {
                firebase.initializeApp(FIREBASE_CONFIG);
            }
            this.firestore = firebase.firestore();
            this.auth = (typeof firebase.auth === "function") ? firebase.auth() : null;

            // Sử dụng localStorage làm cache tức thì thay cho Firestore IndexedDB persistence
            // để mỗi lần ghi/đọc trên nhiều thiết bị luôn đồng bộ trực tiếp với máy chủ trong ~150ms
            this.isCloudReady = true;
            console.log("🔥 Đã kết nối thành công Google Firebase Firestore!");
            this.updateCloudStatusBadge(true);

            // Lắng nghe trạng thái Firebase Auth để đồng bộ phiên và bảo vệ dữ liệu users
            if (this.auth && typeof this.auth.onAuthStateChanged === "function") {
                this.auth.onAuthStateChanged(fbUser => {
                    if (fbUser) {
                        this._initialAuthChecked = true;
                        const isFbAdmin = fbUser.uid === "pt7EdnYXI9g3gYiWkSRkoONYIE52" ||
                            String(fbUser.email || "").toLowerCase() === "admin@dangkycom.local";
                        if (isFbAdmin && !this._isSigningIn && (typeof AuthService === "undefined" || !AuthService._memoryAdminUser)) {
                            // Không cho phép bất kỳ thiết bị nào tự khôi phục phiên Admin đã lưu từ IndexedDB/cache cũ
                            this.stopUsersSync();
                            if (typeof AuthService !== "undefined") {
                                AuthService.logout();
                            } else if (this.auth && typeof this.auth.signOut === "function") {
                                this.auth.signOut().catch(() => {});
                            }
                            return;
                        }
                        if (isFbAdmin && this._adminForceLogoutAt && typeof fbUser.getIdTokenResult === "function") {
                            fbUser.getIdTokenResult().then(tokenRes => {
                                const authMs = tokenRes && tokenRes.authTime ? Date.parse(tokenRes.authTime) : 0;
                                if (authMs && authMs < Number(this._adminForceLogoutAt) && typeof AuthService !== "undefined") {
                                    AuthService.logout();
                                }
                            }).catch(() => {});
                        }
                        if (typeof AuthService !== "undefined" && AuthService.isAdmin()) {
                            this.ensureUsersSyncStarted();
                        } else if (typeof AuthService !== "undefined" && AuthService.isMember()) {
                            const currentMember = AuthService.getCurrentMember();
                            if (currentMember) {
                                this.ensureOwnMemberSyncStarted(currentMember.id);
                            }
                        }
                        if (typeof AuthService !== "undefined" && AuthService.getCurrentUser()) {
                            this.ensureChatPushSyncStarted();
                            this.ensureSkipReportsSyncStarted();
                        }
                        this.flushPendingRegistrationsToCloud();
                    } else if (!this._isSigningIn) {
                        this._initialAuthChecked = true;
                        this.stopUsersSync();
                        this.stopChatPushSync();
                        this.stopSkipReportsSync();
                        if (typeof AuthService !== "undefined" && AuthService.getCurrentUser()) {
                            AuthService.logout();
                        }
                    }
                });
            }

            // Bắt đầu lắng nghe dữ liệu thời gian thực (Realtime listeners)
            this.startRealtimeSync();

            // Đẩy nốt các đăng ký cơm đang chờ đồng bộ (nếu có) và tự động thử lại khi có mạng
            this.flushPendingRegistrationsToCloud();
            if (typeof window !== "undefined" && !this._onlineListenerBound) {
                this._onlineListenerBound = true;
                window.addEventListener("online", () => {
                    this.flushPendingRegistrationsToCloud();
                });
            }

        } catch (error) {
            console.error("Lỗi khởi tạo Firebase:", error);
            this.isCloudReady = false;
            this.updateCloudStatusBadge(false);
        }
    },

    // Cửa sổ đồng bộ realtime cho đăng ký cơm: hôm nay -> +7 ngày để tiết kiệm lượt đọc/băng thông
    getRealtimeWindowBounds() {
        const minDate = this.getSyncMinDateString(0);
        const maxDate = this.getSyncMinDateString(-this.REALTIME_REG_FUTURE_DAYS);
        return { minDate, maxDate };
    },

    // Tính mốc ngày giới hạn tải dữ liệu Cloud (mặc định từ hôm nay trở về sau) để tiết kiệm tối đa lượt đọc Firestore
    getSyncMinDateString(daysBack = 0) {
        const base = typeof TimeSimulator !== "undefined" ? TimeSimulator.now() : new Date();
        const d = new Date(base.getTime());
        d.setDate(d.getDate() - daysBack);
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, "0");
        const day = String(d.getDate()).padStart(2, "0");
        return `${y}-${m}-${day}`;
    },

    isBrowserOnline() {
        return typeof navigator === "undefined" || navigator.onLine !== false;
    },

    isPublicCloudMode() {
        return typeof isFirebaseConfigured === "function" && isFirebaseConfigured();
    },

    recordLastCloudSync(timestamp = Date.now()) {
        this.set(this.LAST_CLOUD_SYNC_AT_KEY, timestamp);
    },

    getLastCloudSyncTimestamp() {
        const ts = this.get(this.LAST_CLOUD_SYNC_AT_KEY, null);
        return (typeof ts === "number" && Number.isFinite(ts) && ts > 0) ? ts : null;
    },

    formatLastCloudSyncText() {
        const ts = this.getLastCloudSyncTimestamp();
        if (!ts) return null;
        const d = new Date(ts);
        if (Number.isNaN(d.getTime())) return null;
        const hh = String(d.getHours()).padStart(2, "0");
        const mi = String(d.getMinutes()).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const yyyy = d.getFullYear();
        return `${hh}:${mi} ngày ${dd}/${mm}/${yyyy}`;
    },

    getPublicStatsSyncState(dateStr) {
        const hasCachedData = this.getMembers().length > 0;
        const lastSyncText = this.formatLastCloudSyncText();

        if (!this.isPublicCloudMode()) {
            return {
                mode: "local",
                isLive: true,
                isSyncing: false,
                isOfflineOrError: false,
                reason: null,
                hasCachedData,
                lastSyncText
            };
        }

        if (!this.isBrowserOnline()) {
            return {
                mode: "offline",
                isLive: false,
                isSyncing: false,
                isOfflineOrError: true,
                reason: "offline",
                hasCachedData,
                lastSyncText
            };
        }

        if (!this.isCloudReady) {
            return {
                mode: "cloud_unavailable",
                isLive: false,
                isSyncing: false,
                isOfflineOrError: true,
                reason: "cloud-unavailable",
                hasCachedData,
                lastSyncText
            };
        }

        if (this.lastCloudError) {
            return {
                mode: "error",
                isLive: false,
                isSyncing: false,
                isOfflineOrError: true,
                reason: this.lastCloudError,
                hasCachedData,
                lastSyncText
            };
        }

        const hasCoreSynced = this.syncedCollections.has("members") && this.syncedCollections.has("registrations");
        const { minDate, maxDate } = this.getRealtimeWindowBounds();
        const needsOnDemandDateFetch = Boolean(dateStr && (dateStr < minDate || dateStr > maxDate));
        const hasDateSynced = !needsOnDemandDateFetch || this.loadedPastDates.has(dateStr);

        if (hasCoreSynced && hasDateSynced) {
            return {
                mode: "live",
                isLive: true,
                isSyncing: false,
                isOfflineOrError: false,
                reason: null,
                hasCachedData,
                lastSyncText
            };
        }

        const elapsedMs = this.cloudSyncStartedAt ? (Date.now() - this.cloudSyncStartedAt) : 0;
        if (elapsedMs < 4000) {
            return {
                mode: "syncing",
                isLive: false,
                isSyncing: true,
                isOfflineOrError: false,
                reason: "syncing",
                hasCachedData,
                lastSyncText
            };
        }

        return {
            mode: "timeout",
            isLive: false,
            isSyncing: false,
            isOfflineOrError: true,
            reason: "timeout",
            hasCachedData,
            lastSyncText
        };
    },

    handleCloudListenerError(source, err) {
        console.warn(`Lỗi lắng nghe Firestore [${source}]:`, err);
        const msg = String(err && err.message || "");
        if (err && (err.code === "resource-exhausted" || msg.includes("Quota"))) {
            this.lastCloudError = "resource-exhausted";
            this.updateCloudStatusBadge(false, "⚠️ Cloud hết hạn mức hôm nay (đợi sau 15h)");
        } else if (err && err.code === "permission-denied") {
            this.lastCloudError = "permission-denied";
            this.updateCloudStatusBadge(false, "🔒 Cloud bị từ chối quyền ghi");
        } else if (!this.isBrowserOnline() || (err && err.code === "unavailable") || msg.toLowerCase().includes("network") || msg.toLowerCase().includes("offline")) {
            this.lastCloudError = "network-unavailable";
            this.updateCloudStatusBadge(false, "📵 Mất kết nối mạng");
        }
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("cloud-status-changed", { detail: { source, error: this.lastCloudError } }));
        }
    },

    // Lưu bản gộp danh sách thành viên vào 1 document duy nhất (app_cache/members_bundle) để mọi thiết bị chỉ tốn 1 lượt đọc
    async saveMembersBundleToCloud(members) {
        if (!this.firestore || !this.isCloudReady || !Array.isArray(members)) return;
        try {
            await this.firestore.collection("app_cache").doc("members_bundle").set({
                items: members,
                updatedAt: Date.now()
            });
        } catch (e) {
            console.warn("Không thể ghi app_cache/members_bundle:", e);
        }
    },

    // Dự phòng nếu chưa có members_bundle trên Cloud: đọc collection members và tự động tạo bundle
    async fallbackLoadMembersCollection(startCollectionListener = false) {
        if (!this.firestore || !this.isCloudReady) return false;
        try {
            const snap = await this.firestore.collection("members").get();
            if (!snap.empty) {
                const cloudMembers = [];
                snap.forEach(doc => cloudMembers.push(doc.data()));
                this.set(CONFIG.STORAGE_KEYS.MEMBERS, cloudMembers);
                this.syncedCollections.add("members");
                this.recordLastCloudSync();
                this.saveMembersBundleToCloud(cloudMembers);
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "members" } }));
            } else {
                const localMembers = this.getMembers();
                if (localMembers.length > 0) {
                    await this.pushCollectionToCloud("members", localMembers);
                    await this.saveMembersBundleToCloud(localMembers);
                }
            }
            if (startCollectionListener && !this.isMembersFallbackActive) {
                this.isMembersFallbackActive = true;
                const unsub = this.firestore.collection("members").onSnapshot(snapshot => {
                    if (this.isMutatingCloud || snapshot.empty) return;
                    const cloudData = [];
                    snapshot.forEach(doc => cloudData.push(doc.data()));
                    this.set(CONFIG.STORAGE_KEYS.MEMBERS, cloudData);
                    this.syncedCollections.add("members");
                    this.recordLastCloudSync();
                    window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "members" } }));
                }, err => this.handleCloudListenerError("members", err));
                this.unsubscribers.push(unsub);
            }
            return true;
        } catch (e) {
            this.handleCloudListenerError("members-fallback", e);
            return false;
        }
    },

    restartRealtimeSyncIfNeeded() {
        if (!this.firestore || !this.isCloudReady || !this.isBrowserOnline()) return;
        const missingCore = !this.syncedCollections.has("members") || !this.syncedCollections.has("registrations");
        if (!missingCore && !this.lastCloudError) return;
        while (this.unsubscribers.length > 0) {
            const unsub = this.unsubscribers.pop();
            try {
                if (typeof unsub === "function") unsub();
            } catch (e) {}
        }
        this.isMembersFallbackActive = false;
        this.lastCloudError = null;
        this.startRealtimeSync();
    },

    // Lắng nghe dữ liệu tối ưu: chỉ đọc 1 doc thành viên + đăng ký cơm từ hôm nay trở đi
    // (Không đọc bảng users hay lịch sử cũ ở trang QR công khai / thành viên thường)
    startRealtimeSync() {
        if (!this.firestore) return;
        this.cloudSyncStartedAt = Date.now();

        // 1. Lắng nghe 1 document gộp thành viên (1 lượt đọc thay vì đọc từng người)
        const bundleUnsub = this.firestore.collection("app_cache").doc("members_bundle").onSnapshot(doc => {
            if (this.isMutatingCloud) return;
            if (this.lastCloudError) {
                this.lastCloudError = null;
                this.updateCloudStatusBadge(true);
            }

            if (doc.exists && doc.data() && Array.isArray(doc.data().items)) {
                this.trackCloudEgressBytes("other", this.estimateFirestoreDocBytes("app_cache/members_bundle", doc.data()));
                this.syncedCollections.add("members");
                this.recordLastCloudSync();
                if (typeof AuthService !== "undefined" && AuthService.isAdmin() && this.isAdminMembersSyncActive && this.syncedCollections.has("admin_members")) {
                    return;
                }
                let incomingMembers = doc.data().items;
                if (this.ownMemberSyncId !== null && this.syncedCollections.has("own_member")) {
                    const localOwn = this.getMembers().find(m => Number(m.id) === Number(this.ownMemberSyncId));
                    if (localOwn && localOwn.nickname !== undefined) {
                        incomingMembers = incomingMembers.map(m =>
                            Number(m.id) === Number(this.ownMemberSyncId) ? { ...m, nickname: localOwn.nickname } : m
                        );
                    }
                }
                this.set(CONFIG.STORAGE_KEYS.MEMBERS, incomingMembers);
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "members" } }));
            } else {
                // Chưa có bundle -> đọc collection members 1 lần và tự tạo bundle
                this.fallbackLoadMembersCollection(false);
            }
        }, err => {
            if (err && err.code === "permission-denied") {
                this.fallbackLoadMembersCollection(true);
            } else {
                this.handleCloudListenerError("members_bundle", err);
            }
        });
        this.unsubscribers.push(bundleUnsub);

        // 2. Chỉ lắng nghe realtime registrations trong cửa sổ hôm nay -> +7 ngày
        const { minDate: todayStr, maxDate: maxRealtimeDateStr } = this.getRealtimeWindowBounds();
        const regsUnsub = this.firestore.collection("registrations")
            .where("mealDate", ">=", todayStr)
            .where("mealDate", "<=", maxRealtimeDateStr)
            .onSnapshot(snapshot => {
                if (this.isMutatingCloud) return;
                if (this.lastCloudError) {
                    this.lastCloudError = null;
                    this.updateCloudStatusBadge(true);
                }

                this.syncedCollections.add("registrations");
                this.recordLastCloudSync();
                this.trackSnapshotEgress("registrations", snapshot, "other");

                const cloudWindowDocs = [];
                snapshot.forEach(doc => cloudWindowDocs.push(doc.data()));

                // Giữ lại các ngày ngoài cửa sổ realtime [todayStr..maxRealtimeDateStr] đã tải theo nhu cầu (quá khứ & tương lai xa > +7 ngày)
                const existingOutOfWindow = this.getRegistrations().filter(r =>
                    r.mealDate && (r.mealDate < todayStr || r.mealDate > maxRealtimeDateStr)
                );
                const combined = this.mergePendingRegistrations([...existingOutOfWindow, ...cloudWindowDocs]);
                this.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, combined);

                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "registrations" } }));
            }, err => this.handleCloudListenerError("registrations", err));
        this.unsubscribers.push(regsUnsub);

        // 3. Nếu đang đăng nhập với quyền Admin (và đã xác thực Firebase Auth), mới bật đồng bộ bảng tài khoản users
        if (typeof AuthService !== "undefined" && AuthService.isAdmin() && (!this.auth || this.auth.currentUser)) {
            this.ensureUsersSyncStarted();
        }

        // 4. Lắng nghe cấu hình giờ ăn & giờ khóa bữa ăn (1 doc duy nhất) để đồng bộ ngay sang mọi thiết bị
        const deadlinesUnsub = this.firestore.collection("app_cache").doc("meal_deadlines").onSnapshot(doc => {
            if (doc.exists && doc.data()) {
                this.trackCloudEgressBytes("other", this.estimateFirestoreDocBytes("app_cache/meal_deadlines", doc.data()));
                const data = doc.data();
                let updated = false;

                if (data.deadlines) {
                    const prevRaw = JSON.stringify(this.get(CONFIG.STORAGE_KEYS.MEAL_DEADLINES, null));
                    const nextRaw = JSON.stringify(data.deadlines);
                    if (prevRaw !== nextRaw) {
                        this.set(CONFIG.STORAGE_KEYS.MEAL_DEADLINES, data.deadlines);
                        if (typeof applyMealDeadlines === "function") {
                            applyMealDeadlines(data.deadlines);
                        }
                        updated = true;
                    }
                }

                if (data.mealTimes) {
                    const prevRaw = JSON.stringify(this.get(CONFIG.STORAGE_KEYS.MEAL_TIMES, null));
                    const nextRaw = JSON.stringify(data.mealTimes);
                    if (prevRaw !== nextRaw) {
                        this.set(CONFIG.STORAGE_KEYS.MEAL_TIMES, data.mealTimes);
                        if (typeof applyMealTimes === "function") {
                            applyMealTimes(data.mealTimes);
                        }
                        updated = true;
                    }
                }

                if (typeof data.pushWorkerUrl === "string") {
                    const nextUrl = data.pushWorkerUrl.trim();
                    const prevUrl = String(this.get(CONFIG.STORAGE_KEYS.PUSH_WORKER_URL, "") || "").trim();
                    if (prevUrl !== nextUrl) {
                        this.set(CONFIG.STORAGE_KEYS.PUSH_WORKER_URL, nextUrl);
                        updated = true;
                    }
                }

                if (typeof data.adminForceLogoutAt === "number" && data.adminForceLogoutAt > 0) {
                    this._adminForceLogoutAt = data.adminForceLogoutAt;
                    if (typeof AuthService !== "undefined" && AuthService.isAdmin()) {
                        if (this.auth && this.auth.currentUser && typeof this.auth.currentUser.getIdTokenResult === "function") {
                            this.auth.currentUser.getIdTokenResult().then(tokenRes => {
                                const authMs = tokenRes && tokenRes.authTime ? Date.parse(tokenRes.authTime) : 0;
                                if (!authMs || authMs < Number(data.adminForceLogoutAt)) {
                                    AuthService.logout();
                                }
                            }).catch(() => AuthService.logout());
                        } else {
                            AuthService.logout();
                        }
                    }
                }

                if (updated) {
                    window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "meal_deadlines" } }));
                }
            }
        }, err => {
            if (!err || err.code !== "permission-denied") {
                this.handleCloudListenerError("meal_deadlines", err);
            }
        });
        this.unsubscribers.push(deadlinesUnsub);
    },

    // Chỉ bật lắng nghe bảng tài khoản (users) và bảng thành viên gốc (members) cho Admin
    ensureUsersSyncStarted() {
        if (!this.firestore || !this.isCloudReady) return;
        if (this.auth && !this.auth.currentUser) return;

        if (!this.isUsersSyncActive) {
            this.isUsersSyncActive = true;
            const usersUnsub = this.firestore.collection("users").onSnapshot(snapshot => {
                if (this.isMutatingCloud) return;
                this.syncedCollections.add("users");

                if (snapshot.empty) {
                    return;
                }

                const cloudUsers = [];
                snapshot.forEach(doc => cloudUsers.push(doc.data()));
                this.set(CONFIG.STORAGE_KEYS.USERS, cloudUsers);
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "users" } }));
            }, err => this.handleCloudListenerError("users", err));
            this.usersUnsub = usersUnsub;
            this.unsubscribers.push(usersUnsub);
        }

        this.ensureAdminMembersSyncStarted();

        // Chạy dọn tự động lịch sử > 1 tháng (tối đa 1 lần/ngày khi Admin mở trang)
        this.runAutoCleanupIfDue();
    },

    ensureAdminMembersSyncStarted() {
        if (!this.firestore || !this.isCloudReady || this.isAdminMembersSyncActive) return;
        if (this.auth && !this.auth.currentUser) return;
        this.isAdminMembersSyncActive = true;

        const adminMembersUnsub = this.firestore.collection("members").onSnapshot(snapshot => {
            if (this.isMutatingCloud || snapshot.empty) return;
            const cloudMembers = [];
            snapshot.forEach(doc => cloudMembers.push(doc.data()));

            const prevById = new Map(this.getMembers().map(m => [Number(m.id), m]));
            const bundleNeedsRefresh = cloudMembers.some(m => {
                const prev = prevById.get(Number(m.id));
                return !prev || (prev.nickname || "") !== (m.nickname || "");
            });

            this.syncedCollections.add("members");
            this.syncedCollections.add("admin_members");
            this.set(CONFIG.STORAGE_KEYS.MEMBERS, cloudMembers);
            if (bundleNeedsRefresh) {
                this.saveMembersBundleToCloud(cloudMembers);
            }
            window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "members" } }));
        }, err => this.handleCloudListenerError("admin_members", err));
        this.adminMembersUnsub = adminMembersUnsub;
        this.unsubscribers.push(adminMembersUnsub);
    },

    ensureOwnMemberSyncStarted(memberId) {
        const numId = Number(memberId);
        if (!this.firestore || !this.isCloudReady || !numId) return;
        if (this.auth && !this.auth.currentUser) return;
        if (this.ownMemberUnsub && this.ownMemberSyncId === numId) return;

        this.stopOwnMemberSync();
        this.ownMemberSyncId = numId;

        const applyOwnDocData = (data) => {
            if (!data) return;
            this.syncedCollections.add("own_member");
            const members = this.getMembers();
            const idx = members.findIndex(m => Number(m.id) === numId);
            if (idx >= 0) {
                members[idx] = { ...members[idx], ...data };
            } else {
                members.push(data);
            }
            this.set(CONFIG.STORAGE_KEYS.MEMBERS, members);
            window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "members" } }));
        };

        const docRef = this.firestore.collection("members").doc(`member_${numId}`);
        this.ownMemberUnsub = docRef.onSnapshot(doc => {
            if (doc.exists) {
                applyOwnDocData(doc.data());
            } else {
                this.firestore.collection("members").doc(String(numId)).get().then(altDoc => {
                    if (altDoc.exists) applyOwnDocData(altDoc.data());
                }).catch(() => {});
            }
        }, err => {
            if (!err || err.code !== "permission-denied") {
                this.handleCloudListenerError("own_member", err);
            }
        });
        this.unsubscribers.push(this.ownMemberUnsub);
    },

    stopOwnMemberSync() {
        if (typeof this.ownMemberUnsub === "function") {
            try {
                this.ownMemberUnsub();
            } catch (e) {}
            this.unsubscribers = this.unsubscribers.filter(unsub => unsub !== this.ownMemberUnsub);
        }
        this.ownMemberUnsub = null;
        this.ownMemberSyncId = null;
        this.syncedCollections.delete("own_member");
    },

    ensureChatRoomSyncStarted(roomId, onError = null) {
        if (!this.firestore || !this.isCloudReady || !roomId) return;
        if (this.auth && !this.auth.currentUser) return;
        if (this.chatRoomUnsub && this.activeChatSyncRoomId === roomId) return;

        this.stopChatRoomSync();
        this.activeChatSyncRoomId = roomId;

        const msgQuery = this.firestore
            .collection("chat_rooms")
            .doc(roomId)
            .collection("messages")
            .orderBy("createdAt", "desc")
            .limit(40);

        let prevRoomMsgSignature = null;
        this.chatRoomUnsub = msgQuery.onSnapshot(snapshot => {
            this.trackSnapshotEgress(`chat_rooms/${roomId}/messages`, snapshot, "chat");
            const messages = [];
            snapshot.forEach(doc => {
                const data = doc.data();
                if (data) messages.push({ ...data, id: data.id || doc.id });
            });
            messages.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));

            const nextSig = messages.map(m => `${m.id}:${m.createdAt || 0}:${m.imageData ? 1 : 0}`).join("|");
            const changed = nextSig !== prevRoomMsgSignature;
            prevRoomMsgSignature = nextSig;

            if (changed) {
                if (typeof ChatService !== "undefined") {
                    ChatService.saveRoomMessagesLocal(roomId, messages);
                } else {
                    const allMap = this.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
                    allMap[roomId] = messages;
                    this.set(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, allMap);
                }
            }

            if (messages.length > 0) {
                const newest = messages[messages.length - 1];
                const prevLatestId = this.chatPushLatestIds[roomId];
                const hadInit = this.chatPushInitializedRooms.has(roomId);
                this.chatPushInitializedRooms.add(roomId);
                this.chatPushLatestIds[roomId] = newest.id;
                if (hadInit && prevLatestId !== newest.id && typeof window !== "undefined") {
                    window.dispatchEvent(new CustomEvent("chat-new-message", { detail: { roomId, message: newest } }));
                }
            } else {
                this.chatPushInitializedRooms.add(roomId);
            }

            if (changed && typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "chat_messages", roomId } }));
            }
        }, err => {
            console.warn(`Lỗi lắng nghe phòng chat [${roomId}]:`, err);
            const code = err && err.code ? err.code : "";
            if (typeof onError === "function") {
                onError(err);
            } else if (code !== "permission-denied") {
                this.handleCloudListenerError(`chat_${roomId}`, err);
            }
        });
        this.unsubscribers.push(this.chatRoomUnsub);
    },

    stopChatRoomSync() {
        if (typeof this.chatRoomUnsub === "function") {
            try {
                this.chatRoomUnsub();
            } catch (e) {}
            this.unsubscribers = this.unsubscribers.filter(unsub => unsub !== this.chatRoomUnsub);
        }
        this.chatRoomUnsub = null;
        this.activeChatSyncRoomId = null;
    },

    ensureChatPushSyncStarted() {
        if (!this.firestore || !this.isCloudReady || typeof ChatService === "undefined") return;
        if (this.auth && !this.auth.currentUser) return;

        const rooms = ChatService.getAccessibleRooms();
        if (rooms.length === 0) return;

        const signature = rooms.map(r => r.id).join(",");
        if (this.chatPushUnsubs.length > 0 && this.chatPushRoomSignature === signature) return;

        this.stopChatPushSync();
        this.chatPushRoomSignature = signature;

        rooms.forEach(room => {
            const roomId = room.id;
            const pushQuery = this.firestore
                .collection("chat_rooms")
                .doc(roomId)
                .collection("messages")
                .orderBy("createdAt", "desc")
                .limit(1);

            const unsub = pushQuery.onSnapshot(snapshot => {
                if (snapshot.empty) {
                    this.chatPushInitializedRooms.add(roomId);
                    this.chatPushLatestIds[roomId] = null;
                    return;
                }
                const doc = snapshot.docs[0];
                const latestMsg = { ...doc.data(), id: doc.data().id || doc.id };
                const isRoomOpen = this.activeChatSyncRoomId === roomId;
                const prevId = this.chatPushLatestIds[roomId];
                const isFirstSnapshot = !this.chatPushInitializedRooms.has(roomId);

                if (!isRoomOpen && (isFirstSnapshot || prevId !== latestMsg.id)) {
                    this.trackCloudEgressBytes("chat", this.estimateFirestoreDocBytes(`chat_rooms/${roomId}/messages/${doc.id}`, latestMsg));
                }
                this.chatPushInitializedRooms.add(roomId);
                this.chatPushLatestIds[roomId] = latestMsg.id;

                if (!isRoomOpen) {
                    ChatService.mergeIncomingMessageLocal(roomId, latestMsg);
                }

                const isRecentOnOpen = isFirstSnapshot && (Date.now() - (Number(latestMsg.createdAt) || 0) < 120000);
                if ((!isFirstSnapshot && prevId !== latestMsg.id) || isRecentOnOpen) {
                    if (typeof window !== "undefined") {
                        window.dispatchEvent(new CustomEvent("chat-new-message", {
                            detail: { roomId, message: latestMsg }
                        }));
                    }
                }
            }, err => {
                if (!err || err.code !== "permission-denied") {
                    this.handleCloudListenerError(`chat_push_${roomId}`, err);
                }
            });

            this.chatPushUnsubs.push(unsub);
            this.unsubscribers.push(unsub);
        });
    },

    stopChatPushSync() {
        while (this.chatPushUnsubs.length > 0) {
            const unsub = this.chatPushUnsubs.pop();
            try {
                if (typeof unsub === "function") unsub();
            } catch (e) {}
            this.unsubscribers = this.unsubscribers.filter(u => u !== unsub);
        }
        this.chatPushRoomSignature = "";
        this.chatPushLatestIds = {};
        this.chatPushInitializedRooms.clear();
    },

    ensureSkipReportsSyncStarted() {
        if (!this.firestore || !this.isCloudReady) return;
        if (this.auth && !this.auth.currentUser) return;
        if (this.skipReportsUnsub) return;

        const minDate = this.getSyncMinDateString(14);
        const query = this.firestore
            .collection("skip_reports")
            .where("mealDate", ">=", minDate);

        this.skipReportsUnsub = query.onSnapshot(snapshot => {
            this.trackSnapshotEgress("skip_reports", snapshot, "other");
            const cloudRecent = [];
            snapshot.forEach(doc => {
                const data = doc.data();
                if (data) cloudRecent.push({ ...data, id: data.id || doc.id });
            });

            const existingPast = this.getSkipReports().filter(r => r && r.mealDate && r.mealDate < minDate);
            const merged = [...existingPast, ...cloudRecent];
            this.saveSkipReportsLocal(merged);

            const newPendingReports = [];
            cloudRecent.forEach(r => {
                if (r.status === "pending" && !this.skipReportsKnownPendingIds.has(r.id)) {
                    if (this.skipReportsSyncInitialized) {
                        newPendingReports.push(r);
                    }
                    this.skipReportsKnownPendingIds.add(r.id);
                }
            });
            this.skipReportsSyncInitialized = true;

            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("cloud-data-updated", {
                    detail: { collection: "skip_reports", newPendingReports }
                }));
            }
        }, err => {
            if (!err || err.code !== "permission-denied") {
                this.handleCloudListenerError("skip_reports", err);
            }
        });
        this.unsubscribers.push(this.skipReportsUnsub);
    },

    stopSkipReportsSync() {
        if (typeof this.skipReportsUnsub === "function") {
            try {
                this.skipReportsUnsub();
            } catch (e) {}
            this.unsubscribers = this.unsubscribers.filter(u => u !== this.skipReportsUnsub);
        }
        this.skipReportsUnsub = null;
        this.skipReportsKnownPendingIds.clear();
        this.skipReportsSyncInitialized = false;
    },

    async ensureMemberSkipReportsLoaded(memberId) {
        const numId = Number(memberId);
        if (!this.firestore || !this.isCloudReady || !numId || this.loadedMemberSkipIds.has(numId)) return;
        this.loadedMemberSkipIds.add(numId);

        try {
            const snap = await this.firestore.collection("skip_reports").where("memberId", "==", numId).get();
            const docs = [];
            if (snap && typeof snap.forEach === "function") {
                snap.forEach(doc => {
                    const data = doc.data();
                    if (data) docs.push({ ...data, id: data.id || doc.id });
                });
            }
            if (docs.length > 0) {
                const map = new Map();
                this.getSkipReports().forEach(r => { if (r && r.id) map.set(String(r.id), r); });
                docs.forEach(r => { if (r && r.id) map.set(String(r.id), r); });
                this.saveSkipReportsLocal(Array.from(map.values()));
                if (typeof window !== "undefined") {
                    window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "skip_reports" } }));
                }
            }
        } catch (e) {
            this.loadedMemberSkipIds.delete(numId);
        }
    },

    async saveSkipReportToCloud(reportObj) {
        if (!this.firestore || !this.isCloudReady) {
            return { ok: false, reason: "cloud_not_ready" };
        }
        if (!this.isBrowserOnline()) {
            return { ok: false, reason: "offline", message: "Đang mất kết nối mạng. Không thể gửi báo cáo bỏ cơm lên máy chủ!" };
        }
        try {
            await this.firestore
                .collection("skip_reports")
                .doc(String(reportObj.id))
                .set(reportObj);
            return { ok: true };
        } catch (e) {
            const code = e && e.code ? e.code : "";
            if (code === "permission-denied") {
                return {
                    ok: false,
                    reason: "permission-denied",
                    message: "Chưa có quyền gửi báo cáo bỏ cơm trên Cloud Firestore Rules. Vui lòng báo Admin Publish file firestore.rules mới!"
                };
            }
            return { ok: false, reason: code || "cloud_error", message: "Không thể gửi báo cáo bỏ cơm lên máy chủ lúc này!" };
        }
    },

    async updateSkipReportOnCloud(reportId, patch) {
        if (!this.firestore || !this.isCloudReady) {
            return { ok: false, reason: "cloud_not_ready" };
        }
        if (!this.isBrowserOnline()) {
            return { ok: false, reason: "offline", message: "Đang mất kết nối mạng. Không thể cập nhật trạng thái duyệt lúc này!" };
        }
        try {
            await this.firestore
                .collection("skip_reports")
                .doc(String(reportId))
                .set(patch, { merge: true });
            return { ok: true };
        } catch (e) {
            const code = e && e.code ? e.code : "";
            return {
                ok: false,
                reason: code || "cloud_error",
                message: code === "permission-denied"
                    ? "Chỉ Admin mới có quyền duyệt báo cáo bỏ cơm trên Cloud!"
                    : "Không thể đồng bộ kết quả duyệt lên máy chủ lúc này!"
            };
        }
    },

    async deleteSkipReportOnCloud(reportId) {
        if (!this.firestore || !this.isCloudReady) return { ok: false };
        try {
            await this.firestore.collection("skip_reports").doc(String(reportId)).delete();
            return { ok: true };
        } catch (e) {
            return { ok: false, error: e };
        }
    },

    async sendChatMessageToCloud(roomId, msgObj) {
        if (!this.firestore || !this.isCloudReady) {
            return { ok: false, reason: "cloud_not_ready" };
        }
        if (!this.isBrowserOnline()) {
            return {
                ok: false,
                reason: "offline",
                message: "Thiết bị đang mất kết nối mạng. Không thể gửi tin nhắn!"
            };
        }
        try {
            await this.firestore
                .collection("chat_rooms")
                .doc(roomId)
                .collection("messages")
                .doc(String(msgObj.id))
                .set(msgObj);
            return { ok: true };
        } catch (err) {
            console.warn("Lỗi gửi tin nhắn lên Firestore:", err);
            const code = err && err.code ? err.code : "";
            if (code === "permission-denied") {
                return {
                    ok: false,
                    reason: "permission-denied",
                    message: "Chưa được cấp quyền nhắn tin trên Cloud Firestore Rules. Vui lòng báo Admin Publish file firestore.rules mới!"
                };
            }
            return {
                ok: false,
                reason: code || "cloud_error",
                message: "Không thể gửi tin nhắn lên máy chủ lúc này. Vui lòng thử lại!"
            };
        }
    },

    async deleteChatMessageFromCloud(roomId, messageId) {
        if (!this.firestore || !this.isCloudReady) {
            return { ok: false, reason: "cloud_not_ready" };
        }
        if (!this.isBrowserOnline()) {
            return {
                ok: false,
                reason: "offline",
                message: "Thiết bị đang mất kết nối mạng. Không thể xóa tin nhắn!"
            };
        }
        try {
            await this.firestore
                .collection("chat_rooms")
                .doc(roomId)
                .collection("messages")
                .doc(String(messageId))
                .delete();
            return { ok: true };
        } catch (err) {
            console.warn("Lỗi xóa tin nhắn trên Firestore:", err);
            return {
                ok: false,
                reason: (err && err.code) || "cloud_error",
                message: "Không thể xóa tin nhắn trên máy chủ!"
            };
        }
    },

    async updateOwnMemberNicknameInCloud(memberId, nickname) {
        if (!this.firestore || !this.isCloudReady) {
            return { ok: false, reason: "cloud_not_ready" };
        }
        if (!this.isBrowserOnline()) {
            return {
                ok: false,
                reason: "offline",
                message: "Thiết bị đang mất kết nối mạng. Không thể lưu biệt danh lên máy chủ!"
            };
        }
        const numId = Number(memberId);
        const cleanNickname = String(nickname || "").trim().slice(0, 60);
        const primaryRef = this.firestore.collection("members").doc(`member_${numId}`);
        const fallbackRef = this.firestore.collection("members").doc(String(numId));
        try {
            const primarySnap = await primaryRef.get();
            const targetRef = primarySnap.exists ? primaryRef : fallbackRef;
            await targetRef.update({ nickname: cleanNickname });
            return { ok: true, nickname: cleanNickname };
        } catch (err) {
            console.warn("Lỗi cập nhật biệt danh lên Cloud:", err);
            const code = err && err.code ? err.code : "";
            if (code === "permission-denied") {
                return {
                    ok: false,
                    reason: "permission-denied",
                    message: "Chưa được cấp quyền tự sửa biệt danh trên Cloud Firestore Rules. Vui lòng báo Admin Publish file firestore.rules mới!"
                };
            }
            return {
                ok: false,
                reason: code || "cloud_error",
                message: "Không thể kết nối máy chủ để lưu biệt danh lúc này. Vui lòng thử lại khi có mạng!"
            };
        }
    },

    stopUsersSync() {
        if (typeof this.usersUnsub === "function") {
            try {
                this.usersUnsub();
            } catch (e) {
                console.warn("Lỗi dừng đồng bộ bảng users:", e);
            }
            this.unsubscribers = this.unsubscribers.filter(unsub => unsub !== this.usersUnsub);
        }
        if (typeof this.adminMembersUnsub === "function") {
            try {
                this.adminMembersUnsub();
            } catch (e) {
                console.warn("Lỗi dừng đồng bộ bảng members cho Admin:", e);
            }
            this.unsubscribers = this.unsubscribers.filter(unsub => unsub !== this.adminMembersUnsub);
        }
        this.usersUnsub = null;
        this.adminMembersUnsub = null;
        this.isUsersSyncActive = false;
        this.isAdminMembersSyncActive = false;
        this.syncedCollections.delete("admin_members");
        this.syncedCollections.delete("users");
        this.remove(CONFIG.STORAGE_KEYS.USERS);
    },

    // Đảm bảo đã có danh sách thành viên (chỉ tốn 1 lượt đọc từ members_bundle)
    async ensureMembersLoaded(timeoutMs = 5000) {
        if (!this.firestore || !this.isCloudReady) return false;
        if (this.syncedCollections.has("members")) return true;
        try {
            const doc = await Promise.race([
                this.firestore.collection("app_cache").doc("members_bundle").get(),
                new Promise((_, reject) => setTimeout(() => reject(new Error("MEMBERS_TIMEOUT")), timeoutMs))
            ]);
            if (doc.exists && doc.data() && Array.isArray(doc.data().items)) {
                this.set(CONFIG.STORAGE_KEYS.MEMBERS, doc.data().items);
                this.syncedCollections.add("members");
                return true;
            }
            return await this.fallbackLoadMembersCollection(false);
        } catch (e) {
            console.warn("Không thể tải nhanh members_bundle:", e);
            return false;
        }
    },

    // Tải đúng 1 tài khoản theo tên đăng nhập (1-2 lượt đọc thay vì tải cả bảng users)
    async fetchUserFromCloud(userName, timeoutMs = 5000) {
        if (!this.firestore || !this.isCloudReady || !userName) return null;
        const clean = String(userName).trim();
        const lower = clean.toLowerCase();
        try {
            const queries = [this.firestore.collection("users").where("userName", "==", clean).get()];
            if (lower !== clean) {
                queries.push(this.firestore.collection("users").where("userName", "==", lower).get());
            }
            const snaps = await Promise.race([
                Promise.all(queries),
                new Promise((_, reject) => setTimeout(() => reject(new Error("USER_FETCH_TIMEOUT")), timeoutMs))
            ]);

            let matchedUser = null;
            snaps.forEach(snap => {
                snap.forEach(doc => {
                    if (!matchedUser) matchedUser = doc.data();
                });
            });

            if (matchedUser) {
                const users = this.getUsers();
                const idx = users.findIndex(u =>
                    (matchedUser.id && u.id === matchedUser.id) ||
                    (u.userName && u.userName.toLowerCase() === matchedUser.userName.toLowerCase())
                );
                if (idx >= 0) users[idx] = matchedUser;
                else users.push(matchedUser);
                this.set(CONFIG.STORAGE_KEYS.USERS, users);
                return matchedUser;
            }
        } catch (e) {
            console.warn("Lỗi truy vấn tài khoản đơn lẻ trên Firestore:", e);
        }
        return null;
    },

    // Hợp nhất các bản ghi đăng ký mới tải theo nhu cầu vào cache cục bộ
    mergeRegistrationsIntoLocal(newDocs) {
        if (!Array.isArray(newDocs) || newDocs.length === 0) return;
        const map = new Map();
        this.getRegistrations().forEach(r => map.set(this.getRegistrationDocKey(r), r));
        newDocs.forEach(r => map.set(this.getRegistrationDocKey(r), r));
        const merged = this.mergePendingRegistrations(Array.from(map.values()));
        this.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, merged);
    },

    // Tải đăng ký cơm của 1 ngày nằm ngoài cửa sổ realtime [hôm nay..+7 ngày] theo nhu cầu (chỉ tải 1 lần mỗi ngày)
    async ensureDateRegistrationsLoaded(dateStr) {
        if (!this.firestore || !this.isCloudReady || !dateStr || !this.isBrowserOnline()) return;
        const { minDate, maxDate } = this.getRealtimeWindowBounds();
        const inRealtimeWindow = dateStr >= minDate && dateStr <= maxDate;
        if (inRealtimeWindow || this.loadedPastDates.has(dateStr)) return;
        this.loadedPastDates.add(dateStr);

        try {
            const snap = await this.firestore.collection("registrations").where("mealDate", "==", dateStr).get();
            const docs = [];
            snap.forEach(doc => docs.push(doc.data()));
            this.recordLastCloudSync();
            if (docs.length > 0) {
                this.mergeRegistrationsIntoLocal(docs);
            }
            window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "registrations" } }));
        } catch (e) {
            this.loadedPastDates.delete(dateStr);
            this.handleCloudListenerError("registrations-past-date", e);
        }
    },

    // Tải toàn bộ lịch sử đăng ký của riêng 1 thành viên khi mở tab "Lịch sử của tôi"
    async ensureMemberRegistrationsLoaded(memberId) {
        const numId = Number(memberId);
        if (!this.firestore || !this.isCloudReady || !numId || this.loadedMemberHistoryIds.has(numId)) return;
        this.loadedMemberHistoryIds.add(numId);

        try {
            const snap = await this.firestore.collection("registrations").where("memberId", "==", numId).get();
            const docs = [];
            snap.forEach(doc => docs.push(doc.data()));
            if (docs.length > 0) {
                this.mergeRegistrationsIntoLocal(docs);
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "registrations" } }));
            }
        } catch (e) {
            this.loadedMemberHistoryIds.delete(numId);
            this.handleCloudListenerError("registrations-member-history", e);
        }
    },

    // Chỉ tải lịch sử can thiệp (histories) cho đúng ngày Admin đang xem
    async ensureDateHistoriesLoaded(dateStr) {
        if (!this.firestore || !this.isCloudReady || !dateStr || this.loadedHistoryDates.has(dateStr)) return;
        this.loadedHistoryDates.add(dateStr);

        try {
            const snap = await this.firestore.collection("histories").where("mealDate", "==", dateStr).get();
            const docs = [];
            snap.forEach(doc => docs.push(doc.data()));
            if (docs.length > 0) {
                const map = new Map();
                this.getHistories().forEach(h => map.set(String(h.id), h));
                docs.forEach(h => map.set(String(h.id), h));
                this.set(CONFIG.STORAGE_KEYS.HISTORIES, Array.from(map.values()));
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "histories" } }));
            }
        } catch (e) {
            this.loadedHistoryDates.delete(dateStr);
            this.handleCloudListenerError("histories-date", e);
        }
    },

    // Đẩy dữ liệu một collection lên Firestore (tự động chia batch <= 450 bản ghi để không vượt giới hạn 500 của Firestore)
    async pushCollectionToCloud(collectionName, items) {
        if (!this.firestore || !this.isCloudReady) return { ok: false, reason: "cloud_not_ready" };
        if (!Array.isArray(items) || items.length === 0) return { ok: true, count: 0 };

        try {
            const colRef = this.firestore.collection(collectionName);
            const CHUNK_SIZE = 450;

            for (let i = 0; i < items.length; i += CHUNK_SIZE) {
                const chunk = items.slice(i, i + CHUNK_SIZE);
                const batch = this.firestore.batch();

                chunk.forEach(item => {
                    let docId;
                    if (collectionName === "registrations") {
                        docId = `${item.mealDate}_${Number(item.memberId)}_${Number(item.mealType)}`;
                    } else if (collectionName === "users") {
                        docId = item.id ? String(item.id) : (item.userName || String(Math.random()));
                    } else if (collectionName === "members") {
                        docId = `member_${item.id}`;
                    } else {
                        docId = item.id ? String(item.id) : String(Math.random());
                    }

                    const docRef = colRef.doc(docId);
                    batch.set(docRef, item, { merge: true });
                });

                await batch.commit();
            }

            console.log(`☁️ Đã đồng bộ [${collectionName}] lên Firestore (${items.length} bản ghi).`);
            return { ok: true, count: items.length };
        } catch (e) {
            console.error(`Lỗi khi đẩy ${collectionName} lên Firestore:`, e);
            return { ok: false, error: e };
        }
    },

    // Lấy hàng đợi các bản ghi đăng ký cơm chưa kịp đồng bộ lên máy chủ Cloud
    getPendingRegistrations() {
        return this.get(this.PENDING_REGS_KEY, []);
    },

    getRegistrationDocKey(item) {
        return `${item.mealDate}_${Number(item.memberId)}_${Number(item.mealType)}`;
    },

    mergePendingRegistrations(cloudRegs) {
        const pending = this.getPendingRegistrations();
        if (!pending || pending.length === 0) return cloudRegs;

        const map = new Map();
        cloudRegs.forEach(r => {
            map.set(this.getRegistrationDocKey(r), r);
        });
        pending.forEach(p => {
            map.set(this.getRegistrationDocKey(p), p);
        });
        return Array.from(map.values());
    },

    queuePendingRegistrations(items) {
        if (!Array.isArray(items) || items.length === 0) return;
        const current = this.getPendingRegistrations();
        const map = new Map();
        current.forEach(item => map.set(this.getRegistrationDocKey(item), item));
        items.forEach(item => map.set(this.getRegistrationDocKey(item), item));
        this.set(this.PENDING_REGS_KEY, Array.from(map.values()));
    },

    clearPendingRegistrations(items) {
        if (!Array.isArray(items) || items.length === 0) return;
        const keysToRemove = new Set(items.map(i => this.getRegistrationDocKey(i)));
        const remaining = this.getPendingRegistrations().filter(i => !keysToRemove.has(this.getRegistrationDocKey(i)));
        this.set(this.PENDING_REGS_KEY, remaining);
    },

    // Ghi 1 document đơn lẻ lên Firestore (tránh ghi đè cả collection để tiết kiệm hạn mức)
    async saveSingleDocToCloud(collectionName, docId, item) {
        if (!this.firestore || !this.isCloudReady) return { ok: false, reason: "cloud_not_ready" };
        try {
            await this.firestore.collection(collectionName).doc(String(docId)).set(item, { merge: true });
            return { ok: true };
        } catch (e) {
            console.warn(`Lỗi khi lưu [${collectionName}/${docId}] lên Firestore:`, e);
            return { ok: false, error: e };
        }
    },

    // Tải trực tiếp danh sách tài khoản & thành viên mới nhất từ Firestore (dùng khi đăng nhập trên thiết bị mới)
    async syncAuthDataFromCloud(timeoutMs = 5000) {
        if (!this.firestore || !this.isCloudReady) return false;
        try {
            const fetchPromise = Promise.all([
                this.firestore.collection("users").get(),
                this.firestore.collection("members").get()
            ]);
            const [usersSnap, membersSnap] = await Promise.race([
                fetchPromise,
                new Promise((_, reject) => setTimeout(() => reject(new Error("AUTH_SYNC_TIMEOUT")), timeoutMs))
            ]);

            if (!usersSnap.empty) {
                const cloudUsers = [];
                usersSnap.forEach(doc => cloudUsers.push(doc.data()));
                this.set(CONFIG.STORAGE_KEYS.USERS, cloudUsers);
                this.syncedCollections.add("users");
            }
            if (!membersSnap.empty) {
                const cloudMembers = [];
                membersSnap.forEach(doc => cloudMembers.push(doc.data()));
                this.set(CONFIG.STORAGE_KEYS.MEMBERS, cloudMembers);
                this.syncedCollections.add("members");
            }
            this.lastCloudError = null;
            this.updateCloudStatusBadge(true);
            return true;
        } catch (e) {
            console.warn("Không thể tải dữ liệu đăng nhập từ Firestore:", e);
            const msg = String(e && e.message || "");
            if ((e && e.code === "resource-exhausted") || msg.includes("Quota") || msg.includes("resource-exhausted")) {
                this.lastCloudError = "resource-exhausted";
                this.updateCloudStatusBadge(false, "⚠️ Cloud hết hạn mức hôm nay (đợi sau 15h)");
            }
            return false;
        }
    },

    // Chỉ đẩy đúng các bản ghi đăng ký cơm vừa thay đổi (1-3 bản ghi) lên Cloud Firestore (tốc độ nhanh, không chờ IndexedDB)
    async saveRegistrationItemsToCloud(items, timeoutOrOptions = 5000, maybeOptions = null) {
        if (!Array.isArray(items) || items.length === 0) {
            return { synced: true };
        }

        let timeoutMs = 5000;
        let options = maybeOptions || {};
        if (typeof timeoutOrOptions === "object" && timeoutOrOptions !== null) {
            options = timeoutOrOptions;
            timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 5000;
        } else if (typeof timeoutOrOptions === "number" && timeoutOrOptions > 0) {
            timeoutMs = timeoutOrOptions;
        }

        const queueOnFailure = !(options && options.queueOnFailure === false);
        if (queueOnFailure) {
            // Đưa vào hàng đợi tạm (chỉ dùng cho caller cho phép đồng bộ lại trước giờ khóa)
            this.queuePendingRegistrations(items);
        }

        if (!this.firestore || !this.isCloudReady) {
            return { synced: false, reason: "cloud_not_ready" };
        }

        if (typeof navigator !== "undefined" && navigator.onLine === false) {
            return { synced: false, reason: "offline" };
        }

        if (this.lastCloudError === "resource-exhausted") {
            return { synced: false, reason: "resource-exhausted" };
        }

        try {
            const colRef = this.firestore.collection("registrations");
            const batch = this.firestore.batch();

            items.forEach(item => {
                const normalized = {
                    ...item,
                    memberId: Number(item.memberId),
                    mealType: Number(item.mealType),
                    status: Number(item.status)
                };
                const docId = this.getRegistrationDocKey(normalized);
                batch.set(colRef.doc(docId), normalized, { merge: true });
            });

            await Promise.race([
                batch.commit(),
                new Promise((_, reject) => setTimeout(() => reject(new Error("CLOUD_SYNC_TIMEOUT")), timeoutMs))
            ]);

            this.lastCloudError = null;
            this.clearPendingRegistrations(items);
            console.log(`☁️ Đã đồng bộ lên máy chủ Firestore (${items.length} suất đăng ký).`);
            return { synced: true };
        } catch (e) {
            console.warn("Chưa thể xác nhận đồng bộ đăng ký cơm lên máy chủ Firestore:", e);
            const msg = String(e && e.message || "");
            let reason = msg || "sync_error";
            if ((e && e.code === "resource-exhausted") || msg.includes("Quota") || msg.includes("resource-exhausted")) {
                reason = "resource-exhausted";
                this.lastCloudError = "resource-exhausted";
                this.updateCloudStatusBadge(false, "⚠️ Cloud hết hạn mức hôm nay (đợi sau 15h)");
            } else if (e && e.code === "permission-denied") {
                reason = "permission-denied";
                this.lastCloudError = "permission-denied";
                this.updateCloudStatusBadge(false, "🔒 Cloud bị từ chối quyền ghi");
            }
            return { synced: false, reason, error: e };
        }
    },

    async flushPendingRegistrationsToCloud() {
        if (!this.firestore || !this.isCloudReady) return;
        if (this.lastCloudError === "resource-exhausted" || this.lastCloudError === "permission-denied") return;
        const pending = this.getPendingRegistrations();
        if (!pending || pending.length === 0) return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;

        // Chặn tuyệt đối việc đẩy bù các đăng ký đã quá giờ khóa khi có mạng trở lại
        const validPending = [];
        const expiredPending = [];
        const allMembers = this.getMembers();
        pending.forEach(item => {
            const pendingMember = item && item.memberId != null
                ? allMembers.find(m => Number(m.id) === Number(item.memberId)) || null
                : null;
            const isExpired = typeof MealService !== "undefined" &&
                typeof MealService.checkMealDeadline === "function" &&
                item && item.mealDate && item.mealType !== undefined &&
                MealService.checkMealDeadline(item.mealDate, item.mealType, pendingMember).isExpired;
            if (isExpired && !item._allowFlushAfterDeadline) {
                expiredPending.push(item);
            } else {
                validPending.push(item);
            }
        });

        if (expiredPending.length > 0) {
            this.set(this.PENDING_REGS_KEY, validPending);
            console.warn(`⚠️ Đã hủy ${expiredPending.length} bản ghi đăng ký lưu tạm do quá giờ khóa trước khi kịp đồng bộ.`);
            if (typeof App !== "undefined" && typeof App.showMealSyncErrorAlert === "function") {
                App.showMealSyncErrorAlert(`⚠️ Có ${expiredPending.length} thay đổi đăng ký cơm từ lúc mất mạng đã quá giờ khóa trước khi có mạng lại nên hệ thống KHÔNG tự đẩy lên máy chủ.`);
            }
        }

        if (validPending.length === 0) return;

        try {
            const CHUNK_SIZE = 450;
            for (let i = 0; i < validPending.length; i += CHUNK_SIZE) {
                const chunk = validPending.slice(i, i + CHUNK_SIZE);
                const res = await this.saveRegistrationItemsToCloud(chunk);
                if (!res.synced) break;
            }
        } catch (e) {
            console.warn("Lỗi khi đồng bộ lại hàng đợi đăng ký cơm:", e);
        }
    },

    // Tính ngày giới hạn giữ lại lịch sử (mặc định lùi đúng 1 tháng so với hôm nay, giữ nguyên các ngày >= mốc này)
    getHistoryRetentionCutoffDate(monthsBack = 1) {
        const base = typeof TimeSimulator !== "undefined" ? TimeSimulator.now() : new Date();
        const target = new Date(base.getFullYear(), base.getMonth() - monthsBack, base.getDate());
        const expectedMonth = (base.getMonth() - monthsBack + 12) % 12;
        if (target.getMonth() !== expectedMonth) {
            target.setDate(0);
        }
        const y = target.getFullYear();
        const m = String(target.getMonth() + 1).padStart(2, "0");
        const day = String(target.getDate()).padStart(2, "0");
        return `${y}-${m}-${day}`;
    },

    // Dọn dẹp toàn bộ lịch sử đăng ký cơm (registrations) và nhật ký can thiệp (histories) cũ hơn N tháng (mặc định > 1 tháng)
    async cleanupOldHistoryData(monthsBack = 1) {
        if (this.isCleaningOldHistory) {
            return { success: false, busy: true, message: "Đang tiến hành dọn dẹp dữ liệu, vui lòng chờ..." };
        }

        const cutoffDate = this.getHistoryRetentionCutoffDate(monthsBack);
        const cutoffParts = cutoffDate.split("-");
        const cutoffTimestamp = new Date(
            parseInt(cutoffParts[0], 10),
            parseInt(cutoffParts[1], 10) - 1,
            parseInt(cutoffParts[2], 10),
            0, 0, 0, 0
        ).getTime();
        const todayStr = this.getSyncMinDateString(0);
        this.isCleaningOldHistory = true;

        try {
            // 1. Dọn dữ liệu cũ trong LocalStorage cache
            const currentRegs = this.getRegistrations();
            const keptRegs = currentRegs.filter(r => !r.mealDate || r.mealDate >= cutoffDate);
            const localRemovedRegs = currentRegs.length - keptRegs.length;
            if (localRemovedRegs > 0) {
                this.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, keptRegs);
            }

            const currentHistories = this.getHistories();
            const keptHistories = currentHistories.filter(h => !h.mealDate || h.mealDate >= cutoffDate);
            const localRemovedHists = currentHistories.length - keptHistories.length;
            if (localRemovedHists > 0) {
                this.set(CONFIG.STORAGE_KEYS.HISTORIES, keptHistories);
            }

            const chatRooms = (typeof ChatService !== "undefined" && ChatService.ROOMS)
                ? Object.keys(ChatService.ROOMS)
                : ["general", "dutu", "priests"];
            let localRemovedChats = 0;
            const chatMap = this.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
            let chatMapChanged = false;
            chatRooms.forEach(rId => {
                const arr = Array.isArray(chatMap[rId]) ? chatMap[rId] : [];
                const kept = arr.filter(m => !m.createdAt || Number(m.createdAt) >= cutoffTimestamp);
                if (kept.length !== arr.length) {
                    localRemovedChats += (arr.length - kept.length);
                    chatMap[rId] = kept;
                    chatMapChanged = true;
                }
                if (typeof ChatService !== "undefined" && ChatService.memoryMessagesByRoom && Array.isArray(ChatService.memoryMessagesByRoom[rId])) {
                    const memArr = ChatService.memoryMessagesByRoom[rId];
                    const memKept = memArr.filter(m => !m.createdAt || Number(m.createdAt) >= cutoffTimestamp);
                    if (memKept.length !== memArr.length && !chatMapChanged) {
                        localRemovedChats += (memArr.length - memKept.length);
                    }
                    ChatService.memoryMessagesByRoom[rId] = memKept;
                }
            });
            if (chatMapChanged) {
                this.set(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, chatMap);
            }

            const pending = this.getPendingRegistrations();
            const keptPending = pending.filter(p => !p.mealDate || p.mealDate >= cutoffDate);
            if (keptPending.length !== pending.length) {
                this.set(this.PENDING_REGS_KEY, keptPending);
            }

            const currentSkipReports = this.getSkipReports();
            const keptSkipReports = currentSkipReports.filter(sr => !sr.mealDate || sr.mealDate >= cutoffDate);
            if (keptSkipReports.length !== currentSkipReports.length) {
                this.saveSkipReportsLocal(keptSkipReports);
            }

            Array.from(this.loadedPastDates).forEach(d => {
                if (d < cutoffDate) this.loadedPastDates.delete(d);
            });
            Array.from(this.loadedHistoryDates).forEach(d => {
                if (d < cutoffDate) this.loadedHistoryDates.delete(d);
            });

            // 2. Nếu có kết nối Cloud Firestore -> truy vấn & xóa batch các bản ghi + tin nhắn/ảnh chat cũ hơn cutoff
            let cloudDeletedRegs = 0;
            let cloudDeletedHists = 0;
            let cloudDeletedChats = 0;

            if (this.firestore && this.isCloudReady) {
                const [regSnap, histSnap, skipSnap, ...chatSnaps] = await Promise.all([
                    this.firestore.collection("registrations").where("mealDate", "<", cutoffDate).get(),
                    this.firestore.collection("histories").where("mealDate", "<", cutoffDate).get(),
                    this.firestore.collection("skip_reports").where("mealDate", "<", cutoffDate).get(),
                    ...chatRooms.map(rId =>
                        this.firestore.collection("chat_rooms").doc(rId).collection("messages")
                            .where("createdAt", "<", cutoffTimestamp)
                            .get()
                    )
                ]);

                const deleteRefs = [];
                regSnap.forEach(doc => {
                    cloudDeletedRegs++;
                    deleteRefs.push(doc.ref);
                });
                histSnap.forEach(doc => {
                    cloudDeletedHists++;
                    deleteRefs.push(doc.ref);
                });
                if (skipSnap && typeof skipSnap.forEach === "function") {
                    skipSnap.forEach(doc => {
                        deleteRefs.push(doc.ref);
                    });
                }
                chatSnaps.forEach(snap => {
                    if (!snap || typeof snap.forEach !== "function") return;
                    snap.forEach(doc => {
                        cloudDeletedChats++;
                        deleteRefs.push(doc.ref);
                    });
                });

                if (deleteRefs.length > 0) {
                    this.isMutatingCloud = true;
                    try {
                        const CHUNK_SIZE = 450;
                        for (let i = 0; i < deleteRefs.length; i += CHUNK_SIZE) {
                            const batch = this.firestore.batch();
                            deleteRefs.slice(i, i + CHUNK_SIZE).forEach(ref => batch.delete(ref));
                            await batch.commit();
                        }
                    } finally {
                        this.isMutatingCloud = false;
                    }
                }

                try {
                    localStorage.setItem(this.LAST_AUTO_CLEANUP_KEY, todayStr);
                } catch (e) {}
            }

            const deletedRegistrations = (this.firestore && this.isCloudReady) ? cloudDeletedRegs : localRemovedRegs;
            const deletedHistories = (this.firestore && this.isCloudReady) ? cloudDeletedHists : localRemovedHists;
            const deletedChatMessages = (this.firestore && this.isCloudReady) ? cloudDeletedChats : localRemovedChats;
            const totalDeleted = deletedRegistrations + deletedHistories + deletedChatMessages;

            if ((totalDeleted > 0 || localRemovedRegs > 0 || localRemovedHists > 0) && typeof window !== "undefined" && window.dispatchEvent) {
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "registrations" } }));
            }
            if (deletedChatMessages > 0 && typeof window !== "undefined" && window.dispatchEvent) {
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "chat_messages" } }));
            }

            return {
                success: true,
                cutoffDate,
                deletedRegistrations,
                deletedHistories,
                deletedChatMessages,
                totalDeleted,
                cloudSynced: Boolean(this.firestore && this.isCloudReady)
            };
        } catch (e) {
            console.warn("Lỗi khi dọn dẹp dữ liệu lịch sử cũ hơn 1 tháng:", e);
            return {
                success: false,
                cutoffDate,
                deletedRegistrations: 0,
                deletedHistories: 0,
                deletedChatMessages: 0,
                totalDeleted: 0,
                error: e,
                message: "Không thể dọn dữ liệu trên Cloud lúc này. Vui lòng thử lại sau!"
            };
        } finally {
            this.isCleaningOldHistory = false;
        }
    },

    // Chạy tự động tối đa 1 lần/ngày khi Admin đăng nhập để không tốn lượt đọc ở các lần F5 trong ngày
    async runAutoCleanupIfDue() {
        if (!this.firestore || !this.isCloudReady) return null;
        if (typeof AuthService !== "undefined" && typeof AuthService.isAdmin === "function" && !AuthService.isAdmin()) {
            return null;
        }
        if (this.lastCloudError === "resource-exhausted" || this.lastCloudError === "permission-denied") {
            return null;
        }

        const todayStr = this.getSyncMinDateString(0);
        try {
            if (localStorage.getItem(this.LAST_AUTO_CLEANUP_KEY) === todayStr) {
                return { skipped: true };
            }
        } catch (e) {}

        const res = await this.cleanupOldHistoryData(1);
        if (res && res.success && res.totalDeleted > 0) {
            console.log(`🧹 Đã tự động dọn ${res.totalDeleted} bản ghi lịch sử cũ trước ${res.cutoffDate}.`);
        }
        return res;
    },

    getUtf8ByteLength(str) {
        const text = String(str || "");
        if (typeof TextEncoder !== "undefined") {
            return new TextEncoder().encode(text).length;
        }
        try {
            return unescape(encodeURIComponent(text)).length;
        } catch (e) {
            return text.length * 2;
        }
    },

    estimateFirestoreDocBytes(docPath, dataObj) {
        const pathBytes = this.getUtf8ByteLength(docPath) + 32;
        const jsonBytes = this.getUtf8ByteLength(JSON.stringify(dataObj || {}));
        // Cộng nhẹ ~48 bytes overhead cho metadata & index trường cơ bản
        return pathBytes + jsonBytes + 48;
    },

    measureLocalStorageBytes() {
        let total = 0;
        try {
            if (typeof localStorage !== "undefined" && typeof localStorage.length === "number") {
                for (let i = 0; i < localStorage.length; i++) {
                    const key = localStorage.key(i);
                    const val = key ? localStorage.getItem(key) : "";
                    total += this.getUtf8ByteLength(key) + this.getUtf8ByteLength(val);
                }
            }
        } catch (e) {}
        return total;
    },

    getCurrentMonthString() {
        const now = typeof TimeSimulator !== "undefined" ? TimeSimulator.now() : new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    },

    getMonthlyEgressStats() {
        const currentMonth = this.getCurrentMonthString();
        const fallback = { month: currentMonth, totalBytes: 0, chatBytes: 0, otherBytes: 0 };
        const stored = this.get(this.MONTHLY_EGRESS_KEY, null);
        if (!stored || stored.month !== currentMonth) {
            return fallback;
        }
        return {
            month: currentMonth,
            totalBytes: Number(stored.totalBytes) || 0,
            chatBytes: Number(stored.chatBytes) || 0,
            otherBytes: Number(stored.otherBytes) || 0
        };
    },

    trackCloudEgressBytes(category, bytes) {
        const amount = Number(bytes) || 0;
        if (amount <= 0) return;
        const stats = this.getMonthlyEgressStats();
        stats.totalBytes += amount;
        if (category === "chat") {
            stats.chatBytes += amount;
        } else {
            stats.otherBytes += amount;
        }
        this.set(this.MONTHLY_EGRESS_KEY, stats);
    },

    trackSnapshotEgress(colPath, snapshot, category = "other") {
        if (!snapshot) return;
        let bytes = 0;
        if (typeof snapshot.docChanges === "function") {
            const changes = snapshot.docChanges();
            if (Array.isArray(changes)) {
                changes.forEach(change => {
                    if (change && (change.type === "added" || change.type === "modified") && change.doc) {
                        bytes += this.estimateFirestoreDocBytes(`${colPath}/${change.doc.id}`, change.doc.data());
                    }
                });
            }
        } else if (typeof snapshot.forEach === "function") {
            snapshot.forEach(doc => {
                bytes += this.estimateFirestoreDocBytes(`${colPath}/${doc.id}`, doc.data());
            });
        }
        if (bytes > 0) {
            this.trackCloudEgressBytes(category, bytes);
        }
    },

    buildBandwidthEstimate({ activeMembers, chatByRoom, memberBundleBytes, regBytes }) {
        const activeCount = Array.isArray(activeMembers) ? activeMembers.length : 0;
        const priestCount = Array.isArray(activeMembers)
            ? activeMembers.filter(m => typeof normalizeMemberRole === "function" && normalizeMemberRole(m.role) === CONFIG.ROLES.PRIEST).length
            : 0;
        const dutuCount = Math.max(0, activeCount - priestCount);

        const gBytes = (chatByRoom.general && chatByRoom.general.bytes) || 0;
        const dBytes = (chatByRoom.dutu && chatByRoom.dutu.bytes) || 0;
        const pBytes = (chatByRoom.priests && chatByRoom.priests.bytes) || 0;

        // Ước tính băng thông chat toàn cộng đoàn = mỗi tin nhắn/ảnh được các thành viên trong nhóm đó tải xem
        const estChatCommunityBytes =
            (gBytes * (activeCount + 1)) +
            (dBytes * (dutuCount + 1)) +
            (pBytes * (priestCount + 1));

        const now = typeof TimeSimulator !== "undefined" ? TimeSimulator.now() : new Date();
        const daysInMonthSoFar = Math.max(1, now.getDate());
        // Ước tính đồng bộ suất ăn hàng ngày: ~2 lần mở/ngày mỗi thành viên (gói thành viên + suất hôm nay)
        const dailySyncPayload = Math.max(12 * 1024, Math.min(memberBundleBytes || 0, 25 * 1024) + Math.min(regBytes || 0, 20 * 1024));
        const estMealCommunityBytes = (activeCount + 1) * dailySyncPayload * 2 * daysInMonthSoFar;
        const estTotalCommunityBytes = estChatCommunityBytes + estMealCommunityBytes;

        return {
            quotaBytes: 10 * 1024 * 1024 * 1024, // 10 GiB / tháng
            deviceMonthStats: this.getMonthlyEgressStats(),
            activeParticipants: { total: activeCount + 1, dutu: dutuCount + 1, priests: priestCount + 1 },
            daysInMonthSoFar,
            estChatCommunityBytes,
            estMealCommunityBytes,
            estTotalCommunityBytes
        };
    },

    getCurrentTimeMs() {
        if (typeof TimeSimulator !== "undefined" && typeof TimeSimulator.now === "function") {
            const d = TimeSimulator.now();
            if (d instanceof Date && !Number.isNaN(d.getTime())) {
                return d.getTime();
            }
        }
        return Date.now();
    },

    formatCooldownRemaining(remainingMs) {
        const totalMinutes = Math.max(1, Math.ceil(Number(remainingMs || 0) / 60000));
        const days = Math.floor(totalMinutes / (24 * 60));
        const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
        const mins = totalMinutes % 60;
        if (days > 0) {
            return hours > 0 ? `${days} ngày ${hours} giờ` : `${days} ngày`;
        }
        if (hours > 0) {
            return mins > 0 ? `${hours} giờ ${mins} phút` : `${hours} giờ`;
        }
        return `${totalMinutes} phút`;
    },

    formatUnlockDateTime(timestampMs) {
        const d = new Date(Number(timestampMs || 0));
        if (Number.isNaN(d.getTime())) return "";
        if (typeof TimeSimulator !== "undefined" && typeof TimeSimulator.formatDateTimeDisplay === "function") {
            return TimeSimulator.formatDateTimeDisplay(d);
        }
        const day = String(d.getDate()).padStart(2, "0");
        const month = String(d.getMonth() + 1).padStart(2, "0");
        const year = d.getFullYear();
        const hours = String(d.getHours()).padStart(2, "0");
        const mins = String(d.getMinutes()).padStart(2, "0");
        return `${day}/${month}/${year} ${hours}:${mins}`;
    },

    getLastCloudMeasureAt() {
        try {
            const raw = localStorage.getItem(this.CLOUD_MEASURE_LOCK_KEY);
            const parsed = Number(raw);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        } catch (e) {
            return 0;
        }
    },

    setLastCloudMeasureAtLocal(timestampMs) {
        const clean = Number(timestampMs);
        if (!Number.isFinite(clean) || clean <= 0) return false;
        try {
            localStorage.setItem(this.CLOUD_MEASURE_LOCK_KEY, String(Math.floor(clean)));
            return true;
        } catch (e) {
            return false;
        }
    },

    getCloudMeasureCooldownState(nowMs = this.getCurrentTimeMs()) {
        const cooldownMs = this.CLOUD_MEASURE_COOLDOWN_MS;
        const lastMeasureAt = this.getLastCloudMeasureAt();
        if (!lastMeasureAt || nowMs >= lastMeasureAt + cooldownMs) {
            return {
                locked: false,
                cooldownMs,
                lastMeasureAt,
                unlockAt: 0,
                remainingMs: 0,
                remainingLabel: "",
                unlockDisplay: ""
            };
        }
        const unlockAt = lastMeasureAt + cooldownMs;
        const remainingMs = Math.max(0, unlockAt - nowMs);
        return {
            locked: true,
            cooldownMs,
            lastMeasureAt,
            unlockAt,
            remainingMs,
            remainingLabel: this.formatCooldownRemaining(remainingMs),
            unlockDisplay: this.formatUnlockDateTime(unlockAt)
        };
    },

    async syncCloudMeasureLockFromCloud(forceCheck = false) {
        if (!this.firestore || !this.isCloudReady) return this.getCloudMeasureCooldownState();
        if (!forceCheck && typeof AuthService !== "undefined" && typeof AuthService.isAdmin === "function" && !AuthService.isAdmin()) {
            return this.getCloudMeasureCooldownState();
        }
        try {
            const colRef = this.firestore.collection("app_cache");
            if (colRef && typeof colRef.doc === "function") {
                const docRef = colRef.doc("cloud_measure_meta");
                if (docRef && typeof docRef.get === "function") {
                    const snap = await docRef.get();
                    const cloudData = snap && snap.exists && typeof snap.data === "function" ? snap.data() : null;
                    const cloudTs = cloudData ? Number(cloudData.lastMeasureAt) : 0;
                    const localTs = this.getLastCloudMeasureAt();
                    if (Number.isFinite(cloudTs) && cloudTs > localTs) {
                        this.setLastCloudMeasureAtLocal(cloudTs);
                        if (typeof window !== "undefined" && window.dispatchEvent) {
                            window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "cloud_measure_meta" } }));
                        }
                    }
                }
            }
        } catch (e) {}
        this._cloudMeasureLockSynced = true;
        return this.getCloudMeasureCooldownState();
    },

    async saveCloudMeasureTimestamp(timestampMs = this.getCurrentTimeMs(), syncToCloud = true) {
        const cleanTs = Math.floor(Number(timestampMs) || this.getCurrentTimeMs());
        this.setLastCloudMeasureAtLocal(cleanTs);
        if (!syncToCloud || !this.firestore || !this.isCloudReady) return true;
        try {
            const colRef = this.firestore.collection("app_cache");
            if (colRef && typeof colRef.doc === "function") {
                const docRef = colRef.doc("cloud_measure_meta");
                if (docRef && typeof docRef.set === "function") {
                    await docRef.set({
                        lastMeasureAt: cleanTs,
                        updatedAt: cleanTs
                    }, { merge: true });
                }
            }
        } catch (e) {
            console.warn("Không thể lưu mốc khóa đo dung lượng lên Cloud:", e);
        }
        return true;
    },

    async measureCloudStorageUsage(options = {}) {
        const enforceCooldown = Boolean(options && options.enforceCooldown === true);
        const recordLock = !(options && options.recordLock === false);

        if (enforceCooldown) {
            let cooldown = this.getCloudMeasureCooldownState();
            if (!cooldown.locked && !this._cloudMeasureLockSynced && this.firestore && this.isCloudReady) {
                cooldown = await this.syncCloudMeasureLockFromCloud(true);
            }
            if (cooldown.locked) {
                return {
                    success: false,
                    locked: true,
                    cooldown,
                    message: `🔒 Nút đo dung lượng đang tạm khóa 3 ngày để tránh đầy băng thông. Vui lòng đợi thêm ${cooldown.remainingLabel} (mở khóa lúc ${cooldown.unlockDisplay}).`
                };
            }
        }

        const localBytes = this.measureLocalStorageBytes();
        const chatRooms = (typeof ChatService !== "undefined" && ChatService.ROOMS)
            ? Object.keys(ChatService.ROOMS)
            : ["general", "dutu", "priests"];

        if (!this.firestore || !this.isCloudReady) {
            const members = this.getMembers();
            const users = this.getUsers();
            const regs = this.getRegistrations();
            const hists = this.getHistories();
            const chatMap = this.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
            let chatCount = 0;
            let chatImageCount = 0;
            let chatBytes = 0;
            let chatImageBytes = 0;
            const chatByRoom = {};

            chatRooms.forEach(rId => {
                const arr = (typeof ChatService !== "undefined" && ChatService.memoryMessagesByRoom && Array.isArray(ChatService.memoryMessagesByRoom[rId]))
                    ? ChatService.memoryMessagesByRoom[rId]
                    : (Array.isArray(chatMap[rId]) ? chatMap[rId] : []);
                let rBytes = 0;
                let rImgCount = 0;
                let rImgBytes = 0;
                arr.forEach(m => {
                    chatCount++;
                    const b = this.estimateFirestoreDocBytes(`chat_rooms/${rId}/messages/${m.id || chatCount}`, m);
                    chatBytes += b;
                    rBytes += b;
                    if (m.imageData) {
                        chatImageCount++;
                        rImgCount++;
                        const ib = this.getUtf8ByteLength(m.imageData);
                        chatImageBytes += ib;
                        rImgBytes += ib;
                    }
                });
                chatByRoom[rId] = { count: arr.length, bytes: rBytes, imageCount: rImgCount, imageBytes: rImgBytes };
            });

            const memberBytes = members.reduce((s, m, i) => s + this.estimateFirestoreDocBytes(`members/member_${m.id || i}`, m), 0);
            const userBytes = users.reduce((s, u, i) => s + this.estimateFirestoreDocBytes(`users/${u.id || i}`, u), 0);
            const regBytes = regs.reduce((s, r, i) => s + this.estimateFirestoreDocBytes(`registrations/${this.getRegistrationDocKey(r) || i}`, r), 0);
            const histBytes = hists.reduce((s, h, i) => s + this.estimateFirestoreDocBytes(`histories/${h.id || i}`, h), 0);
            const totalBytes = memberBytes + userBytes + regBytes + histBytes + chatBytes;
            const activeMembers = members.filter(m => m.isActive !== false);
            if (recordLock) {
                await this.saveCloudMeasureTimestamp(this.getCurrentTimeMs(), false);
            }

            return {
                success: true,
                source: "local",
                totalBytes,
                scanDownloadBytes: 0,
                quotaBytes: 1024 * 1024 * 1024,
                totalDocs: members.length + users.length + regs.length + hists.length + chatCount,
                localBytes,
                cooldown: this.getCloudMeasureCooldownState(),
                bandwidth: this.buildBandwidthEstimate({
                    activeMembers,
                    chatByRoom,
                    memberBundleBytes: memberBytes,
                    regBytes
                }),
                breakdown: {
                    chat: { count: chatCount, imageCount: chatImageCount, imageBytes: chatImageBytes, bytes: chatBytes, byRoom: chatByRoom },
                    registrations: { count: regs.length, bytes: regBytes },
                    histories: { count: hists.length, bytes: histBytes },
                    accountsAndConfig: { count: members.length + users.length, bytes: memberBytes + userBytes }
                }
            };
        }

        try {
            const [membersSnap, usersSnap, authLinksSnap, appCacheSnap, regsSnap, histsSnap, skipReportsSnap, ...chatSnaps] = await Promise.all([
                this.firestore.collection("members").get(),
                this.firestore.collection("users").get(),
                this.firestore.collection("auth_links").get(),
                this.firestore.collection("app_cache").get(),
                this.firestore.collection("registrations").get(),
                this.firestore.collection("histories").get(),
                this.firestore.collection("skip_reports").get(),
                ...chatRooms.map(rId =>
                    this.firestore.collection("chat_rooms").doc(rId).collection("messages").get()
                )
            ]);

            const sumSnap = (colPath, snap) => {
                let count = 0;
                let bytes = 0;
                if (snap && typeof snap.forEach === "function") {
                    snap.forEach(doc => {
                        count++;
                        bytes += this.estimateFirestoreDocBytes(`${colPath}/${doc.id}`, doc.data());
                    });
                }
                return { count, bytes };
            };

            const memStat = sumSnap("members", membersSnap);
            const usrStat = sumSnap("users", usersSnap);
            const linkStat = sumSnap("auth_links", authLinksSnap);
            const cacheStat = sumSnap("app_cache", appCacheSnap);
            const regStat = sumSnap("registrations", regsSnap);
            const histStat = sumSnap("histories", histsSnap);
            const skipStat = sumSnap("skip_reports", skipReportsSnap);

            const cloudActiveMembers = [];
            if (membersSnap && typeof membersSnap.forEach === "function") {
                membersSnap.forEach(doc => {
                    const data = doc.data();
                    if (data && data.isActive !== false) cloudActiveMembers.push(data);
                });
            }

            let chatCount = 0;
            let chatImageCount = 0;
            let chatBytes = 0;
            let chatImageBytes = 0;
            const chatByRoom = {};
            chatSnaps.forEach((snap, idx) => {
                const rId = chatRooms[idx];
                let rCount = 0;
                let rBytes = 0;
                let rImgCount = 0;
                let rImgBytes = 0;
                if (snap && typeof snap.forEach === "function") {
                    snap.forEach(doc => {
                        const data = doc.data() || {};
                        rCount++;
                        chatCount++;
                        const b = this.estimateFirestoreDocBytes(`chat_rooms/${rId}/messages/${doc.id}`, data);
                        chatBytes += b;
                        rBytes += b;
                        if (data.imageData) {
                            chatImageCount++;
                            rImgCount++;
                            const ib = this.getUtf8ByteLength(data.imageData);
                            chatImageBytes += ib;
                            rImgBytes += ib;
                        }
                    });
                }
                chatByRoom[rId] = { count: rCount, bytes: rBytes, imageCount: rImgCount, imageBytes: rImgBytes };
            });

            const accountsCount = memStat.count + usrStat.count + linkStat.count + cacheStat.count;
            const accountsBytes = memStat.bytes + usrStat.bytes + linkStat.bytes + cacheStat.bytes;
            const totalDocs = accountsCount + regStat.count + histStat.count + skipStat.count + chatCount;
            const totalBytes = accountsBytes + regStat.bytes + histStat.bytes + skipStat.bytes + chatBytes;

            // Ghi nhận băng thông thực tế đã tải cho chính lần đo này
            this.trackCloudEgressBytes("chat", chatBytes);
            this.trackCloudEgressBytes("other", totalBytes - chatBytes);

            if (recordLock) {
                await this.saveCloudMeasureTimestamp(this.getCurrentTimeMs(), true);
            }

            return {
                success: true,
                source: "cloud",
                totalBytes,
                scanDownloadBytes: totalBytes,
                quotaBytes: 1024 * 1024 * 1024,
                totalDocs,
                localBytes,
                cooldown: this.getCloudMeasureCooldownState(),
                bandwidth: this.buildBandwidthEstimate({
                    activeMembers: cloudActiveMembers,
                    chatByRoom,
                    memberBundleBytes: memStat.bytes,
                    regBytes: regStat.bytes
                }),
                breakdown: {
                    chat: { count: chatCount, imageCount: chatImageCount, imageBytes: chatImageBytes, bytes: chatBytes, byRoom: chatByRoom },
                    registrations: regStat,
                    histories: { count: histStat.count + skipStat.count, bytes: histStat.bytes + skipStat.bytes },
                    accountsAndConfig: { count: accountsCount, bytes: accountsBytes }
                }
            };
        } catch (err) {
            console.warn("Lỗi khi đo dung lượng Cloud Firestore:", err);
            return {
                success: false,
                message: "Không thể đo dung lượng Cloud lúc này (mất mạng hoặc vượt hạn mức đọc). Vui lòng thử lại!"
            };
        }
    },

    toInternalAuthEmail(userName) {
        const clean = String(userName || "").trim().toLowerCase().replace(/\s+/g, "");
        if (!clean) return "";
        return clean.includes("@") ? clean : `${clean}@dangkycom.local`;
    },

    getSecondaryAuth() {
        if (typeof firebase === "undefined" || typeof firebase.auth !== "function" || typeof FIREBASE_CONFIG === "undefined") {
            return null;
        }
        const appName = "AccountProvisioner";
        if (!this.secAuthApp) {
            const existing = (firebase.apps || []).find(a => a.name === appName);
            this.secAuthApp = existing || firebase.initializeApp(FIREBASE_CONFIG, appName);
        }
        return typeof this.secAuthApp.auth === "function" ? this.secAuthApp.auth() : null;
    },

    async fetchSignedInUserProfile(uid, userName = "", timeoutMs = 8000) {
        if (!uid) return null;
        if (!this.firestore || !this.isCloudReady) {
            const localUsers = this.getUsers();
            return localUsers.find(u => u.authUid === uid || (userName && (u.userName || "").toLowerCase() === userName.trim().toLowerCase())) || null;
        }

        const lookupPromise = (async () => {
            let profile = null;
            const snap = await this.firestore.collection("users").where("authUid", "==", String(uid)).limit(1).get();
            if (!snap.empty) {
                const doc = snap.docs[0];
                profile = { ...doc.data(), id: doc.data().id || doc.id };
            } else {
                const linkDoc = await this.firestore.collection("auth_links").doc(String(uid)).get();
                if (linkDoc.exists && linkDoc.data() && linkDoc.data().userDocId) {
                    const uDoc = await this.firestore.collection("users").doc(String(linkDoc.data().userDocId)).get();
                    if (uDoc.exists) {
                        profile = { ...uDoc.data(), id: uDoc.data().id || uDoc.id };
                    }
                }
            }

            if (profile) {
                const isAdminProfile = typeof AuthService !== "undefined" && typeof AuthService.isAdminUserRecord === "function"
                    ? AuthService.isAdminUserRecord(profile)
                    : (String(profile.role || "").trim().toLowerCase() === "admin" || String(profile.id || "") === "user_admin");
                if (!isAdminProfile) {
                    const users = this.getUsers();
                    const idx = users.findIndex(u =>
                        (u.authUid && u.authUid === profile.authUid) ||
                        (u.id && u.id === profile.id) ||
                        ((u.userName || "").toLowerCase() === (profile.userName || "").toLowerCase())
                    );
                    if (idx >= 0) {
                        users[idx] = profile;
                    } else {
                        users.push(profile);
                    }
                    this.set(CONFIG.STORAGE_KEYS.USERS, users);
                }
            }
            return profile;
        })();

        let timerId = null;
        const timeoutPromise = new Promise((_, reject) => {
            timerId = setTimeout(() => reject(new Error("Timeout tải hồ sơ tài khoản")), timeoutMs);
        });

        try {
            return await Promise.race([lookupPromise, timeoutPromise]);
        } catch (err) {
            console.warn("Lỗi tải hồ sơ Firebase Auth:", err);
            const localUsers = this.getUsers();
            return localUsers.find(u => u.authUid === uid) || null;
        } finally {
            if (timerId) clearTimeout(timerId);
        }
    },

    async syncAuthMetadataToCloud(userObj, authUid, authEmail) {
        if (!userObj || !authUid) return;
        userObj.authUid = authUid;
        userObj.authEmail = authEmail;

        const users = this.getUsers();
        const idx = users.findIndex(u => u.id === userObj.id || ((u.userName || "").toLowerCase() === (userObj.userName || "").toLowerCase()));
        if (idx >= 0) {
            users[idx].authUid = authUid;
            users[idx].authEmail = authEmail;
            this.set(CONFIG.STORAGE_KEYS.USERS, users);
        }

        if (this.firestore && this.isCloudReady) {
            const batch = this.firestore.batch();
            const userDocId = String(userObj.id || userObj.userName);
            batch.set(this.firestore.collection("users").doc(userDocId), {
                ...userObj,
                authUid,
                authEmail
            }, { merge: true });
            batch.set(this.firestore.collection("auth_links").doc(String(authUid)), {
                authUid,
                authEmail,
                userDocId,
                userName: userObj.userName || "",
                memberId: userObj.memberId ?? null,
                role: userObj.role || ""
            });
            await batch.commit();
        }
    },

    async provisionAuthUserInCloud(userObj, rawPassword = "") {
        if (!userObj || !userObj.userName || !this.isCloudReady || !this.firestore) {
            return { ok: false, skipped: true };
        }
        const secAuth = this.getSecondaryAuth();
        if (!secAuth) return { ok: false, skipped: true };

        const authEmail = this.toInternalAuthEmail(userObj.userName);
        const pwd = String(rawPassword || userObj.password || "Member@12345");
        try {
            const cred = await secAuth.createUserWithEmailAndPassword(authEmail, pwd);
            const uid = cred && cred.user ? cred.user.uid : null;
            if (uid) {
                await this.syncAuthMetadataToCloud(userObj, uid, authEmail);
            }
            return { ok: true, authUid: uid, authEmail };
        } catch (err) {
            if (err && err.code === "auth/email-already-in-use") {
                try {
                    const signInCred = await secAuth.signInWithEmailAndPassword(authEmail, pwd);
                    const uid = signInCred && signInCred.user ? signInCred.user.uid : null;
                    if (uid) {
                        await this.syncAuthMetadataToCloud(userObj, uid, authEmail);
                    }
                    return { ok: true, authUid: uid, authEmail, reused: true };
                } catch (e2) {
                    console.warn("Tài khoản Auth đã tồn tại nhưng không thể liên kết lại:", e2);
                }
            }
            console.warn("Lỗi tạo tài khoản Firebase Auth:", err);
            return { ok: false, error: err };
        } finally {
            try {
                await secAuth.signOut();
            } catch (_) {}
        }
    },

    async provisionBulkAuthUsersInCloud(userObjs = []) {
        if (!Array.isArray(userObjs) || userObjs.length === 0) return [];
        const results = [];
        for (const u of userObjs) {
            this.saveSingleDocToCloud("users", u.id, u);
            const res = await this.provisionAuthUserInCloud(u, u.password);
            results.push({ user: u, ...res });
        }
        return results;
    },

    async updateAuthUserInCloud(oldUserSnapshot, updatedUser, newRawPassword = "") {
        if (!updatedUser || !this.isCloudReady || !this.firestore) {
            return { ok: false, skipped: true };
        }
        const oldName = oldUserSnapshot && oldUserSnapshot.userName ? String(oldUserSnapshot.userName).trim() : "";
        const newName = updatedUser.userName ? String(updatedUser.userName).trim() : "";
        const userNameChanged = Boolean(oldName && newName && oldName.toLowerCase() !== newName.toLowerCase());
        const isTargetAdmin = (typeof normalizeMemberRole === "function" && normalizeMemberRole(updatedUser.role) === CONFIG.ROLES.ADMIN) ||
            (oldUserSnapshot && oldUserSnapshot.id === "user_admin");

        if (isTargetAdmin && !userNameChanged && newRawPassword && this.auth && this.auth.currentUser) {
            try {
                await this.auth.currentUser.updatePassword(String(newRawPassword));
                return { ok: true };
            } catch (err) {
                console.warn("Không thể cập nhật mật khẩu Admin trên Firebase Auth:", err);
                return { ok: false, error: err };
            }
        }

        const secAuth = this.getSecondaryAuth();
        if (!secAuth) return { ok: false, skipped: true };

        try {
            if (userNameChanged) {
                const newEmail = this.toInternalAuthEmail(newName);
                const targetPwd = String(newRawPassword || (oldUserSnapshot && oldUserSnapshot.password) || updatedUser.password || "Member@12345");
                const newCred = await secAuth.createUserWithEmailAndPassword(newEmail, targetPwd);
                const newUid = newCred && newCred.user ? newCred.user.uid : null;
                if (newUid) {
                    await this.syncAuthMetadataToCloud(updatedUser, newUid, newEmail);
                }
                await secAuth.signOut();

                if (oldUserSnapshot && oldUserSnapshot.password) {
                    try {
                        const oldCred = await secAuth.signInWithEmailAndPassword(this.toInternalAuthEmail(oldName), String(oldUserSnapshot.password));
                        if (oldCred && oldCred.user) {
                            await oldCred.user.delete();
                        }
                    } catch (delErr) {
                        console.warn("Không thể xóa tài khoản Auth cũ sau khi đổi username:", delErr);
                    }
                    if (oldUserSnapshot.authUid && oldUserSnapshot.authUid !== newUid) {
                        try {
                            await this.firestore.collection("auth_links").doc(String(oldUserSnapshot.authUid)).delete();
                        } catch (_) {}
                    }
                }
                return { ok: true, authUid: newUid, authEmail: newEmail };
            }

            if (newRawPassword && newName) {
                const oldPwd = oldUserSnapshot && oldUserSnapshot.password ? String(oldUserSnapshot.password) : "";
                if (!oldPwd) {
                    return await this.provisionAuthUserInCloud(updatedUser, newRawPassword);
                }
                try {
                    const cred = await secAuth.signInWithEmailAndPassword(this.toInternalAuthEmail(newName), oldPwd);
                    if (cred && cred.user) {
                        await cred.user.updatePassword(String(newRawPassword));
                        if (!updatedUser.authUid) {
                            await this.syncAuthMetadataToCloud(updatedUser, cred.user.uid, this.toInternalAuthEmail(newName));
                        }
                    }
                    return { ok: true };
                } catch (err) {
                    if (err && err.code === "auth/user-not-found") {
                        return await this.provisionAuthUserInCloud(updatedUser, newRawPassword);
                    }
                    console.warn("Không thể đổi mật khẩu thành viên trên Firebase Auth:", err);
                    return { ok: false, error: err };
                }
            }

            if (updatedUser.authUid) {
                await this.syncAuthMetadataToCloud(updatedUser, updatedUser.authUid, updatedUser.authEmail || this.toInternalAuthEmail(newName));
            }
            return { ok: true };
        } catch (err) {
            console.warn("Lỗi đồng bộ cập nhật tài khoản Firebase Auth:", err);
            return { ok: false, error: err };
        } finally {
            try {
                await secAuth.signOut();
            } catch (_) {}
        }
    },

    async deleteAuthUsersInCloud(userObjs = []) {
        if (!Array.isArray(userObjs) || userObjs.length === 0 || !this.isCloudReady) return;
        const secAuth = this.getSecondaryAuth();
        if (!secAuth) return;

        for (const u of userObjs) {
            if (!u || !u.userName || !u.password) continue;
            if (typeof normalizeMemberRole === "function" && normalizeMemberRole(u.role) === CONFIG.ROLES.ADMIN) continue;
            const authEmail = this.toInternalAuthEmail(u.userName);
            try {
                const cred = await secAuth.signInWithEmailAndPassword(authEmail, String(u.password));
                if (cred && cred.user) {
                    await cred.user.delete();
                }
            } catch (err) {
                console.warn("Không thể xóa tài khoản Firebase Auth của", u.userName, err);
            } finally {
                try {
                    await secAuth.signOut();
                } catch (_) {}
            }
        }
    },

    // Xóa vĩnh viễn dữ liệu thành viên trên Cloud Firestore và cập nhật lại danh sách thành viên còn lại trong cùng 1 batch nguyên tử
    async deleteMemberAndSyncToCloud(memberId, reindexedMembers = [], userDocIds = [], regDocIds = [], historyDocIds = []) {
        if (!this.firestore || !this.isCloudReady) return;

        const numId = Number(memberId);
        this.isMutatingCloud = true;

        try {
            const ops = [];
            const seenPaths = new Set();
            const addDeleteOp = (ref) => {
                if (ref && !seenPaths.has(ref.path)) {
                    seenPaths.add(ref.path);
                    ops.push({ type: "delete", ref });
                }
            };

            // 1. Thu thập tất cả document member cần xóa (theo docId chuẩn và quét theo trường id để tránh sót)
            addDeleteOp(this.firestore.collection("members").doc(`member_${numId}`));
            addDeleteOp(this.firestore.collection("members").doc(String(numId)));
            try {
                const membersSnap = await this.firestore.collection("members").get();
                membersSnap.forEach(doc => {
                    const data = doc.data();
                    if (data && Number(data.id) === numId) {
                        addDeleteOp(doc.ref);
                    }
                });
            } catch (e) {
                console.warn("Không thể quét collection members, xóa theo docId trực tiếp:", e);
            }

            // 2. Thu thập tất cả document users & auth_links liên quan
            userDocIds.forEach(uId => {
                addDeleteOp(this.firestore.collection("users").doc(String(uId)));
            });
            try {
                const usersSnap = await this.firestore.collection("users").where("memberId", "==", numId).get();
                usersSnap.forEach(doc => {
                    addDeleteOp(doc.ref);
                    const uData = doc.data() || {};
                    if (uData.authUid) {
                        addDeleteOp(this.firestore.collection("auth_links").doc(String(uData.authUid)));
                    }
                });
            } catch (e) {
                console.warn("Không thể truy vấn users theo memberId:", e);
            }
            try {
                const authLinksSnap = await this.firestore.collection("auth_links").where("memberId", "==", numId).get();
                authLinksSnap.forEach(doc => addDeleteOp(doc.ref));
            } catch (e) {
                console.warn("Không thể truy vấn auth_links theo memberId:", e);
            }

            // 3. Cập nhật lại mã (code 1..N) cho các thành viên còn lại và bản gộp members_bundle trong cùng batch
            reindexedMembers.forEach(m => {
                const ref = this.firestore.collection("members").doc(`member_${m.id}`);
                ops.push({ type: "set", ref, data: m });
            });
            ops.push({
                type: "set",
                ref: this.firestore.collection("app_cache").doc("members_bundle"),
                data: { items: reindexedMembers, updatedAt: Date.now() }
            });

            // 4. Thu thập registrations liên quan
            regDocIds.forEach(rId => {
                addDeleteOp(this.firestore.collection("registrations").doc(String(rId)));
            });
            try {
                const regsSnap = await this.firestore.collection("registrations").where("memberId", "==", numId).get();
                regsSnap.forEach(doc => addDeleteOp(doc.ref));
            } catch (e) {
                console.warn("Không thể truy vấn registrations theo memberId:", e);
            }

            // 5. Thu thập histories liên quan
            historyDocIds.forEach(hId => {
                addDeleteOp(this.firestore.collection("histories").doc(String(hId)));
            });
            try {
                const histSnap = await this.firestore.collection("histories").where("memberId", "==", numId).get();
                histSnap.forEach(doc => addDeleteOp(doc.ref));
            } catch (e) {
                console.warn("Không thể truy vấn histories theo memberId:", e);
            }

            // Thực thi theo từng batch (giới hạn Firestore là 500 ops/batch)
            const CHUNK_SIZE = 450;
            for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
                const chunk = ops.slice(i, i + CHUNK_SIZE);
                const batch = this.firestore.batch();
                chunk.forEach(op => {
                    if (op.type === "delete") {
                        batch.delete(op.ref);
                    } else {
                        batch.set(op.ref, op.data, { merge: true });
                    }
                });
                await batch.commit();
            }

            console.log(`☁️ Đã xóa vĩnh viễn thành viên #${numId} và đồng bộ danh sách còn lại lên Firestore.`);
        } catch (e) {
            console.error(`Lỗi khi xóa dữ liệu thành viên #${numId} trên Firestore:`, e);
        } finally {
            this.isMutatingCloud = false;
        }
    },

    // Giữ hàm deleteMemberFromCloud để tương thích ngược
    async deleteMemberFromCloud(memberId, userDocIds = [], regDocIds = [], historyDocIds = []) {
        return this.deleteMemberAndSyncToCloud(memberId, [], userDocIds, regDocIds, historyDocIds);
    },

    // Lưu giờ khóa bữa ăn tùy chỉnh xuống cục bộ và đồng bộ lên Cloud Firestore
    async saveMealDeadlinesToCloud(deadlinesMap, timeoutMs = 5000) {
        this.set(CONFIG.STORAGE_KEYS.MEAL_DEADLINES, deadlinesMap);
        if (typeof applyMealDeadlines === "function") {
            applyMealDeadlines(deadlinesMap);
        }

        if (!this.firestore || !this.isCloudReady) {
            return { ok: false, reason: "cloud_not_ready" };
        }

        const payload = {
            deadlines: deadlinesMap,
            updatedAt: Date.now()
        };
        if (typeof getMealTimesMap === "function") {
            payload.mealTimes = getMealTimesMap();
        }

        try {
            await Promise.race([
                this.firestore.collection("app_cache").doc("meal_deadlines").set(payload, { merge: true }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("DEADLINE_SYNC_TIMEOUT")), timeoutMs))
            ]);
            return { ok: true };
        } catch (e) {
            console.warn("Không thể đồng bộ giờ khóa bữa ăn lên Firestore:", e);
            return { ok: false, reason: e.message || "sync_error", error: e };
        }
    },

    // Lưu giờ ăn tùy chỉnh xuống cục bộ và đồng bộ lên Cloud Firestore
    async saveMealTimesToCloud(mealTimesMap, timeoutMs = 5000) {
        this.set(CONFIG.STORAGE_KEYS.MEAL_TIMES, mealTimesMap);
        if (typeof applyMealTimes === "function") {
            applyMealTimes(mealTimesMap);
        }

        if (!this.firestore || !this.isCloudReady) {
            return { ok: false, reason: "cloud_not_ready" };
        }

        const payload = {
            mealTimes: mealTimesMap,
            updatedAt: Date.now()
        };
        if (typeof getMealDeadlinesMap === "function") {
            payload.deadlines = getMealDeadlinesMap();
        }

        try {
            await Promise.race([
                this.firestore.collection("app_cache").doc("meal_deadlines").set(payload, { merge: true }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("MEAL_TIME_SYNC_TIMEOUT")), timeoutMs))
            ]);
            return { ok: true };
        } catch (e) {
            console.warn("Không thể đồng bộ giờ ăn lên Firestore:", e);
            return { ok: false, reason: e.message || "sync_error", error: e };
        }
    },

    async savePushWorkerUrlToCloud(workerUrl, timeoutMs = 5000) {
        const cleanUrl = String(workerUrl || "").trim().replace(/\/+$/, "");
        this.set(CONFIG.STORAGE_KEYS.PUSH_WORKER_URL, cleanUrl);
        if (!this.firestore || !this.isCloudReady) {
            return { ok: false, reason: "cloud_not_ready" };
        }
        try {
            await Promise.race([
                this.firestore.collection("app_cache").doc("meal_deadlines").set({
                    pushWorkerUrl: cleanUrl,
                    updatedAt: Date.now()
                }, { merge: true }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("PUSH_CONFIG_SYNC_TIMEOUT")), timeoutMs))
            ]);
            return { ok: true, workerUrl: cleanUrl };
        } catch (e) {
            console.warn("Không thể đồng bộ link Push Worker lên Firestore:", e);
            return { ok: false, reason: e.message || "sync_error", error: e };
        }
    },

    async getFirebaseIdToken() {
        if (!this.auth || !this.auth.currentUser || typeof this.auth.currentUser.getIdToken !== "function") {
            return null;
        }
        try {
            return await this.auth.currentUser.getIdToken();
        } catch (e) {
            return null;
        }
    },

    // Cập nhật badge trạng thái kết nối trên Navbar (chỉ hiển thị trạng thái, không mở hộp thoại đẩy dữ liệu)
    updateCloudStatusBadge(isOnline, customMessage = null) {
        const badge = document.getElementById("cloudStatusBadge");
        if (!badge) return;

        badge.style.cursor = "default";
        badge.onclick = null;

        if (isOnline) {
            badge.className = "badge bg-light text-success border border-success me-2 d-flex align-items-center";
            badge.innerHTML = `<span class="spinner-grow spinner-grow-sm me-1 text-success" style="width: 0.5rem; height: 0.5rem;"></span> Cloud Firestore Online`;
            badge.title = "Đang kết nối cơ sở dữ liệu đám mây Google Firebase. Dữ liệu được đồng bộ Realtime!";
        } else if (customMessage) {
            badge.className = "badge bg-danger text-white me-2 d-flex align-items-center";
            badge.innerHTML = customMessage;
            badge.title = "Kết nối Cloud Firestore đang tạm gián đoạn do hết hạn mức miễn phí trong ngày hoặc thiếu quyền ghi.";
        } else {
            badge.className = "badge bg-warning text-dark me-2 d-flex align-items-center";
            badge.innerHTML = `💾 LocalStorage (Chưa nối Cloud)`;
            badge.title = "Dữ liệu đang lưu tạm trên thiết bị này.";
        }
    },

    // ==========================================
    // 4. KHỞI TẠO VÀ SEED DỮ LIỆU BAN ĐẦU
    // ==========================================
    initDatabase(force = false) {
        // Nạp ngay giờ khóa & giờ ăn tùy chỉnh từ bộ nhớ cục bộ (nếu Admin đã sửa trước đó)
        const savedDeadlines = this.get(CONFIG.STORAGE_KEYS.MEAL_DEADLINES, null);
        if (savedDeadlines && typeof applyMealDeadlines === "function") {
            applyMealDeadlines(savedDeadlines);
        }
        const savedMealTimes = this.get(CONFIG.STORAGE_KEYS.MEAL_TIMES, null);
        if (savedMealTimes && typeof applyMealTimes === "function") {
            applyMealTimes(savedMealTimes);
        }

        // Khi đã cấu hình Firebase Cloud, không seed tài khoản/thành viên mẫu vào localStorage
        // và loại bỏ mật khẩu mẫu cũ nếu còn sót trong cache cục bộ
        if (typeof isFirebaseConfigured === "function" && isFirebaseConfigured() && !force) {
            const cachedUsers = this.getUsers();
            if (Array.isArray(cachedUsers) && cachedUsers.length > 0) {
                const legacySeedSecret = ["Admin", "12345"].join("@");
                const cleanedUsers = cachedUsers.filter(u =>
                    !(normalizeMemberRole(u.role) === CONFIG.ROLES.ADMIN && u.password === legacySeedSecret)
                );
                if (cleanedUsers.length !== cachedUsers.length) {
                    this.set(CONFIG.STORAGE_KEYS.USERS, cleanedUsers);
                }
            }
            this.initFirebase();
            return;
        }

        const existingUsers = this.getUsers();
        if (existingUsers.length > 0 && !force) {
            // Đã có dữ liệu trong LocalStorage (chế độ Local-only không có Firebase)
            this.initFirebase();
            return;
        }

        console.log("Khởi tạo dữ liệu mẫu ban đầu cho Hệ Thống Đăng Ký Cơm...");

        // 1. Danh sách Thành viên mẫu (Khởi tạo sẵn 10 thành viên)
        const initialMembers = [
            { id: 1, code: 1, fullName: "Nguyễn Văn An", role: CONFIG.ROLES.MEMBER, department: "Phòng Kỹ thuật", isActive: true },
            { id: 2, code: 2, fullName: "Trần Thị Bình", role: CONFIG.ROLES.MEMBER, department: "Phòng Kế toán", isActive: true },
            { id: 3, code: 3, fullName: "Lê Hoàng Cường", role: CONFIG.ROLES.MEMBER, department: "Phòng Kinh doanh", isActive: true },
            { id: 4, code: 4, fullName: "Phạm Minh Đức", role: CONFIG.ROLES.MEMBER, department: "Phòng Nhân sự", isActive: true },
            { id: 5, code: 5, fullName: "Võ Thị Em", role: CONFIG.ROLES.MEMBER, department: "Phòng Kỹ thuật", isActive: true },
            { id: 6, code: 6, fullName: "Đặng Quốc Hưng", role: CONFIG.ROLES.MEMBER, department: "Phòng Marketing", isActive: true },
            { id: 7, code: 7, fullName: "Bùi Thị Mai", role: CONFIG.ROLES.MEMBER, department: "Phòng Kế toán", isActive: true },
            { id: 8, code: 8, fullName: "Hoàng Văn Nam", role: CONFIG.ROLES.MEMBER, department: "Phòng Kỹ thuật", isActive: true },
            { id: 9, code: 9, fullName: "Đỗ Thu Trang", role: CONFIG.ROLES.MEMBER, department: "Phòng Kinh doanh", isActive: true },
            { id: 10, code: 10, fullName: "Ngô Quang Tuấn", role: CONFIG.ROLES.MEMBER, department: "Ban Giám đốc", isActive: true }
        ];
        this.set(CONFIG.STORAGE_KEYS.MEMBERS, initialMembers);

        // 2. Danh sách Tài khoản người dùng mẫu (không lưu sẵn tài khoản quản trị trong mã nguồn công khai)
        const initialUsers = [
            // Tài khoản Thành viên mẫu
            {
                id: "user_an",
                userName: "nguyenvana",
                password: "Member@12345",
                role: CONFIG.ROLES.MEMBER,
                memberId: 1,
                fullName: "Nguyễn Văn An"
            },
            {
                id: "user_binh",
                userName: "tranthib",
                password: "Member@12345",
                role: CONFIG.ROLES.MEMBER,
                memberId: 2,
                fullName: "Trần Thị Bình"
            },
            {
                id: "user_cuong",
                userName: "lehoangcuong",
                password: "Member@12345",
                role: CONFIG.ROLES.MEMBER,
                memberId: 3,
                fullName: "Lê Hoàng Cường"
            }
        ];
        this.set(CONFIG.STORAGE_KEYS.USERS, initialUsers);

        // 3. Đăng ký mẫu cho ngày hôm nay
        const todayStr = TimeSimulator.getTodayString();
        const initialRegistrations = [
            {
                id: 1,
                memberId: 1,
                mealDate: todayStr,
                mealType: CONFIG.MEAL_TYPES.BREAKFAST.id,
                status: CONFIG.MEAL_STATUS.ON_TIME.id,
                registeredAt: new Date().toISOString(),
                lateReason: null
            },
            {
                id: 2,
                memberId: 1,
                mealDate: todayStr,
                mealType: CONFIG.MEAL_TYPES.LUNCH.id,
                status: CONFIG.MEAL_STATUS.ON_TIME.id,
                registeredAt: new Date().toISOString(),
                lateReason: null
            },
            {
                id: 3,
                memberId: 1,
                mealDate: todayStr,
                mealType: CONFIG.MEAL_TYPES.DINNER.id,
                status: CONFIG.MEAL_STATUS.AFTER_MEAL.id,
                registeredAt: new Date().toISOString(),
                lateReason: null
            },
            {
                id: 4,
                memberId: 2,
                mealDate: todayStr,
                mealType: CONFIG.MEAL_TYPES.BREAKFAST.id,
                status: CONFIG.MEAL_STATUS.NO_MEAL.id,
                registeredAt: new Date().toISOString(),
                lateReason: null
            },
            {
                id: 5,
                memberId: 2,
                mealDate: todayStr,
                mealType: CONFIG.MEAL_TYPES.LUNCH.id,
                status: CONFIG.MEAL_STATUS.ON_TIME.id,
                registeredAt: new Date().toISOString(),
                lateReason: null
            },
            {
                id: 6,
                memberId: 3,
                mealDate: todayStr,
                mealType: CONFIG.MEAL_TYPES.LUNCH.id,
                status: CONFIG.MEAL_STATUS.ON_TIME.id,
                registeredAt: new Date().toISOString(),
                lateReason: null
            }
        ];
        this.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, initialRegistrations);

        // 4. Lịch sử mẫu
        const initialHistories = [
            {
                id: 1,
                memberId: 2,
                mealDate: todayStr,
                mealType: CONFIG.MEAL_TYPES.BREAKFAST.id,
                oldStatus: null,
                newStatus: CONFIG.MEAL_STATUS.NO_MEAL.id,
                actorName: "Quản Trị Viên",
                actorUserId: "admin_system",
                actionAt: new Date().toISOString(),
                reason: "Thành viên báo bận đột xuất"
            }
        ];
        this.set(CONFIG.STORAGE_KEYS.HISTORIES, initialHistories);

        // Khởi tạo Firebase sau khi đã có dữ liệu khởi điểm
        this.initFirebase();
    }
};

// Tự động khởi tạo ngay khi tải thư viện
DB.initDatabase();
