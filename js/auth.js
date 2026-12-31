/**
 * auth.js - Dịch vụ xác thực và phân quyền (Authentication & Authorization)
 */

const AuthService = {
    isAdminUserRecord(user) {
        if (!user || typeof user !== "object") return false;
        return normalizeMemberRole(user.role) === CONFIG.ROLES.ADMIN ||
            String(user.id || "") === "user_admin" ||
            String(user.userName || "").trim().toLowerCase() === "admin";
    },

    // Đăng nhập
    login(userName, password, options = {}) {
        const verifiedByFirebaseAuth = Boolean(options && options.verifiedByFirebaseAuth);
        const verifiedProfile = options && options.verifiedProfile ? options.verifiedProfile : null;
        if (!userName || (!password && !verifiedByFirebaseAuth)) {
            return {
                success: false,
                message: "Vui lòng nhập đầy đủ tên tài khoản và mật khẩu!"
            };
        }

        const cleanUserName = userName.trim().toLowerCase();
        const users = DB.getUsers();

        const user = (verifiedByFirebaseAuth && verifiedProfile)
            ? verifiedProfile
            : users.find(u =>
                String(u.userName || "").toLowerCase() === cleanUserName &&
                (verifiedByFirebaseAuth || u.password === password)
            );

        if (!user) {
            return {
                success: false,
                message: "Tên tài khoản hoặc mật khẩu không chính xác!"
            };
        }

        // Nếu là thành viên, kiểm tra còn tồn tại và đồng bộ vai trò (tài khoản bị khóa vẫn đăng nhập bình thường)
        let resolvedRole = normalizeMemberRole(user.role);
        if (user.memberId) {
            const member = DB.getMembers().find(m => Number(m.id) === Number(user.memberId));
            if (!member) {
                return {
                    success: false,
                    message: "Tài khoản không còn tồn tại trong danh sách thành viên!"
                };
            }
            if (member.role) {
                resolvedRole = normalizeMemberRole(member.role);
            }
        }

        // Lưu phiên đăng nhập (giữ trên thiết bị hiện tại; các phiên cũ trước đợt thu hồi vẫn bị chặn bởi auth_time / adminForceLogoutAt)
        const authTimeMs = Number(options && options.authTimeMs) || Date.now();
        const sessionUser = {
            id: user.id,
            userName: user.userName,
            role: resolvedRole,
            memberId: user.memberId,
            fullName: user.fullName,
            authUid: user.authUid || null,
            authTimeMs
        };

        DB.set(CONFIG.STORAGE_KEYS.CURRENT_USER, sessionUser);
        this.triggerAuthChange(sessionUser);

        return {
            success: true,
            user: sessionUser
        };
    },

    // Đăng nhập bảo mật qua Firebase Authentication (không cần mở quyền đọc công khai bảng users)
    async loginAsync(userName, password) {
        if (!userName || !password) {
            return {
                success: false,
                message: "Vui lòng nhập đầy đủ tên tài khoản và mật khẩu!"
            };
        }

        if (typeof DB !== "undefined" && DB.isCloudReady && DB.auth) {
            const authEmail = DB.toInternalAuthEmail(userName);
            DB._isSigningIn = true;
            try {
                // Giữ phiên đăng nhập lâu dài trên chính thiết bị đã đăng nhập thành công
                if (typeof DB.auth.setPersistence === "function" && typeof firebase !== "undefined" && firebase.auth && firebase.auth.Auth && firebase.auth.Auth.Persistence) {
                    try {
                        await DB.auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
                    } catch (persErr) {
                        console.warn("Không thể bật chế độ lưu phiên Firebase Auth:", persErr);
                    }
                }

                let cred = null;
                try {
                    cred = await DB.auth.signInWithEmailAndPassword(authEmail, password);
                } catch (authErr) {
                    const code = authErr && authErr.code ? authErr.code : "";
                    if (code === "auth/too-many-requests") {
                        return {
                            success: false,
                            message: "Đăng nhập sai quá nhiều lần. Vui lòng đợi ít phút rồi thử lại!"
                        };
                    }
                    return {
                        success: false,
                        message: "Tên tài khoản hoặc mật khẩu không chính xác!"
                    };
                }

                let authTimeMs = Date.now();
                if (cred && cred.user && typeof cred.user.getIdTokenResult === "function") {
                    try {
                        const tokenRes = await cred.user.getIdTokenResult();
                        const parsedAuth = tokenRes && tokenRes.authTime ? Date.parse(tokenRes.authTime) : NaN;
                        if (Number.isFinite(parsedAuth) && parsedAuth > 0) {
                            authTimeMs = parsedAuth;
                        }
                    } catch (e) {}
                }

                await DB.ensureMembersLoaded();
                const profile = cred && cred.user
                    ? await DB.fetchSignedInUserProfile(cred.user.uid, userName)
                    : null;

                if (!profile) {
                    try { await DB.auth.signOut(); } catch (e) {}
                    return {
                        success: false,
                        message: "Không tìm thấy hồ sơ tài khoản hợp lệ trên hệ thống!"
                    };
                }

                const res = this.login(profile.userName || userName, password, {
                    verifiedByFirebaseAuth: true,
                    verifiedProfile: profile,
                    authTimeMs
                });
                if (!res.success) {
                    try { await DB.auth.signOut(); } catch (e) {}
                    return res;
                }

                if (this.isAdmin()) {
                    DB.ensureUsersSyncStarted();
                } else if (this.isMember() && res.user && res.user.memberId) {
                    DB.ensureOwnMemberSyncStarted(res.user.memberId);
                }
                if (typeof DB.ensureChatPushSyncStarted === "function") {
                    DB.ensureChatPushSyncStarted();
                }

                return res;
            } finally {
                DB._isSigningIn = false;
            }
        }

        // Chế độ offline / local-only (khi chưa bật Firebase Auth SDK)
        if (typeof DB !== "undefined" && DB.isCloudReady) {
            await DB.ensureMembersLoaded();

            if (!DB.syncedCollections.has("users") && userName) {
                const cloudUser = await DB.fetchUserFromCloud(userName);
                if (!cloudUser) {
                    await DB.syncAuthDataFromCloud();
                }
            }
        }

        let res = this.login(userName, password);
        if (!res.success && typeof DB !== "undefined" && DB.isCloudReady) {
            const fetched = await DB.syncAuthDataFromCloud();
            if (fetched) {
                res = this.login(userName, password);
            }
        }

        if (res.success && typeof DB !== "undefined" && DB.isCloudReady && this.isAdmin()) {
            DB.ensureUsersSyncStarted();
        }

        return res;
    },

    // Đăng xuất
    logout() {
        if (typeof NotificationService !== "undefined" && typeof NotificationService.unsubscribeBackgroundPushAsync === "function") {
            NotificationService.unsubscribeBackgroundPushAsync().catch(() => {});
        }
        DB.remove(CONFIG.STORAGE_KEYS.CURRENT_USER);
        if (typeof DB !== "undefined") {
            if (typeof DB.stopUsersSync === "function") {
                DB.stopUsersSync();
            }
            if (typeof DB.stopOwnMemberSync === "function") {
                DB.stopOwnMemberSync();
            }
            if (typeof DB.stopChatRoomSync === "function") {
                DB.stopChatRoomSync();
            }
            if (typeof DB.stopChatPushSync === "function") {
                DB.stopChatPushSync();
            }
            if (DB.isCloudReady && DB.auth) {
                DB.remove(CONFIG.STORAGE_KEYS.USERS);
            }
            if (DB.auth && typeof DB.auth.signOut === "function") {
                DB.auth.signOut().catch(() => {});
            }
        }
        this.triggerAuthChange(null);
    },

    // Lấy thông tin người dùng hiện tại
    getCurrentUser() {
        const stored = DB.get(CONFIG.STORAGE_KEYS.CURRENT_USER, null);
        if (stored && this.isAdminUserRecord(stored) && typeof DB !== "undefined" && DB._adminForceLogoutAt) {
            const authMs = Number(stored.authTimeMs) || 0;
            if (authMs < Number(DB._adminForceLogoutAt)) {
                DB.remove(CONFIG.STORAGE_KEYS.CURRENT_USER);
                return null;
            }
        }
        return stored;
    },

    // Lấy thông tin thành viên liên kết với người dùng hiện tại (bao gồm cả trường hợp tài khoản đang bị khóa)
    getCurrentMember() {
        const user = this.getCurrentUser();
        if (!user) return null;
        const users = DB.getUsers();
        const latestUser = users.find(u =>
            (user.id && u.id === user.id) ||
            (user.userName && u.userName.toLowerCase() === String(user.userName).toLowerCase())
        );
        const resolvedMemberId = latestUser ? latestUser.memberId : user.memberId;
        if (!resolvedMemberId) return null;
        return DB.getMembers().find(m => Number(m.id) === Number(resolvedMemberId)) || null;
    },

    // Kiểm tra đã đăng nhập chưa
    isAuthenticated() {
        return this.getCurrentUser() !== null;
    },

    // Kiểm tra có phải Admin không
    isAdmin() {
        const user = this.getCurrentUser();
        return user !== null && normalizeMemberRole(user.role) === CONFIG.ROLES.ADMIN;
    },

    // Kiểm tra có phải thành viên (Cha hoặc Dự tu) không
    isMember() {
        const user = this.getCurrentUser();
        if (!user) return false;
        const role = normalizeMemberRole(user.role);
        return role === CONFIG.ROLES.MEMBER || role === CONFIG.ROLES.PRIEST;
    },

    // Kiểm tra có phải thành viên vai trò Dự tu không (Cha/Thầy và Admin trả về false)
    isDuTuMember() {
        const user = this.getCurrentUser();
        if (!user || this.isAdmin()) return false;
        const member = this.getCurrentMember();
        const role = normalizeMemberRole((member && member.role) || user.role);
        return role === CONFIG.ROLES.MEMBER;
    },

    // Kiểm tra độ mạnh mật khẩu (Tương đương cấu hình Identity trong C#)
    validatePassword(password) {
        if (!password || password.length < 8) {
            return { valid: false, message: "Mật khẩu phải có tối thiểu 8 ký tự!" };
        }
        if (!/\d/.test(password)) {
            return { valid: false, message: "Mật khẩu phải chứa ít nhất một chữ số!" };
        }
        if (!/[a-z]/.test(password)) {
            return { valid: false, message: "Mật khẩu phải chứa ít nhất một chữ thường!" };
        }
        return { valid: true };
    },

    // Bắn sự kiện thay đổi trạng thái xác thực
    triggerAuthChange(user) {
        const event = new CustomEvent("meal_auth_changed", { detail: { user } });
        window.dispatchEvent(event);
    }
};
