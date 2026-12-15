/**
 * chatService.js - Dịch vụ trò chuyện nội bộ theo 3 nhóm (Chung, Dự tu, Cha/Thầy; mỗi nhóm đều có Admin)
 */

const ChatService = {
    ROOMS: {
        general: {
            id: "general",
            name: "Nhóm Chung",
            shortName: "Chung",
            subtitle: "Tất cả mọi người (Admin, Cha/Thầy, Dự tu)",
            icon: "🌐",
            badgeClass: "bg-success text-white",
            roleSummary: "🛡️ Admin + ⛪ Cha/Thầy + 👤 Dự tu"
        },
        dutu: {
            id: "dutu",
            name: "Nhóm Dự Tu",
            shortName: "Dự tu",
            subtitle: "Chỉ gồm các Dự tu & Admin",
            icon: "👤",
            badgeClass: "bg-info text-dark",
            roleSummary: "🛡️ Admin + 👤 Dự tu"
        },
        priests: {
            id: "priests",
            name: "Nhóm Cha/Thầy",
            shortName: "Cha/Thầy",
            subtitle: "Chỉ gồm các Cha/Thầy & Admin",
            icon: "⛪",
            badgeClass: "bg-primary text-white",
            roleSummary: "🛡️ Admin + ⛪ Cha/Thầy"
        }
    },

    getAccessibleRooms(user = null) {
        const activeUser = user || (typeof AuthService !== "undefined" ? AuthService.getCurrentUser() : null);
        if (!activeUser) return [];

        const normalizedRole = normalizeMemberRole(activeUser.role);
        if (normalizedRole === CONFIG.ROLES.ADMIN) {
            return [this.ROOMS.general, this.ROOMS.dutu, this.ROOMS.priests];
        }
        if (normalizedRole === CONFIG.ROLES.PRIEST) {
            return [this.ROOMS.general, this.ROOMS.priests];
        }
        return [this.ROOMS.general, this.ROOMS.dutu];
    },

    canAccessRoom(roomId, user = null) {
        return this.getAccessibleRooms(user).some(r => r.id === roomId);
    },

    getDefaultRoomId(user = null) {
        const rooms = this.getAccessibleRooms(user);
        return rooms.length > 0 ? rooms[0].id : "general";
    },

    getRoomInfo(roomId) {
        return this.ROOMS[roomId] || this.ROOMS.general;
    },

    getSenderKey(user = null) {
        const activeUser = user || (typeof AuthService !== "undefined" ? AuthService.getCurrentUser() : null);
        if (!activeUser) return null;
        if (normalizeMemberRole(activeUser.role) === CONFIG.ROLES.ADMIN) {
            return "admin";
        }
        return activeUser.memberId != null ? `member_${Number(activeUser.memberId)}` : null;
    },

    // Lấy danh sách thành viên thuộc từng nhóm (nhóm nào cũng luôn có Admin đứng đầu)
    getRoomParticipants(roomId) {
        const adminParticipant = {
            id: 0,
            senderKey: "admin",
            fullName: "Quản Trị Viên Hệ Thống",
            nickname: "",
            role: CONFIG.ROLES.ADMIN,
            roleInfo: getRoleInfo(CONFIG.ROLES.ADMIN),
            isActive: true
        };

        const rawMembers = (typeof MemberService !== "undefined" && typeof MemberService.getAllMembers === "function")
            ? MemberService.getAllMembers()
            : DB.getMembers();

        const filtered = rawMembers.filter(m => {
            const role = normalizeMemberRole(m.role);
            if (roomId === "priests") return role === CONFIG.ROLES.PRIEST;
            if (roomId === "dutu") return role === CONFIG.ROLES.MEMBER;
            return true;
        }).map(m => ({
            id: Number(m.id),
            senderKey: `member_${Number(m.id)}`,
            fullName: m.fullName,
            nickname: m.nickname || "",
            role: normalizeMemberRole(m.role),
            roleInfo: getRoleInfo(m.role),
            isActive: m.isActive !== false
        }));

        return [adminParticipant, ...filtered];
    },

    getMessages(roomId) {
        if (!roomId || !this.canAccessRoom(roomId)) return [];
        const allMap = DB.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
        const list = Array.isArray(allMap[roomId]) ? allMap[roomId] : [];
        return [...list].sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
    },

    saveRoomMessagesLocal(roomId, messages) {
        const allMap = DB.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
        allMap[roomId] = [...messages]
            .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
            .slice(-150);
        DB.set(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, allMap);
    },

    mergeIncomingMessageLocal(roomId, msgObj) {
        if (!roomId || !msgObj || !msgObj.id) return;
        const allMap = DB.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
        const existing = Array.isArray(allMap[roomId]) ? allMap[roomId] : [];
        if (existing.some(m => m.id === msgObj.id)) return;
        existing.push(msgObj);
        this.saveRoomMessagesLocal(roomId, existing);
    },

    async sendMessageAsync(roomId, rawText) {
        const currentUser = typeof AuthService !== "undefined" ? AuthService.getCurrentUser() : null;
        if (!currentUser) {
            return { success: false, message: "Vui lòng đăng nhập để nhắn tin!" };
        }
        if (!this.canAccessRoom(roomId, currentUser)) {
            return { success: false, message: "Bạn không thuộc nhóm trò chuyện này!" };
        }

        const cleanText = String(rawText || "").trim();
        if (!cleanText) {
            return { success: false, message: "Vui lòng nhập nội dung tin nhắn!" };
        }
        if (cleanText.length > 1000) {
            return { success: false, message: "Tin nhắn tối đa 1000 ký tự!" };
        }

        const isAdmin = normalizeMemberRole(currentUser.role) === CONFIG.ROLES.ADMIN;
        const currentMember = (!isAdmin && typeof AuthService.getCurrentMember === "function")
            ? AuthService.getCurrentMember()
            : null;

        const senderKey = this.getSenderKey(currentUser);
        if (!senderKey) {
            return { success: false, message: "Không xác định được tài khoản người gửi!" };
        }

        const msgObj = {
            id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            roomId,
            senderKey,
            senderId: currentMember ? Number(currentMember.id) : 0,
            senderName: isAdmin
                ? (currentUser.fullName || "Quản Trị Viên Hệ Thống")
                : (currentMember ? currentMember.fullName : (currentUser.fullName || currentUser.userName)),
            senderNickname: currentMember && currentMember.nickname ? currentMember.nickname : "",
            senderRole: normalizeMemberRole(currentUser.role),
            text: cleanText,
            createdAt: Date.now()
        };

        if (typeof DB !== "undefined" && typeof DB.isPublicCloudMode === "function" && DB.isPublicCloudMode() && !DB.isCloudReady) {
            return {
                success: false,
                message: "Chưa kết nối được máy chủ Cloud Firestore. Vui lòng kiểm tra mạng rồi tải lại trang!"
            };
        }

        if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.sendChatMessageToCloud === "function") {
            const cloudRes = await DB.sendChatMessageToCloud(roomId, msgObj);
            if (!cloudRes.ok) {
                return {
                    success: false,
                    message: cloudRes.message || "Không thể gửi tin nhắn lên máy chủ lúc này!"
                };
            }
        }

        const existing = this.getMessages(roomId);
        if (!existing.some(m => m.id === msgObj.id)) {
            existing.push(msgObj);
            this.saveRoomMessagesLocal(roomId, existing);
        }

        if (typeof NotificationService !== "undefined" && typeof NotificationService.sendBackgroundChatPushAsync === "function") {
            NotificationService.sendBackgroundChatPushAsync(roomId, msgObj).catch(() => {});
        }

        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "chat_messages", roomId, newMessage: msgObj } }));
        }

        return { success: true, messageObj: msgObj };
    },

    async deleteMessageAsync(roomId, messageId) {
        const currentUser = typeof AuthService !== "undefined" ? AuthService.getCurrentUser() : null;
        if (!currentUser || !this.canAccessRoom(roomId, currentUser)) {
            return { success: false, message: "Không có quyền xóa tin nhắn trong nhóm này!" };
        }

        const existing = this.getMessages(roomId);
        const target = existing.find(m => m.id === messageId);
        if (!target) {
            return { success: false, message: "Không tìm thấy tin nhắn cần xóa!" };
        }

        const isAdmin = normalizeMemberRole(currentUser.role) === CONFIG.ROLES.ADMIN;
        const myKey = this.getSenderKey(currentUser);
        if (!isAdmin && target.senderKey !== myKey) {
            return { success: false, message: "Bạn chỉ có thể xóa tin nhắn của chính mình!" };
        }

        if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.deleteChatMessageFromCloud === "function") {
            const cloudRes = await DB.deleteChatMessageFromCloud(roomId, messageId);
            if (!cloudRes.ok) {
                return {
                    success: false,
                    message: cloudRes.message || "Không thể xóa tin nhắn trên máy chủ!"
                };
            }
        }

        const filtered = existing.filter(m => m.id !== messageId);
        this.saveRoomMessagesLocal(roomId, filtered);

        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("cloud-data-updated", { detail: { collection: "chat_messages", roomId } }));
        }

        return { success: true, message: "Đã xóa tin nhắn!" };
    }
};
