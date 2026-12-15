/**
 * chatService.js - Dịch vụ trò chuyện nội bộ theo 3 nhóm (Chung, Dự tu, Cha/Thầy; mỗi nhóm đều có Admin)
 */

const ChatService = {
    memoryMessagesByRoom: {},
    MAX_IMAGE_DATA_LENGTH: 350000,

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

    validateImageDataUrl(dataUrl) {
        if (!dataUrl || typeof dataUrl !== "string") return false;
        if (dataUrl.length > this.MAX_IMAGE_DATA_LENGTH) return false;
        return /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl);
    },

    async compressImageFile(file) {
        if (!file || !file.type || !file.type.startsWith("image/")) {
            return { success: false, message: "Vui lòng chọn file hình ảnh hợp lệ (JPG, PNG, WEBP...)!" };
        }
        if (file.size > 15 * 1024 * 1024) {
            return { success: false, message: "Ảnh gốc quá lớn (tối đa 15 MB)!" };
        }

        const rawDataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(new Error("Không thể đọc file ảnh!"));
            reader.readAsDataURL(file);
        }).catch(() => "");

        if (!rawDataUrl) {
            return { success: false, message: "Không thể đọc nội dung file ảnh!" };
        }

        if (typeof Image === "undefined" || typeof document === "undefined" || typeof document.createElement !== "function") {
            return this.validateImageDataUrl(rawDataUrl)
                ? { success: true, dataUrl: rawDataUrl }
                : { success: false, message: "Ảnh vượt quá dung lượng cho phép!" };
        }

        const img = await new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => reject(new Error("Ảnh bị lỗi hoặc không được trình duyệt hỗ trợ!"));
            image.src = rawDataUrl;
        }).catch(() => null);

        if (!img) {
            return { success: false, message: "Không thể tải hình ảnh này!" };
        }

        const attemptCompress = (maxDim, quality) => {
            let w = img.naturalWidth || img.width || 800;
            let h = img.naturalHeight || img.height || 600;
            if (w > maxDim || h > maxDim) {
                if (w >= h) {
                    h = Math.max(1, Math.round((h * maxDim) / w));
                    w = maxDim;
                } else {
                    w = Math.max(1, Math.round((w * maxDim) / h));
                    h = maxDim;
                }
            }
            const canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext("2d");
            if (!ctx) return "";
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            return canvas.toDataURL("image/jpeg", quality);
        };

        const presets = [
            [960, 0.78],
            [820, 0.68],
            [720, 0.56],
            [600, 0.45]
        ];
        for (const [maxDim, quality] of presets) {
            const compressed = attemptCompress(maxDim, quality);
            if (compressed && compressed.length <= 210000 && this.validateImageDataUrl(compressed)) {
                return { success: true, dataUrl: compressed };
            }
        }

        const fallback = attemptCompress(520, 0.38);
        if (this.validateImageDataUrl(fallback)) {
            return { success: true, dataUrl: fallback };
        }
        return { success: false, message: "Ảnh quá nặng sau khi nén. Vui lòng chọn ảnh khác nhỏ hơn!" };
    },

    getMessages(roomId) {
        if (!roomId || !this.canAccessRoom(roomId)) return [];
        const memList = this.memoryMessagesByRoom[roomId];
        if (Array.isArray(memList)) {
            return [...memList].sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
        }
        const allMap = DB.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
        const list = Array.isArray(allMap[roomId]) ? allMap[roomId] : [];
        return [...list].sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
    },

    saveRoomMessagesLocal(roomId, messages) {
        const sorted = [...messages]
            .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
            .slice(-150);
        this.memoryMessagesByRoom[roomId] = sorted;

        const allMap = DB.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
        allMap[roomId] = sorted.slice(-40);
        if (!DB.set(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, allMap)) {
            // Tránh đầy bộ nhớ localStorage khi có nhiều ảnh: chỉ giữ ảnh của 5 tin gần nhất trong localStorage
            const compact = sorted.slice(-30).map((m, idx, arr) => {
                if (m.imageData && idx < arr.length - 5) {
                    const copy = { ...m };
                    delete copy.imageData;
                    if (!copy.text) copy.text = "📷 [Hình ảnh]";
                    return copy;
                }
                return m;
            });
            allMap[roomId] = compact;
            if (!DB.set(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, allMap)) {
                allMap[roomId] = compact.map(m => {
                    if (!m.imageData) return m;
                    const copy = { ...m };
                    delete copy.imageData;
                    if (!copy.text) copy.text = "📷 [Hình ảnh]";
                    return copy;
                });
                DB.set(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, allMap);
            }
        }
    },

    mergeIncomingMessageLocal(roomId, msgObj) {
        if (!roomId || !msgObj || !msgObj.id) return;
        const memList = Array.isArray(this.memoryMessagesByRoom[roomId])
            ? [...this.memoryMessagesByRoom[roomId]]
            : null;
        const allMap = DB.get(CONFIG.STORAGE_KEYS.CHAT_MESSAGES, {});
        const existing = memList || (Array.isArray(allMap[roomId]) ? allMap[roomId] : []);
        if (existing.some(m => m.id === msgObj.id)) return;
        existing.push(msgObj);
        this.saveRoomMessagesLocal(roomId, existing);
    },

    async sendMessageAsync(roomId, rawText, rawImageData = "") {
        const currentUser = typeof AuthService !== "undefined" ? AuthService.getCurrentUser() : null;
        if (!currentUser) {
            return { success: false, message: "Vui lòng đăng nhập để nhắn tin!" };
        }
        if (!this.canAccessRoom(roomId, currentUser)) {
            return { success: false, message: "Bạn không thuộc nhóm trò chuyện này!" };
        }

        const cleanText = String(rawText || "").trim();
        const hasImage = Boolean(rawImageData && String(rawImageData).trim());
        if (!cleanText && !hasImage) {
            return { success: false, message: "Vui lòng nhập tin nhắn hoặc chọn hình ảnh để gửi!" };
        }
        if (cleanText.length > 1000) {
            return { success: false, message: "Tin nhắn tối đa 1000 ký tự!" };
        }
        if (hasImage && !this.validateImageDataUrl(rawImageData)) {
            return { success: false, message: "Hình ảnh không hợp lệ hoặc vượt quá dung lượng cho phép!" };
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
        if (hasImage) {
            msgObj.imageData = rawImageData;
        }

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
