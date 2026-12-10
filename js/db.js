/**
 * db.js - Tầng lưu trữ dữ liệu đa tầng (Hybrid Data Layer)
 * 
 * Hỗ trợ đồng thời:
 * 1. Google Firebase Firestore (Chế độ Cloud Realtime Đa người dùng - Multi-user)
 * 2. LocalStorage Cache (Dự phòng Offline, khởi động tức thì không độ trễ)
 */

const DB = {
    firestore: null,
    isCloudReady: false,
    unsubscribers: [],
    syncedCollections: new Set(),
    loadedPastDates: new Set(),
    loadedHistoryDates: new Set(),
    loadedMemberHistoryIds: new Set(),
    isUsersSyncActive: false,
    isMembersFallbackActive: false,
    isMutatingCloud: false,
    isCleaningOldHistory: false,
    lastCloudError: null,
    PENDING_REGS_KEY: "meal_app_pending_registrations",
    LAST_AUTO_CLEANUP_KEY: "meal_app_last_auto_cleanup_date",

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
            localStorage.setItem(key, JSON.stringify(value));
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

            // Sử dụng localStorage làm cache tức thì thay cho Firestore IndexedDB persistence
            // để mỗi lần ghi/đọc trên nhiều thiết bị luôn đồng bộ trực tiếp với máy chủ trong ~150ms
            this.isCloudReady = true;
            console.log("🔥 Đã kết nối thành công Google Firebase Firestore!");
            this.updateCloudStatusBadge(true);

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

    handleCloudListenerError(source, err) {
        console.warn(`Lỗi lắng nghe Firestore [${source}]:`, err);
        const msg = String(err && err.message || "");
        if (err && (err.code === "resource-exhausted" || msg.includes("Quota"))) {
            this.lastCloudError = "resource-exhausted";
            this.updateCloudStatusBadge(false, "⚠️ Cloud hết hạn mức hôm nay (đợi sau 15h)");
        } else if (err && err.code === "permission-denied") {
            this.lastCloudError = "permission-denied";
            this.updateCloudStatusBadge(false, "🔒 Cloud bị từ chối quyền ghi");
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

    // Lắng nghe dữ liệu tối ưu: chỉ đọc 1 doc thành viên + đăng ký cơm từ hôm nay trở đi
    // (Không đọc bảng users hay lịch sử cũ ở trang QR công khai / thành viên thường)
    startRealtimeSync() {
        if (!this.firestore) return;

        // 1. Lắng nghe 1 document gộp thành viên (1 lượt đọc thay vì đọc từng người)
        const bundleUnsub = this.firestore.collection("app_cache").doc("members_bundle").onSnapshot(doc => {
            if (this.isMutatingCloud) return;
            if (this.lastCloudError) {
                this.lastCloudError = null;
                this.updateCloudStatusBadge(true);
            }

            if (doc.exists && doc.data() && Array.isArray(doc.data().items)) {
                this.syncedCollections.add("members");
                this.set(CONFIG.STORAGE_KEYS.MEMBERS, doc.data().items);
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

        // 2. Chỉ lắng nghe registrations từ hôm nay trở về sau
        const todayStr = this.getSyncMinDateString(0);
        const regsUnsub = this.firestore.collection("registrations")
            .where("mealDate", ">=", todayStr)
            .onSnapshot(snapshot => {
                if (this.isMutatingCloud) return;
                if (this.lastCloudError) {
                    this.lastCloudError = null;
                    this.updateCloudStatusBadge(true);
                }

                this.syncedCollections.add("registrations");

                const cloudTodayPlus = [];
                snapshot.forEach(doc => cloudTodayPlus.push(doc.data()));

                // Giữ lại các ngày quá khứ đã tải theo nhu cầu, thay thế phần từ hôm nay trở đi bằng dữ liệu mới nhất trên Cloud
                const existingPast = this.getRegistrations().filter(r => r.mealDate && r.mealDate < todayStr);
                const combined = this.mergePendingRegistrations([...existingPast, ...cloudTodayPlus]);
                this.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, combined);

                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "registrations" } }));
            }, err => this.handleCloudListenerError("registrations", err));
        this.unsubscribers.push(regsUnsub);

        // 3. Nếu đang đăng nhập với quyền Admin, mới bật đồng bộ bảng tài khoản users
        if (typeof AuthService !== "undefined" && AuthService.isAdmin()) {
            this.ensureUsersSyncStarted();
        }

        // 4. Lắng nghe cấu hình giờ ăn & giờ khóa bữa ăn (1 doc duy nhất) để đồng bộ ngay sang mọi thiết bị
        const deadlinesUnsub = this.firestore.collection("app_cache").doc("meal_deadlines").onSnapshot(doc => {
            if (doc.exists && doc.data()) {
                const data = doc.data();
                let updated = false;

                if (data.deadlines) {
                    this.set(CONFIG.STORAGE_KEYS.MEAL_DEADLINES, data.deadlines);
                    if (typeof applyMealDeadlines === "function") {
                        applyMealDeadlines(data.deadlines);
                    }
                    updated = true;
                }

                if (data.mealTimes) {
                    this.set(CONFIG.STORAGE_KEYS.MEAL_TIMES, data.mealTimes);
                    if (typeof applyMealTimes === "function") {
                        applyMealTimes(data.mealTimes);
                    }
                    updated = true;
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

    // Chỉ bật lắng nghe bảng tài khoản (users) cho Admin
    ensureUsersSyncStarted() {
        if (!this.firestore || !this.isCloudReady || this.isUsersSyncActive) return;
        this.isUsersSyncActive = true;

        const usersUnsub = this.firestore.collection("users").onSnapshot(snapshot => {
            if (this.isMutatingCloud) return;
            this.syncedCollections.add("users");

            if (snapshot.empty) {
                const localUsers = this.getUsers();
                if (localUsers.length > 0) {
                    this.pushCollectionToCloud("users", localUsers);
                }
                return;
            }

            const cloudUsers = [];
            snapshot.forEach(doc => cloudUsers.push(doc.data()));
            this.set(CONFIG.STORAGE_KEYS.USERS, cloudUsers);
            window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "users" } }));
        }, err => this.handleCloudListenerError("users", err));
        this.unsubscribers.push(usersUnsub);

        // Chạy dọn tự động lịch sử > 1 tháng (tối đa 1 lần/ngày khi Admin mở trang)
        this.runAutoCleanupIfDue();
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

    // Tải đăng ký cơm của 1 ngày trong quá khứ theo nhu cầu (chỉ tải 1 lần mỗi ngày)
    async ensureDateRegistrationsLoaded(dateStr) {
        if (!this.firestore || !this.isCloudReady || !dateStr) return;
        const todayStr = this.getSyncMinDateString(0);
        if (dateStr >= todayStr || this.loadedPastDates.has(dateStr)) return;
        this.loadedPastDates.add(dateStr);

        try {
            const snap = await this.firestore.collection("registrations").where("mealDate", "==", dateStr).get();
            const docs = [];
            snap.forEach(doc => docs.push(doc.data()));
            if (docs.length > 0) {
                this.mergeRegistrationsIntoLocal(docs);
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "registrations" } }));
            }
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
    async saveRegistrationItemsToCloud(items, timeoutMs = 5000) {
        if (!Array.isArray(items) || items.length === 0) {
            return { synced: true };
        }

        // Luôn đưa vào hàng đợi an toàn trước khi gửi
        this.queuePendingRegistrations(items);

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

        try {
            const CHUNK_SIZE = 450;
            for (let i = 0; i < pending.length; i += CHUNK_SIZE) {
                const chunk = pending.slice(i, i + CHUNK_SIZE);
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

            const pending = this.getPendingRegistrations();
            const keptPending = pending.filter(p => !p.mealDate || p.mealDate >= cutoffDate);
            if (keptPending.length !== pending.length) {
                this.set(this.PENDING_REGS_KEY, keptPending);
            }

            Array.from(this.loadedPastDates).forEach(d => {
                if (d < cutoffDate) this.loadedPastDates.delete(d);
            });
            Array.from(this.loadedHistoryDates).forEach(d => {
                if (d < cutoffDate) this.loadedHistoryDates.delete(d);
            });

            // 2. Nếu có kết nối Cloud Firestore -> truy vấn & xóa batch các bản ghi mealDate < cutoffDate
            let cloudDeletedRegs = 0;
            let cloudDeletedHists = 0;

            if (this.firestore && this.isCloudReady) {
                const [regSnap, histSnap] = await Promise.all([
                    this.firestore.collection("registrations").where("mealDate", "<", cutoffDate).get(),
                    this.firestore.collection("histories").where("mealDate", "<", cutoffDate).get()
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
            const totalDeleted = deletedRegistrations + deletedHistories;

            if ((totalDeleted > 0 || localRemovedRegs > 0 || localRemovedHists > 0) && typeof window !== "undefined" && window.dispatchEvent) {
                window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "registrations" } }));
            }

            return {
                success: true,
                cutoffDate,
                deletedRegistrations,
                deletedHistories,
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

            // 2. Thu thập tất cả document users liên quan
            userDocIds.forEach(uId => {
                addDeleteOp(this.firestore.collection("users").doc(String(uId)));
            });
            try {
                const usersSnap = await this.firestore.collection("users").where("memberId", "==", numId).get();
                usersSnap.forEach(doc => addDeleteOp(doc.ref));
            } catch (e) {
                console.warn("Không thể truy vấn users theo memberId:", e);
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

    // Nút kích hoạt đồng bộ toàn bộ dữ liệu mẫu lên Cloud
    async syncAllToCloud() {
        if (!this.isCloudReady) {
            alert("Vui lòng cấu hình file js/firebase-config.js trước khi đồng bộ lên Cloud!");
            return;
        }
        await this.pushCollectionToCloud("members", this.getMembers());
        await this.saveMembersBundleToCloud(this.getMembers());
        await this.pushCollectionToCloud("users", this.getUsers());
        await this.pushCollectionToCloud("registrations", this.getRegistrations());
        await this.pushCollectionToCloud("histories", this.getHistories());
        alert("✅ Đã đồng bộ toàn bộ dữ liệu thành công lên Firebase Firestore!");
    },

    // Cập nhật badge trạng thái kết nối trên Navbar
    updateCloudStatusBadge(isOnline, customMessage = null) {
        const badge = document.getElementById("cloudStatusBadge");
        if (!badge) return;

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
            badge.title = "Dữ liệu đang lưu trên máy này. Điền firebase-config.js để kết nối Cloud dùng cho 100 người.";
            badge.style.cursor = "pointer";
            badge.onclick = () => {
                if (typeof App !== "undefined" && typeof App.showCloudGuideModal === "function") {
                    App.showCloudGuideModal();
                }
            };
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
        // và loại bỏ mật khẩu mẫu cũ (Admin@12345) nếu còn sót trong cache cục bộ
        if (typeof isFirebaseConfigured === "function" && isFirebaseConfigured() && !force) {
            const cachedUsers = this.getUsers();
            if (Array.isArray(cachedUsers) && cachedUsers.length > 0) {
                const cleanedUsers = cachedUsers.filter(u =>
                    !(String(u.userName || "").toLowerCase() === "admin" && u.password === "Admin@12345")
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

        // 2. Danh sách Tài khoản người dùng mẫu
        const initialUsers = [
            // Quản trị viên
            {
                id: "user_admin",
                userName: "admin",
                password: "Admin@12345",
                role: CONFIG.ROLES.ADMIN,
                memberId: null,
                fullName: "Quản Trị Viên Hệ Thống"
            },
            // Tài khoản Thành viên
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
                actorUserId: "user_admin",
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
