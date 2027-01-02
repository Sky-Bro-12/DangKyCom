/**
 * app.js - Trình điều khiển ứng dụng chính (UI Controller & Router)
 */

const App = {
    currentView: "login",
    activeMealDate: null,
    activeAdminDate: null,
    activeAdminReminderDate: null,
    activeAdminReminderMealType: 1,
    activeMemberStatsDate: null,
    memberStatsFilterMeal: "all",
    memberStatsFilterRole: "all",
    memberStatsFilterStatus: "eating",
    memberStatsSearchQuery: "",
    countdownInterval: null,
    notifiedMeals: new Set(),
    notifiedEarlyMeals: new Set(),
    isEarlyMealBannerInitialized: false,
    isEarlyMealBannerMinimized: false,
    activePublicStatsDate: null,
    publicStatsFilterMeal: "all",
    publicStatsFilterRole: "all",
    publicStatsFilterStatus: "eating",
    publicStatsSearchQuery: "",
    publicStatsAutoRefreshTimer: null,
    publicStatsSyncWaitTimer: null,
    publicStatsStalePreviewAccepted: false,
    publicStatsAllMembers: [],
    qrTargetUrlType: "official",
    pendingDeleteMemberId: null,
    adminMemberSearchName: "",
    adminMemberSearchDept: "",
    revealedMemberCredentialKeys: new Set(),
    activeChatRoomId: "general",
    chatSyncErrorMessage: "",
    isChatParticipantsOpen: false,
    pendingChatImageData: "",
    chatPushAlerts: [],
    notifiedChatMessageIds: new Set(),
    isChatPushMinimized: false,

    init() {
        console.log("Khởi động ứng dụng Hệ Thống Đăng Ký Cơm...");

        // Nếu được mở từ thông báo đẩy nền (?chatRoom=...), chuẩn bị mở đúng nhóm chat
        try {
            const params = new URLSearchParams(window.location.search || "");
            const requestedRoom = params.get("chatRoom");
            if (requestedRoom && typeof ChatService !== "undefined" && ChatService.ROOMS[requestedRoom]) {
                this.activeChatRoomId = requestedRoom;
                if (typeof window.history !== "undefined" && typeof window.history.replaceState === "function") {
                    const cleanUrl = `${window.location.pathname}${window.location.hash || "#chat"}`;
                    window.history.replaceState(null, "", cleanUrl);
                }
            }
        } catch (e) {}

        // Đồng bộ giờ chuẩn máy chủ ngay khi khởi động để chống lệch/chỉnh giờ thiết bị
        if (typeof TimeSimulator !== "undefined" && typeof TimeSimulator.syncServerTime === "function") {
            TimeSimulator.syncServerTime();
        }

        // Đăng ký Service Worker nhận Web Push nền khi tắt trang web
        this.initServiceWorkerAndBackgroundPush();

        // Ghi nhận lượt truy cập & thông tin thiết bị lên Cloudflare Worker (không chặn tải trang)
        if (typeof AnalyticsService !== "undefined" && typeof AnalyticsService.trackVisit === "function") {
            setTimeout(() => AnalyticsService.trackVisit(), 800);
        }

        // Khởi tạo ngày mặc định
        this.activeMealDate = TimeSimulator.getTodayString();
        this.activeAdminDate = TimeSimulator.getTodayString();
        this.activeAdminReminderDate = TimeSimulator.getTodayString();
        this.activeMemberStatsDate = TimeSimulator.getTodayString();
        this.activePublicStatsDate = TimeSimulator.getTodayString();
        this.activeSkipReportDate = TimeSimulator.getTodayString();
        this.pendingSkipReportTarget = null;

        // Đăng ký sự kiện
        this.bindEvents();

        // Chuẩn hóa hiển thị dd/mm/yyyy cho tất cả ô chọn ngày trên web
        this.initDateInputsViFormat();

        // Kiểm tra phiên đăng nhập và định tuyến
        this.handleRouting();

        // Khởi chạy đồng hồ đếm ngược thời gian thực và nhắc nhở
        this.startCountdownTimer();

        // Hiển thị thông báo đẩy bên ngoài màn hình nếu có người đăng ký Ăn sớm
        this.renderEarlyMealPushNotifications();

        // Bật lắng nghe tin nhắn mới realtime cho thông báo đẩy bên ngoài màn hình
        if (typeof DB !== "undefined" && DB.isCloudReady && AuthService.getCurrentUser()) {
            if (typeof DB.ensureChatPushSyncStarted === "function") DB.ensureChatPushSyncStarted();
            if (typeof DB.ensureSkipReportsSyncStarted === "function") DB.ensureSkipReportsSyncStarted();
        }
        if (typeof DB !== "undefined" && DB.isCloudReady && AuthService.isAdmin() && typeof DB.syncCloudMeasureLockFromCloud === "function") {
            DB.syncCloudMeasureLockFromCloud().then(() => this.updateCloudMeasureButtonsState());
        }
        this.renderChatPushNotifications();
        this.updateCloudMeasureButtonsState();
    },

    bindEvents() {
        // Lắng nghe thay đổi xác thực
        window.addEventListener("meal_auth_changed", () => {
            if (!AuthService.getCurrentUser()) {
                this.chatPushAlerts = [];
                this.notifiedChatMessageIds.clear();
                this.isChatPushMinimized = false;
                if (typeof DB !== "undefined") DB._cloudMeasureLockSynced = false;
            } else {
                if (typeof DB !== "undefined" && DB.isCloudReady) {
                    if (typeof DB.ensureChatPushSyncStarted === "function") DB.ensureChatPushSyncStarted();
                    if (typeof DB.ensureSkipReportsSyncStarted === "function") DB.ensureSkipReportsSyncStarted();
                }
                if (typeof DB !== "undefined" && DB.isCloudReady && AuthService.isAdmin() && typeof DB.syncCloudMeasureLockFromCloud === "function") {
                    DB.syncCloudMeasureLockFromCloud().then(() => this.updateCloudMeasureButtonsState());
                }
                if (typeof NotificationService !== "undefined" && NotificationService.getPermission() === "granted") {
                    NotificationService.subscribeBackgroundPushAsync().catch(() => {});
                }
            }
            this.handleRouting();
            this.renderEarlyMealPushNotifications();
            this.renderChatPushNotifications();
            this.updateCloudMeasureButtonsState();
        });

        // Lắng nghe thay đổi giờ hệ thống
        window.addEventListener("meal_time_changed", () => {
            this.refreshCurrentView();
            this.renderEarlyMealPushNotifications();
        });

        // Lắng nghe cập nhật đăng ký
        window.addEventListener("meal_registrations_updated", () => {
            this.refreshCurrentView();
            this.renderEarlyMealPushNotifications();
        });

        // Lắng nghe dữ liệu đồng bộ từ Google Cloud Firestore (cập nhật thông minh tránh gián đoạn thao tác)
        window.addEventListener("cloud-data-updated", (e) => {
            const col = e && e.detail ? e.detail.collection : null;
            if (col === "cloud_measure_meta") {
                this.updateCloudMeasureButtonsState();
                return;
            }
            if (col === "skip_reports") {
                const newPending = e && e.detail && Array.isArray(e.detail.newPendingReports) ? e.detail.newPendingReports : [];
                if (AuthService.isAdmin() && newPending.length > 0) {
                    const latest = newPending[0];
                    const mealName = getMealTypeInfo(latest.mealType).name;
                    this.showToast(
                        `🚩 <strong>${this.escapeHtml(latest.reporterName)}</strong> vừa báo <strong>${this.escapeHtml(latest.memberName)}</strong> bỏ cơm (${mealName} ngày ${this.formatViDateDisplay(latest.mealDate)}) — chờ Admin duyệt!`,
                        "warning"
                    );
                }
                this.renderNavbar();
                if (this.currentView === "admin-stats") {
                    this.renderAdminMealsSkipAlert();
                }
                if (this.currentView === "skip-reports" || this.currentView === "admin-stats" || this.currentView === "member-stats") {
                    this.refreshCurrentView();
                }
                return;
            }
            if (col === "meal_deadlines" && typeof NotificationService !== "undefined" && NotificationService.getPermission() === "granted" && AuthService.getCurrentUser()) {
                NotificationService.subscribeBackgroundPushAsync().catch(() => {});
            }
            if (col === "registrations" || col === "members") {
                this.renderEarlyMealPushNotifications();
            }
            if (col === "chat_messages") {
                const roomId = e && e.detail ? e.detail.roomId : null;
                const newMsg = e && e.detail ? e.detail.newMessage : null;
                if (newMsg && roomId) {
                    this.handleIncomingChatMessage(roomId, newMsg);
                }
                if (this.currentView === "chat") {
                    if (!roomId || roomId === this.activeChatRoomId) {
                        this.renderChatMessages(true);
                    }
                }
                return;
            }
            if (col === "members" && AuthService.isMember()) {
                if (this.currentView === "chat") {
                    this.renderChatParticipantsPanel();
                    return;
                }
                this.refreshCurrentView();
                return;
            }
            if (this.currentView === "login") return;
            if (document.querySelector(".modal.show")) return;

            if (this.currentView === "meal-register") {
                if (col !== "registrations" && col !== "meal_deadlines" && col !== "members") return;
                if (col === "registrations") {
                    const member = AuthService.getCurrentMember();
                    if (!member) return;
                    const sig = this.buildMealRegisterSyncSignature(member.id, this.activeMealDate);
                    if (sig === this._lastMealRegSignature) return;
                }
            }

            this.refreshCurrentView();
        });

        // Lắng nghe hash change (URL routing)
        window.addEventListener("hashchange", () => {
            this.handleRouting();
        });

        window.addEventListener("offline", () => {
            this.publicStatsStalePreviewAccepted = false;
            if (typeof DB !== "undefined" && DB.isCloudReady) {
                DB.updateCloudStatusBadge(false, "📵 Mất kết nối mạng");
            }
            if (this.currentView === "public-stats") {
                this.renderPublicStats(this.activePublicStatsDate);
            } else if (this.currentView === "chat") {
                this.renderChatMessages(false);
            }
        });

        window.addEventListener("server-time-synced", () => {
            if (typeof this.updateLiveCountdowns === "function") {
                this.updateLiveCountdowns();
            }
            if (["meal-register", "member-history", "admin-stats", "admin-reminders"].includes(this.currentView)) {
                this.refreshCurrentView();
            }
        });

        document.addEventListener("visibilitychange", () => {
            if (!document.hidden && typeof TimeSimulator !== "undefined" && typeof TimeSimulator.syncServerTime === "function") {
                TimeSimulator.syncServerTime(true);
            }
        });

        window.addEventListener("online", () => {
            if (typeof TimeSimulator !== "undefined" && typeof TimeSimulator.syncServerTime === "function") {
                TimeSimulator.syncServerTime(true);
            }
            this.publicStatsStalePreviewAccepted = false;
            if (typeof DB !== "undefined") {
                if (DB.lastCloudError === "network-unavailable") {
                    DB.lastCloudError = null;
                }
                if (DB.isPublicCloudMode() && !DB.isCloudReady && typeof firebase === "undefined" && this.currentView === "public-stats") {
                    window.location.reload();
                    return;
                }
                if (DB.isPublicCloudMode() && !DB.isCloudReady) {
                    DB.initFirebase();
                } else if (DB.isCloudReady && DB.lastCloudError !== "resource-exhausted") {
                    DB.updateCloudStatusBadge(true);
                }
            }
            if (this.currentView === "public-stats") {
                this.renderPublicStats(this.activePublicStatsDate);
            } else if (this.currentView === "chat") {
                this.chatSyncErrorMessage = "";
                this.renderChatView();
            }
        });

        window.addEventListener("cloud-status-changed", () => {
            if (this.currentView === "public-stats") {
                this.renderPublicStats(this.activePublicStatsDate);
            }
        });

        window.addEventListener("chat-new-message", (e) => {
            const detail = e && e.detail ? e.detail : null;
            if (!detail || !detail.roomId || !detail.message) return;
            this.handleIncomingChatMessage(detail.roomId, detail.message);
            if (this.currentView === "chat" && detail.roomId === this.activeChatRoomId) {
                this.renderChatMessages(true);
            }
        });
    },

    // Quản lý định tuyến và hiển thị View
    handleRouting() {
        const hash = window.location.hash.replace("#", "") || "";
        const currentUser = AuthService.getCurrentUser();

        // 1. Cho phép xem Thống kê công khai mà không cần tài khoản / không cần đăng nhập
        if (hash === "public-stats" || hash === "thong-ke" || hash === "stats") {
            this.showView("public-stats");
            return;
        }

        // Chưa đăng nhập -> Luôn đưa về màn hình Login
        if (!currentUser) {
            if (hash.startsWith("admin-")) {
                window.location.hash = "#login";
            }
            this.showView("login");
            return;
        }

        // Đã đăng nhập: Kiểm tra phân quyền truy cập
        if (AuthService.isMember()) {
            if (hash.startsWith("admin-")) {
                this.showToast("Bạn không có quyền truy cập trang quản trị!", "danger");
                window.location.hash = "#meal-register";
                return;
            }
            if (hash === "member-stats" && !AuthService.isDuTuMember()) {
                this.showToast("Trang thống kê chi tiết chỉ dành cho thành viên vai trò Dự tu!", "warning");
                window.location.hash = "#meal-register";
                return;
            }
            if (!hash || hash === "login") {
                this.showView("meal-register");
                return;
            }
        }

        if (AuthService.isAdmin()) {
            if (!hash || hash === "login" || hash === "admin-meals") {
                this.showView("admin-stats");
                return;
            }
            if (hash === "admin-accounts") {
                this.showView("admin-members");
                return;
            }
        }

        // Định tuyến theo hash
        this.showView(hash);
    },

    showView(viewName) {
        if (viewName === "admin-accounts") {
            viewName = "admin-members";
        }
        if (viewName === "admin-meals") {
            viewName = "admin-stats";
        }
        this.currentView = viewName;

        // Dừng auto-refresh nếu rời khỏi public-stats
        if (viewName !== "public-stats") {
            this.stopPublicStatsAutoRefresh();
        }
        // Dừng lắng nghe phòng chat nếu rời khỏi chat
        if (viewName !== "chat" && typeof DB !== "undefined" && typeof DB.stopChatRoomSync === "function") {
            DB.stopChatRoomSync();
        }
        // Tự ẩn lại tên tài khoản & mật khẩu khi rời trang Quản lý thành viên
        if (viewName !== "admin-members" && this.revealedMemberCredentialKeys) {
            this.revealedMemberCredentialKeys.clear();
        }

        const mainContainer = document.querySelector("main.container");
        if (mainContainer && mainContainer.classList) {
            mainContainer.classList.toggle("container-wide-members", viewName === "admin-members");
        }

        // Ẩn tất cả các view
        document.querySelectorAll(".app-view").forEach(el => el.classList.add("d-none"));

        // Hiển thị view được chọn
        const targetView = document.getElementById(`view-${viewName}`);
        if (targetView) {
            targetView.classList.remove("d-none");
        } else {
            console.warn(`View không tồn tại: view-${viewName}`);
        }

        // Cập nhật Navbar
        this.renderNavbar();

        // Kích hoạt render nội dung cho view tương ứng
        switch (viewName) {
            case "public-stats":
                this.renderPublicStats(this.activePublicStatsDate);
                this.startPublicStatsAutoRefresh();
                break;
            case "login":
                this.renderLogin();
                break;
            case "meal-register":
                this.renderMealRegister(this.activeMealDate);
                break;
            case "meal-history":
                this.renderMealHistory();
                break;
            case "member-stats":
                if (!AuthService.isDuTuMember() && !AuthService.isAdmin()) {
                    this.showView("meal-register");
                    return;
                }
                this.renderMemberStats(this.activeMemberStatsDate);
                break;
            case "admin-reminders":
                this.renderAdminReminders(this.activeAdminReminderDate, this.activeAdminReminderMealType);
                break;
            case "admin-override":
                this.renderAdminOverride();
                break;
            case "admin-history":
                this.renderAdminHistory(this.activeAdminDate);
                break;
            case "admin-stats":
                this.renderAdminStats(this.activeAdminDate);
                break;
            case "admin-members":
                this.renderAdminMembers();
                break;
            case "chat":
                this.renderChatView();
                break;
            case "skip-reports":
                this.renderSkipReportsView(this.activeSkipReportDate);
                break;
        }
    },

    refreshCurrentView() {
        this.showView(this.currentView);
    },

    // ==========================================
    // 1. RENDER NAVBAR & HEADER
    // ==========================================
    renderNavbar() {
        const currentUser = AuthService.getCurrentUser();
        const navbarNav = document.getElementById("mainNavbarNav");
        const userNavInfo = document.getElementById("userNavInfo");

        const publicLoginBtn = document.getElementById("publicStatsLoginBtn");
        if (publicLoginBtn) {
            if (currentUser) {
                publicLoginBtn.innerHTML = "⬅️ Bảng Điều Khiển";
                publicLoginBtn.href = AuthService.isAdmin() ? "#admin-stats" : "#meal-register";
            } else {
                publicLoginBtn.innerHTML = "🔑 Đăng Nhập";
                publicLoginBtn.href = "#login";
            }
        }

        if (!currentUser) {
            navbarNav.innerHTML = `
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "public-stats" ? "active" : ""}" href="#public-stats">
                        📊 Thống Kê Suất Ăn (Công khai)
                    </a>
                </li>
            `;
            userNavInfo.innerHTML = `
                <a href="#login" class="btn btn-outline-light btn-sm fw-bold">🔑 Đăng nhập</a>
            `;
            return;
        }

        let navLinksHtml = "";

        const chatUnreadBadge = this.chatPushAlerts.length > 0
            ? `<span class="badge bg-danger ms-1">${this.chatPushAlerts.length}</span>`
            : "";

        const pendingSkipCount = (typeof AdminService !== "undefined" && typeof AdminService.getPendingSkipReports === "function")
            ? AdminService.getPendingSkipReports().length
            : 0;
        const skipPendingBadge = pendingSkipCount > 0
            ? `<span class="badge bg-danger ms-1">${pendingSkipCount}</span>`
            : "";

        if (AuthService.isMember()) {
            const memberStatsNav = AuthService.isDuTuMember()
                ? `<li class="nav-item">
                    <a class="nav-link ${this.currentView === "member-stats" ? "active" : ""}" href="#member-stats">
                        📈 Thống kê chi tiết
                    </a>
                </li>`
                : "";
            navLinksHtml = `
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "meal-register" ? "active" : ""}" href="#meal-register">
                        📝 Đăng ký cơm
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "meal-history" ? "active" : ""}" href="#meal-history">
                        📜 Lịch sử của tôi
                    </a>
                </li>
                ${memberStatsNav}
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "skip-reports" ? "active" : ""}" href="#skip-reports">
                        🚩 Báo bỏ cơm
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "public-stats" ? "active" : ""}" href="#public-stats">
                        📊 Thống kê chung
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "chat" ? "active" : ""}" href="#chat">
                        💬 Trò chuyện${chatUnreadBadge}
                    </a>
                </li>
            `;
        } else if (AuthService.isAdmin()) {
            navLinksHtml = `
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "admin-stats" ? "active" : ""}" href="#admin-stats">
                        📊 Thống kê
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "admin-reminders" ? "active" : ""}" href="#admin-reminders">
                        🔔 Nhắc nhở
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "admin-override" ? "active" : ""}" href="#admin-override">
                        ✏️ Đăng ký thay
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "admin-history" ? "active" : ""}" href="#admin-history">
                        🕒 Lịch sử thay đổi
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "skip-reports" ? "active" : ""}" href="#skip-reports">
                        🚩 Duyệt bỏ cơm${skipPendingBadge}
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "admin-members" ? "active" : ""}" href="#admin-members">
                        👥 Thành viên
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link ${this.currentView === "chat" ? "active" : ""}" href="#chat">
                        💬 Trò chuyện${chatUnreadBadge}
                    </a>
                </li>
            `;
        }

        navbarNav.innerHTML = navLinksHtml;

        const roleInfo = getRoleInfo(currentUser.role);
        const currentMember = AuthService.isMember() ? AuthService.getCurrentMember() : null;
        const lockedNavBadge = (currentMember && !currentMember.isActive)
            ? '<span class="badge bg-danger ms-1">🔒 Đã khóa</span>'
            : "";
        const nicknameNavBadge = (currentMember && currentMember.nickname)
            ? `<span class="badge bg-light text-dark ms-2">🏷️ ${this.escapeHtml(currentMember.nickname)}</span>`
            : "";
        const ownNicknameBtn = currentMember
            ? `<button type="button" class="btn btn-sm btn-outline-light me-2" onclick="App.showOwnNicknameModal()" title="Xem hoặc sửa biệt danh của bạn">🏷️ Biệt danh</button>`
            : "";
        const roleBadge = `<span class="badge ${roleInfo.badgeClass} ms-2">${roleInfo.icon} ${roleInfo.label}</span>${lockedNavBadge}${nicknameNavBadge}`;

        userNavInfo.innerHTML = `
            <div class="d-flex align-items-center text-white">
                <span class="me-3">
                    Xin chào, <strong>${this.escapeHtml(currentUser.fullName || currentUser.userName)}</strong>
                    ${roleBadge}
                </span>
                ${ownNicknameBtn}
                <button class="btn btn-sm btn-outline-light" onclick="App.handleLogout()">
                    Đăng xuất
                </button>
            </div>
        `;
    },

    // ==========================================
    // 2. MÀN HÌNH ĐĂNG NHẬP
    // ==========================================
    renderLogin() {
        const form = document.getElementById("loginForm");
        const errorAlert = document.getElementById("loginErrorAlert");
        if (errorAlert) {
            errorAlert.classList.add("d-none");
            errorAlert.textContent = "";
        }
        const passInputEl = document.getElementById("loginPassword");
        const toggleBtnEl = document.getElementById("toggleLoginPasswordBtn");
        if (passInputEl) {
            passInputEl.type = "password";
        }
        if (toggleBtnEl) {
            toggleBtnEl.innerHTML = this.getPasswordEyeIconSvg(false);
            toggleBtnEl.title = "Hiện mật khẩu";
            toggleBtnEl.setAttribute("aria-label", "Hiện mật khẩu");
        }

        form.onsubmit = async (e) => {
            e.preventDefault();
            if (errorAlert) {
                errorAlert.classList.add("d-none");
                errorAlert.textContent = "";
            }
            const username = document.getElementById("loginUsername").value.trim();
            const password = document.getElementById("loginPassword").value.replace(/[\r\n]+/g, "").trim();
            const submitBtn = form.querySelector('button[type="submit"]');
            const originalHtml = submitBtn ? submitBtn.innerHTML : "ĐĂNG NHẬP";

            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.innerHTML = "⏳ Đang đăng nhập & đồng bộ...";
            }

            try {
                const result = await AuthService.loginAsync(username, password);
                if (result.success) {
                    if (passInputEl) {
                        passInputEl.type = "password";
                    }
                    App.showToast(`Chào mừng ${result.user.fullName || result.user.userName}!`, "success");
                    const targetHash = normalizeMemberRole(result.user.role) === CONFIG.ROLES.ADMIN
                        ? "#admin-stats"
                        : "#meal-register";
                    if (typeof AnalyticsService !== "undefined" && typeof AnalyticsService.trackVisit === "function") {
                        setTimeout(() => AnalyticsService.trackVisit({ view: targetHash }), 500);
                    }
                    window.location.hash = targetHash;
                } else {
                    if (errorAlert) {
                        errorAlert.textContent = result.message;
                        errorAlert.classList.remove("d-none");
                    }
                    App.showToast(result.message, "danger");
                }
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = originalHtml;
                }
            }
        };
    },

    // quickLogin đã được loại bỏ để tăng cường bảo mật
    handleLogout() {
        AuthService.logout();
        this.showToast("Đã đăng xuất thành công!", "info");
        window.location.hash = "#login";
    },

    // ==========================================
    // 3. MÀN HÌNH ĐĂNG KÝ CƠM (THÀNH VIÊN)
    // ==========================================
    renderMealRegister(dateStr) {
        const member = AuthService.getCurrentMember();
        if (!member) return;

        const isAccountLocked = !member.isActive;
        const isPriestRoleView = normalizeMemberRole(member.role) === CONFIG.ROLES.PRIEST;
        const subtitleEl = document.getElementById("mealRegisterSubtitle");
        if (subtitleEl) {
            subtitleEl.innerHTML = isPriestRoleView
                ? `Mặc định tất cả các bữa ăn là <strong class="text-success">Ăn đúng giờ</strong>. Cha/Thầy có thể thay đổi đăng ký linh hoạt trước khi đến giờ ăn.`
                : `Mặc định các bữa ăn là <strong class="text-success">Ăn đúng giờ</strong> (riêng <strong class="text-secondary">Bữa trưa Chủ Nhật</strong> mặc định là <strong class="text-secondary">Không ăn</strong>). Nếu muốn thay đổi hoặc tự đăng ký ăn trưa Chủ Nhật, vui lòng chọn bên dưới và bấm lưu trước giờ khóa quy định.`;
        }
        const lockedAlertEl = document.getElementById("mealRegisterLockedAlert");
        const saveBtn = document.getElementById("mealRegisterSaveBtn");

        if (lockedAlertEl) {
            if (isAccountLocked) {
                lockedAlertEl.innerHTML = `
                    <div class="fs-6">🔒 Tài khoản của bạn đã bị khóa, vui lòng liên hệ quản trị viên (admin) để được mở khóa.</div>
                    <div class="small fw-normal mt-1">Tài khoản bị khóa không thể đăng ký cơm và không được tính vào thống kê suất ăn.</div>
                `;
                lockedAlertEl.classList.remove("d-none");
            } else {
                lockedAlertEl.classList.add("d-none");
                lockedAlertEl.innerHTML = "";
            }
        }

        if (saveBtn) {
            saveBtn.disabled = isAccountLocked;
            saveBtn.innerHTML = isAccountLocked ? "🔒 TÀI KHOẢN ĐÃ BỊ KHÓA" : "💾 XÁC NHẬN ĐĂNG KÝ";
        }

        this.activeMealDate = dateStr || TimeSimulator.getTodayString();
        if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.ensureDateRegistrationsLoaded === "function") {
            DB.ensureDateRegistrationsLoaded(this.activeMealDate);
        }
        const dateInput = document.getElementById("mealRegisterDate");
        if (dateInput) {
            dateInput.value = this.activeMealDate;
            dateInput.min = TimeSimulator.getTodayString(); // Không cho chọn ngày quá khứ
        }

        const dateLabelEl = document.getElementById("mealRegisterDateLabel");
        if (dateLabelEl) {
            try {
                const parts = this.activeMealDate.split("-");
                const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
                const days = ["Chủ Nhật", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy"];
                const todayTag = this.activeMealDate === TimeSimulator.getTodayString() ? " (Hôm nay)" : "";
                dateLabelEl.textContent = `📅 Đang hiển thị bữa ăn ngày: ${days[d.getDay()]}, ${parts[2]}/${parts[1]}/${parts[0]}${todayTag}`;
            } catch (e) {
                dateLabelEl.textContent = `📅 Đang hiển thị bữa ăn ngày: ${this.activeMealDate}`;
            }
        }

        document.getElementById("memberDisplayName").textContent = member.fullName;
        this.updateMemberNicknameDisplay(member);

        // Render thông báo nhắc nhở (chỉ hiển thị khi tài khoản đang hoạt động)
        const reminders = isAccountLocked ? [] : MealService.getReminders(member.id, this.activeMealDate);
        const reminderContainer = document.getElementById("mealRemindersAlert");
        if (reminders.length > 0) {
            const hasUrgent = reminders.some(r => r.isUrgent);
            const hasOverdueAfterMeal = reminders.some(r => r.isAfterMealPending);
            const hasUrgentDeadline = reminders.some(r => r.isUrgent && !r.isAfterMealPending);
            const notifPermission = NotificationService.getPermission();
            const showEnableNotifBtn = notifPermission === "default" || notifPermission === "prompt";

            let alertTitle = "🔔 Nhắc nhở đăng ký cơm hôm nay:";
            if (hasOverdueAfterMeal && hasUrgentDeadline) {
                alertTitle = "🚨 CẢNH BÁO: SẮP HẾT HẠN ĐĂNG KÝ & BỮA ĂN SAU CHƯA ĐÁNH ĐÃ ĂN!";
            } else if (hasOverdueAfterMeal) {
                alertTitle = "🍽️ NHẮC NHỞ: BỮA ĂN SAU CHƯA ĐƯỢC ĐÁNH ĐÃ ĂN!";
            } else if (hasUrgentDeadline) {
                alertTitle = "🚨 CẢNH BÁO: SẮP HẾT HẠN ĐĂNG KÝ CƠM HÔM NAY!";
            }

            reminderContainer.innerHTML = `
                <div class="alert ${hasUrgent ? "alert-danger border-danger" : "alert-warning border-warning"} shadow-sm">
                    <div class="d-flex flex-wrap justify-content-between align-items-center mb-2">
                        <h6 class="fw-bold mb-0">${alertTitle}</h6>
                        ${showEnableNotifBtn ? `
                            <button class="btn btn-sm btn-outline-dark fw-bold mt-2 mt-md-0" onclick="App.enableBrowserNotifications()">
                                🔔 Bật thông báo đẩy trên thiết bị này
                            </button>
                        ` : (notifPermission === "granted" ? `
                            <span class="badge bg-success text-white">🔔 Đã bật thông báo</span>
                        ` : "")}
                    </div>
                    <ul class="mb-0 ps-3">
                        ${reminders.map(r => `
                            <li class="my-1">
                                ${r.text}
                                ${r.isAfterMealPending ? `
                                    <button type="button" class="btn btn-sm btn-success py-0 px-2 ms-2"
                                        onclick="App.handleConfirmAfterMeal('${this.activeMealDate}', ${r.mealId}, true)">
                                        ✅ Đã ăn
                                    </button>
                                ` : ""}
                            </li>
                        `).join("")}
                    </ul>
                </div>
            `;
            reminderContainer.classList.remove("d-none");
        } else {
            reminderContainer.classList.add("d-none");
        }

        // Lấy các đăng ký hiện tại trong ngày và lưu chữ ký để đồng bộ thông minh đa thiết bị
        const existingRegs = MealService.getMemberRegistrationsForDate(member.id, this.activeMealDate);
        this._lastMealRegSignature = this.buildMealRegisterSyncSignature(member.id, this.activeMealDate);

        // Render từng card bữa ăn
        const meals = [
            CONFIG.MEAL_TYPES.BREAKFAST,
            CONFIG.MEAL_TYPES.LUNCH,
            CONFIG.MEAL_TYPES.DINNER
        ];

        const container = document.getElementById("mealCardsContainer");
        container.innerHTML = "";

        if (typeof TimeSimulator.isDeviceClockSkewed === "function" && TimeSimulator.isDeviceClockSkewed(120000)) {
            const syncInfo = TimeSimulator.getServerSyncInfo();
            const absMins = Math.abs(syncInfo.skewMinutes || Math.round(syncInfo.skewMs / 60000));
            const dirLabel = syncInfo.skewMs > 0 ? "chạy nhanh hơn" : "chạy chậm hơn";
            const nowServerLabel = TimeSimulator.formatDateTimeDisplay(TimeSimulator.now());
            container.insertAdjacentHTML("beforeend", `
                <div class="col-12 mb-3">
                    <div class="alert alert-warning border-warning py-2 px-3 small mb-0">
                        ⚠️ <strong>Lưu ý đồng hồ thiết bị:</strong> Giờ trên máy của bạn đang ${dirLabel} giờ chuẩn máy chủ khoảng <strong>${absMins} phút</strong>. Hệ thống đang tự động khóa/mở bữa ăn theo <strong>giờ chuẩn máy chủ (${nowServerLabel})</strong>.
                    </div>
                </div>
            `);
        }

        const isPriestMember = normalizeMemberRole(member.role) === CONFIG.ROLES.PRIEST;
        const isPastDateView = this.activeMealDate < TimeSimulator.getTodayString();

        meals.forEach(meal => {
            const check = MealService.checkMealDeadline(this.activeMealDate, meal.id, member);
            const currentReg = existingRegs.find(r => Number(r.mealType) === Number(meal.id));
            const defaultStatusId = getDefaultMealStatusId(this.activeMealDate, meal.id, member);
            const isDefaultNoMeal = defaultStatusId === CONFIG.MEAL_STATUS.NO_MEAL.id;
            const effectiveStatus = (currentReg && currentReg.status !== null && currentReg.status !== undefined && Number(currentReg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
                ? Number(currentReg.status)
                : defaultStatusId;

            const isExpired = check.isExpired;
            const isDisabled = isExpired || isAccountLocked;
            const isAfterMealSelected = Number(effectiveStatus) === CONFIG.MEAL_STATUS.AFTER_MEAL.id;
            const isEarlyMealSelected = isPriestMember && Number(effectiveStatus) === CONFIG.MEAL_STATUS.EARLY_MEAL.id;
            const isAfterMealSaved = Boolean(currentReg && Number(currentReg.status) === CONFIG.MEAL_STATUS.AFTER_MEAL.id);
            const savedAfterNote = (isAfterMealSaved && currentReg && currentReg.lateReason) ? currentReg.lateReason : "";
            const savedEarlyNote = (currentReg && Number(currentReg.status) === CONFIG.MEAL_STATUS.EARLY_MEAL.id && currentReg.lateReason)
                ? currentReg.lateReason
                : "";
            const afterMealConfirmed = isAfterMealSaved ? Boolean(currentReg.afterMealConfirmed) : false;
            const afterMealTimeText = (isAfterMealSaved && afterMealConfirmed && currentReg.afterMealConfirmedAt)
                ? TimeSimulator.formatDateTimeDisplay(currentReg.afterMealConfirmedAt)
                : "";
            const afterMealByText = (isAfterMealSaved && afterMealConfirmed && currentReg.afterMealConfirmedBy)
                ? (currentReg.afterMealConfirmedByAdmin
                    ? `Admin đánh hộ (${this.escapeHtml(currentReg.afterMealConfirmedBy)})`
                    : this.escapeHtml(currentReg.afterMealConfirmedBy))
                : "";

            const statusBadge = isAccountLocked
                ? `<span class="badge bg-danger">🔒 Đã bị khóa</span>`
                : (isExpired
                    ? `<span class="badge bg-danger">🔒 ${isPriestMember && !isPastDateView ? `Đã quá giờ ăn (${meal.mealTime})` : `Đã khóa (${meal.deadline})`}</span>`
                    : (isPriestMember && !isPastDateView
                        ? `<span class="badge bg-success">Đang mở</span><span class="badge bg-info text-dark ms-1 meal-countdown" data-meal-id="${meal.id}" data-meal-date="${this.activeMealDate}" data-lock-mode="mealTime">Khóa ${meal.mealTime}</span>`
                        : `<span class="badge bg-success">Đang mở</span><span class="badge bg-warning text-dark ms-1 meal-countdown" data-meal-id="${meal.id}" data-meal-date="${this.activeMealDate}">Khóa ${meal.deadline}</span>`));

            const afterMealConfirmHtml = isAfterMealSaved
                ? (() => {
                    const confirmTimeCheck = MealService.canConfirmAfterMeal(this.activeMealDate, meal.id);
                    const canMarkEatenNow = !isAccountLocked && confirmTimeCheck.allowed;
                    const waitAttr = !confirmTimeCheck.allowed
                        ? `data-after-meal-wait="${meal.id}" data-meal-date="${this.activeMealDate}"`
                        : "";
                    return `
                    <div id="afterMealConfirmBox_${meal.id}" ${waitAttr} class="mt-3 p-2 rounded border ${afterMealConfirmed ? "border-success bg-success bg-opacity-10" : "border-warning bg-warning bg-opacity-10"} ${isAfterMealSelected ? "" : "d-none"}">
                        <div class="small fw-bold mb-2 d-flex justify-content-between align-items-center">
                            <span>🍽️ Xác nhận ăn sau:</span>
                            ${afterMealConfirmed
                                ? '<span class="badge bg-success">✅ Đã ăn</span>'
                                : '<span class="badge bg-danger">⏳ Chưa ăn</span>'}
                        </div>
                        <div class="btn-group btn-group-sm w-100" role="group">
                            <button type="button" class="btn ${!afterMealConfirmed ? "btn-danger fw-bold" : "btn-outline-secondary"}"
                                    ${isAccountLocked ? "disabled" : ""}
                                    onclick="App.handleConfirmAfterMeal('${this.activeMealDate}', ${meal.id}, false)">
                                ⏳ Chưa ăn
                            </button>
                            <button type="button" class="btn ${afterMealConfirmed ? "btn-success fw-bold" : (canMarkEatenNow ? "btn-outline-success" : "btn-outline-secondary")}"
                                    ${canMarkEatenNow ? "" : "disabled"}
                                    onclick="App.handleConfirmAfterMeal('${this.activeMealDate}', ${meal.id}, true)">
                                ${confirmTimeCheck.allowed ? "✅ Đã ăn" : `🔒 Đã ăn (Sau ${meal.mealTime})`}
                            </button>
                        </div>
                        <div class="small mt-1 ${afterMealConfirmed ? "text-success" : "text-danger"}">
                            ${afterMealConfirmed
                                ? `Đã xác nhận đã ăn${afterMealTimeText ? ` lúc ${afterMealTimeText}` : ""}${afterMealByText ? ` <span class="text-muted">• Bởi: <strong>${afterMealByText}</strong></span>` : ""}.`
                                : (!confirmTimeCheck.allowed
                                    ? `Mặc định là <strong>Chưa ăn</strong>. Chỉ được phép đánh <strong>Đã ăn</strong> sau <strong>${meal.mealTime}</strong>.`
                                    : 'Mặc định là <strong>Chưa ăn</strong>. Khi ăn rồi, bấm chọn <strong>Đã ăn</strong>.')}
                        </div>
                        <div class="mt-2">
                            <label class="form-label small fw-bold text-dark mb-1" for="afterMealTimeNote_${meal.id}">
                                ⏰ Ghi chú thời gian ăn sau (không bắt buộc):
                            </label>
                            <input type="text" class="form-control form-control-sm"
                                id="afterMealTimeNote_${meal.id}"
                                value="${this.escapeHtml(savedAfterNote)}"
                                placeholder="Ví dụ: 12:15, 18:30, về trễ..."
                                ${isDisabled ? "disabled" : ""}>
                        </div>
                    </div>
                `;
                })()
                : (() => {
                    const confirmTimeCheck = MealService.canConfirmAfterMeal(this.activeMealDate, meal.id);
                    const canMarkEatenNow = !isDisabled && confirmTimeCheck.allowed;
                    return `
                    <div id="afterMealConfirmBox_${meal.id}" class="mt-3 p-2 rounded border border-warning bg-warning bg-opacity-10 ${isAfterMealSelected ? "" : "d-none"}">
                        <div class="small fw-bold mb-2 d-flex justify-content-between align-items-center">
                            <span>🍽️ Xác nhận ăn sau:</span>
                            <span class="badge bg-danger">⏳ Chưa ăn (Mặc định)</span>
                        </div>
                        <div class="btn-group btn-group-sm w-100" role="group">
                            <input type="radio" class="btn-check" name="after_meal_confirm_${meal.id}" id="afterMealNotEaten_${meal.id}" value="false" checked ${isDisabled ? "disabled" : ""}>
                            <label class="btn btn-outline-danger" for="afterMealNotEaten_${meal.id}">⏳ Chưa ăn</label>

                            <input type="radio" class="btn-check" name="after_meal_confirm_${meal.id}" id="afterMealEaten_${meal.id}" value="true" ${canMarkEatenNow ? "" : "disabled"}>
                            <label class="btn ${canMarkEatenNow ? "btn-outline-success" : "btn-outline-secondary"}" for="afterMealEaten_${meal.id}">
                                ${confirmTimeCheck.allowed ? "✅ Đã ăn" : `🔒 Đã ăn (Sau ${meal.mealTime})`}
                            </label>
                        </div>
                        <div class="small text-muted mt-1">
                            ${confirmTimeCheck.allowed
                                ? 'Mặc định khi báo ăn sau là <strong>Chưa ăn</strong>. Khi ăn rồi, bạn vào chọn <strong>Đã ăn</strong>.'
                                : `Mặc định là <strong>Chưa ăn</strong>. Chỉ được phép đánh <strong>Đã ăn</strong> sau <strong>${meal.mealTime}</strong> (giờ ăn đúng giờ).`}
                        </div>
                        <div class="mt-2">
                            <label class="form-label small fw-bold text-dark mb-1" for="afterMealTimeNote_${meal.id}">
                                ⏰ Ghi chú thời gian ăn sau (không bắt buộc):
                            </label>
                            <input type="text" class="form-control form-control-sm"
                                id="afterMealTimeNote_${meal.id}"
                                value="${this.escapeHtml(savedAfterNote)}"
                                placeholder="Ví dụ: 12:15, 18:30, về trễ..."
                                ${isDisabled ? "disabled" : ""}>
                        </div>
                    </div>
                `;
                })();

            const earlyMealOptionHtml = isPriestMember ? `
                            <div class="form-check p-0">
                                <label class="meal-radio-label ${isDisabled ? "disabled" : ""}">
                                    <input class="form-check-input me-2" type="radio"
                                           name="meal_${meal.id}" value="${CONFIG.MEAL_STATUS.EARLY_MEAL.id}"
                                           ${isEarlyMealSelected ? "checked" : ""}
                                           ${isDisabled ? "disabled" : ""}
                                           onchange="App.handleMealStatusRadioChange(${meal.id})">
                                    <span>⚡ Ăn sớm</span>
                                </label>
                            </div>
            ` : "";

            const earlyMealNoteHtml = isPriestMember ? `
                    <div id="earlyMealNoteBox_${meal.id}" class="mt-3 p-2 rounded border border-info bg-info bg-opacity-10 ${isEarlyMealSelected ? "" : "d-none"}">
                        <label class="form-label small fw-bold text-dark mb-1" for="earlyMealTimeNote_${meal.id}">
                            ⏰ Ghi chú thời gian ăn sớm (không bắt buộc):
                        </label>
                        <input type="text" class="form-control form-control-sm"
                            id="earlyMealTimeNote_${meal.id}"
                            value="${this.escapeHtml(savedEarlyNote)}"
                            placeholder="Ví dụ: 06:00, 10:15, ăn sớm 30 phút..."
                            ${isDisabled ? "disabled" : ""}>
                    </div>
            ` : "";

            const cardHtml = `
                <div class="col-md-4 mb-3">
                    <div class="card h-100 ${meal.cardBorder}">
                        <div class="card-header ${meal.badgeClass} text-white d-flex justify-content-between align-items-center flex-wrap gap-1">
                            <span>${meal.name.toUpperCase()} - ${meal.mealTime}</span>
                            <div>${statusBadge}</div>
                        </div>
                        <div class="card-body">
                            <p class="text-muted small mb-2">
                                ${isPriestMember && !isPastDateView
                                    ? `⏱️ ${isExpired ? "Đã khóa vì quá giờ ăn lúc:" : "Cha/Thầy khóa đổi trạng thái khi đến giờ ăn:"} <strong>${meal.mealTime}</strong>`
                                    : `⏱️ ${isExpired ? "Đã khóa đổi trạng thái lúc:" : "Khóa đổi trạng thái lúc:"} <strong>${meal.deadline}</strong>`}
                            </p>
                            ${isDefaultNoMeal ? `
                                <div class="alert alert-secondary py-1 px-2 small mb-2">
                                    📌 Trưa Chủ Nhật mặc định <strong>Không ăn</strong>. Muốn ăn đúng giờ hoặc ăn sau vui lòng tự đăng ký.
                                </div>
                            ` : ""}

                            <div class="form-check p-0">
                                <label class="meal-radio-label ${isDisabled ? "disabled" : ""}">
                                    <input class="form-check-input me-2" type="radio" 
                                           name="meal_${meal.id}" value="${CONFIG.MEAL_STATUS.ON_TIME.id}"
                                           ${Number(effectiveStatus) === CONFIG.MEAL_STATUS.ON_TIME.id ? "checked" : ""}
                                           ${isDisabled ? "disabled" : ""}
                                           onchange="App.handleMealStatusRadioChange(${meal.id})">
                                    <span>🍚 Ăn đúng giờ${isDefaultNoMeal ? "" : " (Mặc định)"}</span>
                                </label>
                            </div>

                            ${earlyMealOptionHtml}

                            <div class="form-check p-0">
                                <label class="meal-radio-label ${isDisabled ? "disabled" : ""}">
                                    <input class="form-check-input me-2" type="radio" 
                                           name="meal_${meal.id}" value="${CONFIG.MEAL_STATUS.AFTER_MEAL.id}"
                                           ${Number(effectiveStatus) === CONFIG.MEAL_STATUS.AFTER_MEAL.id ? "checked" : ""}
                                           ${isDisabled ? "disabled" : ""}
                                           onchange="App.handleMealStatusRadioChange(${meal.id})">
                                    <span>🍲 Ăn sau</span>
                                </label>
                            </div>

                            <div class="form-check p-0">
                                <label class="meal-radio-label ${isDisabled ? "disabled" : ""}">
                                    <input class="form-check-input me-2" type="radio" 
                                           name="meal_${meal.id}" value="${CONFIG.MEAL_STATUS.NO_MEAL.id}"
                                           ${Number(effectiveStatus) === CONFIG.MEAL_STATUS.NO_MEAL.id ? "checked" : ""}
                                           ${isDisabled ? "disabled" : ""}
                                           onchange="App.handleMealStatusRadioChange(${meal.id})">
                                    <span>❌ Không ăn${isDefaultNoMeal ? " (Mặc định)" : ""}</span>
                                </label>
                            </div>

                            ${earlyMealNoteHtml}
                            ${afterMealConfirmHtml}
                        </div>
                    </div>
                </div>
            `;
            container.insertAdjacentHTML("beforeend", cardHtml);
        });

// Hiển thị danh sách những người đăng ký Ăn sau (chỉ dành cho tài khoản có đăng ký Ăn sau)
this.renderAfterMealPeersSection(member.id, this.activeMealDate);

// Cập nhật ngay các mốc đếm ngược
this.updateLiveCountdowns();
    },

buildMealRegisterSyncSignature(memberId, dateStr) {
    const ownRegs = MealService.getMemberRegistrationsForDate(memberId, dateStr);
    const ownSig = ownRegs
        .map(r => `${r.mealType}:${r.status}:${r.afterMealConfirmed ? 1 : 0}:${r.afterMealConfirmedBy || ""}:${r.lateReason || ""}`)
        .sort()
        .join("|");

    const afterMealMealIds = ownRegs
        .filter(r => Number(r.status) === CONFIG.MEAL_STATUS.AFTER_MEAL.id)
        .map(r => Number(r.mealType));

    if (afterMealMealIds.length === 0) {
        return ownSig;
    }

    const currentMember = DB.getMembers().find(m => Number(m.id) === Number(memberId));
    const viewerRole = currentMember ? normalizeMemberRole(currentMember.role) : null;
    const sameRoleMemberIds = new Set(
        DB.getMembers()
            .filter(m => m.isActive && (!viewerRole || normalizeMemberRole(m.role) === viewerRole))
            .map(m => Number(m.id))
    );

    const peerSig = DB.getRegistrations()
        .filter(r =>
            r.mealDate === dateStr &&
            afterMealMealIds.includes(Number(r.mealType)) &&
            Number(r.status) === CONFIG.MEAL_STATUS.AFTER_MEAL.id &&
            sameRoleMemberIds.has(Number(r.memberId))
        )
        .map(r => `${r.memberId}:${r.mealType}:${r.afterMealConfirmed ? 1 : 0}:${r.afterMealConfirmedAt || ""}:${r.afterMealConfirmedBy || ""}`)
        .sort()
        .join("|");

    return `${ownSig}||PEERS:${peerSig}`;
},

renderAfterMealPeersSection(memberId, dateStr) {
    const section = document.getElementById("memberAfterMealPeersSection");
    if (!section) return;

    const peersRes = MealService.getAfterMealPeersForMemberDate(memberId, dateStr);
    if (!peersRes.allowed || peersRes.meals.length === 0) {
        section.classList.add("d-none");
        section.innerHTML = "";
        return;
    }

    const roleLabel = peersRes.viewerRoleInfo ? peersRes.viewerRoleInfo.label : "Thành viên";
    section.classList.remove("d-none");
    section.innerHTML = `
        <div class="card shadow-sm border-warning">
            <div class="card-header bg-warning bg-opacity-25 text-dark fw-bold d-flex flex-wrap justify-content-between align-items-center gap-2">
                <span>🍲 THEO DÕI ${this.escapeHtml(roleLabel.toUpperCase())} ĐĂNG KÝ ĂN SAU (ĐÃ ĂN / CHƯA ĂN)</span>
                <span class="small fw-normal text-muted">Chỉ hiển thị những người cùng vai trò (${this.escapeHtml(roleLabel)}) đang đăng ký Ăn sau</span>
            </div>
            <div class="card-body">
                ${peersRes.meals.map((group, groupIdx) => {
                    const rowsHtml = group.peers.map((p, idx) => {
                        const statusBadge = p.afterMealConfirmed
                            ? '<span class="badge bg-success">✅ Đã ăn</span>'
                            : '<span class="badge bg-danger">⏳ Chưa ăn</span>';
                        const timeText = (p.afterMealConfirmed && p.afterMealConfirmedAt)
                            ? TimeSimulator.formatDateTimeDisplay(p.afterMealConfirmedAt)
                            : "-";
                        const confirmedByBadge = (p.afterMealConfirmed && p.afterMealConfirmedBy)
                            ? `<div class="small text-muted">${p.afterMealConfirmedByAdmin ? "🛡️ " : ""}${this.escapeHtml(p.afterMealConfirmedBy)}</div>`
                            : "";
                        const selfTag = p.isSelf
                            ? '<span class="badge bg-primary-subtle text-primary-emphasis border border-primary-subtle ms-1">Bạn</span>'
                            : "";

                        return `
                            <tr class="${p.isSelf ? "table-warning bg-opacity-25" : ""}">
                                <td>${idx + 1}</td>
                                <td class="text-start fw-bold text-dark">${this.escapeHtml(p.memberName)}${selfTag}</td>
                                <td><span class="badge ${p.roleInfo.badgeClass}">${p.roleInfo.icon} ${this.escapeHtml(p.roleInfo.label)}</span></td>
                                <td>${statusBadge}</td>
                                <td class="small text-muted">${this.escapeHtml(timeText)}${confirmedByBadge}</td>
                            </tr>
                        `;
                    }).join("");

                    return `
                        <div class="${groupIdx < peersRes.meals.length - 1 ? "mb-4" : "mb-0"}">
                            <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                                <div class="fw-bold">
                                    <span class="badge ${group.mealInfo.badgeClass} me-1">${group.mealInfo.name} (${group.mealInfo.mealTime})</span>
                                </div>
                                <div class="d-flex flex-wrap gap-1 small">
                                    <span class="badge bg-dark">Tổng ăn sau: ${group.totalCount}</span>
                                    <span class="badge bg-danger">⏳ Chưa ăn: ${group.notEatenCount}</span>
                                    <span class="badge bg-success">✅ Đã ăn: ${group.eatenCount}</span>
                                </div>
                            </div>
                            <div class="table-responsive">
                                <table class="table table-bordered table-hover text-center align-middle mb-0 table-sm">
                                    <thead class="table-light">
                                        <tr>
                                            <th style="width: 50px;">STT</th>
                                            <th class="text-start">Thành viên</th>
                                            <th>Vai trò</th>
                                            <th>Tình trạng</th>
                                            <th>Giờ xác nhận đã ăn</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        ${rowsHtml}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    `;
                }).join("")}
            </div>
        </div>
    `;
},

showMealSyncErrorAlert(message) {
    const el = document.getElementById("mealRegisterSyncErrorAlert");
    if (!el) return;
    el.textContent = message;
    el.classList.remove("d-none");
},

clearMealSyncErrorAlert() {
    const el = document.getElementById("mealRegisterSyncErrorAlert");
    if (!el) return;
    el.textContent = "";
    el.classList.add("d-none");
},

handleDateChange(newDate) {
    if (!newDate || !/^\d{4}-\d{2}-\d{2}$/.test(newDate)) return;
    if (newDate === this.activeMealDate) return;
    this.activeMealDate = newDate;
    this.clearMealSyncErrorAlert();
    this.renderMealRegister(newDate);
},

handleMealStatusRadioChange(mealId) {
    const checkedRadio = document.querySelector(`input[name="meal_${mealId}"]:checked`);
    const selectedVal = checkedRadio ? Number(checkedRadio.value) : null;

    const confirmBox = document.getElementById(`afterMealConfirmBox_${mealId}`);
    if (confirmBox) {
        confirmBox.classList.toggle("d-none", selectedVal !== CONFIG.MEAL_STATUS.AFTER_MEAL.id);
    }

    const earlyBox = document.getElementById(`earlyMealNoteBox_${mealId}`);
    if (earlyBox) {
        earlyBox.classList.toggle("d-none", selectedVal !== CONFIG.MEAL_STATUS.EARLY_MEAL.id);
    }
},

async handleConfirmAfterMeal(dateStr, mealId, hasEaten) {
    const member = AuthService.getCurrentMember();
    if (!member) return;

    if (typeof TimeSimulator !== "undefined" && typeof TimeSimulator.syncServerTime === "function") {
        await TimeSimulator.syncServerTime(true);
    }

    const deferLocal = typeof DB !== "undefined" && DB.isCloudReady;
    const res = MealService.confirmAfterMealStatus(member.id, dateStr, mealId, hasEaten, { deferLocalSave: deferLocal });
    if (!res.success) {
        if (this.currentView === "meal-register") {
            this.renderMealRegister(this.activeMealDate || dateStr);
        } else if (this.currentView === "meal-history") {
            this.renderMealHistory();
        }
        this.showToast(res.message, "danger");
        return;
    }

    if (!res.changed) {
        this.showToast(res.message, "info");
        return;
    }

    if (!deferLocal) {
        if (this.currentView === "meal-register") {
            this.renderMealRegister(this.activeMealDate || dateStr);
        } else if (this.currentView === "meal-history") {
            this.renderMealHistory();
        }
        this.showToast(res.message, hasEaten ? "success" : "warning");
        return;
    }

    const cloudRes = await DB.saveRegistrationItemsToCloud([res.record], { queueOnFailure: false });
    if (cloudRes && cloudRes.synced) {
        if (res.nextAllRegistrations) {
            DB.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, res.nextAllRegistrations);
        }
        this.clearMealSyncErrorAlert();
        if (this.currentView === "meal-register") {
            this.renderMealRegister(this.activeMealDate || dateStr);
        } else if (this.currentView === "meal-history") {
            this.renderMealHistory();
        }
        this.showToast(res.message, hasEaten ? "success" : "warning");
    } else {
        const errMsg = cloudRes && cloudRes.reason === "resource-exhausted"
            ? "❌ Máy chủ Firebase đã hết hạn mức hôm nay! Xác nhận Đã ăn CHƯA được lưu lên hệ thống."
            : (cloudRes && cloudRes.reason === "permission-denied"
                ? "❌ Máy chủ Firebase từ chối lưu vì theo giờ chuẩn máy chủ hiện chưa tới giờ ăn để đánh Đã ăn!"
                : "❌ Mất kết nối mạng hoặc không gửi được lên máy chủ! Xác nhận Đã ăn CHƯA được lưu. Vui lòng bật mạng ổn định và bấm lại.");
        this.showMealSyncErrorAlert(errMsg);
        this.showToast(errMsg, "danger");
    }
},

async saveMealRegistration() {
    const member = AuthService.getCurrentMember();
    if (!member) return;

    if (!member.isActive) {
        this.showToast("Tài khoản của bạn đã bị khóa, vui lòng liên hệ quản trị viên (admin) để được mở khóa.", "danger");
        return;
    }

    if (typeof TimeSimulator !== "undefined" && typeof TimeSimulator.syncServerTime === "function") {
        await TimeSimulator.syncServerTime(true);
    }

    const dateStr = document.getElementById("mealRegisterDate").value;

    const enabledRadios = document.querySelectorAll('#mealCardsContainer input[type="radio"][name^="meal_"]:not(:disabled)');
    if (enabledRadios.length === 0) {
        this.showToast("Tất cả các bữa ăn trong ngày hôm nay đã quá hạn thay đổi!", "warning");
        return;
    }

    const existingRegs = MealService.getMemberRegistrationsForDate(member.id, dateStr);
    const selections = [
        CONFIG.MEAL_TYPES.BREAKFAST,
        CONFIG.MEAL_TYPES.LUNCH,
        CONFIG.MEAL_TYPES.DINNER
    ].map(meal => {
        const checkedRadio = document.querySelector(`input[name="meal_${meal.id}"]:checked:not(:disabled)`);
        const nextStatus = checkedRadio ? Number(checkedRadio.value) : null;
        let afterMealConfirmed;
        let timeNote;
        if (nextStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id) {
            const existing = existingRegs.find(r => Number(r.mealType) === Number(meal.id) && Number(r.status) === CONFIG.MEAL_STATUS.AFTER_MEAL.id);
            if (existing) {
                afterMealConfirmed = Boolean(existing.afterMealConfirmed);
            } else {
                const confirmRadio = document.querySelector(`input[name="after_meal_confirm_${meal.id}"]:checked`);
                afterMealConfirmed = confirmRadio ? confirmRadio.value === "true" : false;
            }
            const afterInput = document.getElementById(`afterMealTimeNote_${meal.id}`);
            if (afterInput) {
                timeNote = afterInput.value.trim();
            }
        } else if (nextStatus === CONFIG.MEAL_STATUS.EARLY_MEAL.id) {
            const earlyInput = document.getElementById(`earlyMealTimeNote_${meal.id}`);
            if (earlyInput) {
                timeNote = earlyInput.value.trim();
            }
        }
        return {
            mealType: meal.id,
            status: nextStatus,
            afterMealConfirmed,
            timeNote
        };
    });

    const saveBtn = document.getElementById("mealRegisterSaveBtn");
    const originalBtnHtml = saveBtn ? saveBtn.innerHTML : "";
    const deferLocal = typeof DB !== "undefined" && DB.isCloudReady;

    // 1. Kiểm tra hợp lệ và chuẩn bị dữ liệu thay đổi (nếu có Cloud thì CHƯA lưu cục bộ trước khi Cloud xác nhận)
    const localRes = MealService.prepareAndSaveLocalRegistrations(member.id, dateStr, selections, {
        deferLocalSave: deferLocal
    });
    if (!localRes.success && localRes.changedItems.length === 0) {
        this.showToast(localRes.errors.join("<br>"), "danger");
        this.renderMealRegister(dateStr);
        return;
    }

    if (!deferLocal) {
        this.renderMealRegister(dateStr);
        if (localRes.errors.length > 0) {
            this.showToast(localRes.errors.join("<br>"), "warning");
        }
        if (localRes.changedItems.length === 0 && localRes.errors.length === 0) {
            const isMemberSundayNoMeal = isSundayDateString(dateStr) && normalizeMemberRole(member.role) !== CONFIG.ROLES.PRIEST;
            const msg = isMemberSundayNoMeal
                ? "✅ Đã giữ nguyên trạng thái đăng ký hiện tại (trưa Chủ Nhật mặc định Không ăn)!"
                : "✅ Đã xác nhận trạng thái ăn cơm (Mặc định đúng giờ)!";
            this.showToast(msg, "success");
        } else if (localRes.changedItems.length > 0) {
            this.renderEarlyMealPushNotifications();
            this.showToast(`✅ Đã lưu đăng ký (${localRes.changedItems.length} bữa ăn)!`, "success");
        }
        return;
    }

    if (localRes.changedItems.length === 0) {
        this.clearMealSyncErrorAlert();
        this.renderMealRegister(dateStr);
        if (localRes.errors.length > 0) {
            this.showToast(localRes.errors.join("<br>"), "warning");
        } else {
            const isMemberSundayNoMeal = isSundayDateString(dateStr) && normalizeMemberRole(member.role) !== CONFIG.ROLES.PRIEST;
            const msg = isMemberSundayNoMeal
                ? "✅ Đã giữ nguyên trạng thái đăng ký hiện tại (trưa Chủ Nhật mặc định Không ăn)!"
                : "✅ Đã xác nhận trạng thái ăn cơm (Mặc định đúng giờ)!";
            this.showToast(msg, "success");
        }
        return;
    }

    // 2. Bắt buộc gửi lên Firebase thành công trước khi xác nhận trên giao diện
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = "⏳ Đang gửi lên hệ thống...";
    }

    try {
        const cloudRes = await DB.saveRegistrationItemsToCloud(localRes.changedItems, { queueOnFailure: false });

        if (cloudRes.synced) {
            if (localRes.nextAllRegistrations) {
                DB.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, localRes.nextAllRegistrations);
            }
            this.clearMealSyncErrorAlert();
            this.renderMealRegister(dateStr);
            this.renderEarlyMealPushNotifications();
            if (localRes.errors.length > 0) {
                this.showToast(localRes.errors.join("<br>"), "warning");
            }
            this.showToast(`✅ Đã lưu và đồng bộ lên hệ thống (${localRes.changedItems.length} bữa ăn)!`, "success");
        } else if (cloudRes.reason === "resource-exhausted") {
            const errMsg = "❌ Máy chủ Firebase đã hết hạn mức miễn phí hôm nay! Đăng ký CHƯA được lưu lên hệ thống chung.";
            this.showMealSyncErrorAlert(errMsg);
            this.showToast(errMsg, "danger");
        } else if (cloudRes.reason === "permission-denied") {
            const errMsg = "❌ Máy chủ Firebase từ chối lưu vì theo giờ chuẩn máy chủ đã quá hạn khóa đổi trạng thái bữa ăn!";
            this.showMealSyncErrorAlert(errMsg);
            this.showToast(errMsg, "danger");
        } else {
            const errMsg = "❌ Mất kết nối mạng hoặc không gửi được lên máy chủ! Trạng thái bạn vừa chọn CHƯA ĐƯỢC LƯU. Vui lòng bật 4G/Wi-Fi ổn định và bấm «💾 XÁC NHẬN ĐĂNG KÝ» lại trước giờ khóa!";
            this.showMealSyncErrorAlert(errMsg);
            this.showToast(errMsg, "danger");
        }
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = originalBtnHtml || "💾 XÁC NHẬN ĐĂNG KÝ";
        }
    }
},

// ==========================================
// 4. MÀN HÌNH LỊCH SỬ THÀNH VIÊN
// ==========================================
escapeHtml(value) {
    return String(value == null ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
},

formatIsoDateToVi(isoStr) {
    const clean = String(isoStr || "").trim();
    const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return "";
    return `${match[3]}/${match[2]}/${match[1]}`;
},

initDateInputsViFormat() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function" || typeof document.createElement !== "function") {
        return;
    }

    const inputs = document.querySelectorAll('input[type="date"]');
    if (!inputs || inputs.length === 0) return;

    const nativeValueDesc = typeof HTMLInputElement !== "undefined"
        ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
        : null;

    inputs.forEach(input => {
        if (!input || !input.parentNode || (input.dataset && input.dataset.dateViInit === "1")) return;
        if (input.dataset) input.dataset.dateViInit = "1";

        const wrap = document.createElement("span");
        const inInputGroup = Boolean(input.parentNode.classList && input.parentNode.classList.contains("input-group"));
        wrap.className = inInputGroup ? "date-vi-wrap date-vi-in-group" : "date-vi-wrap";

        input.parentNode.insertBefore(wrap, input);
        wrap.appendChild(input);

        if (input.classList) {
            input.classList.add("date-vi-native");
        }

        const overlay = document.createElement("span");
        const isCentered = Boolean(input.classList && input.classList.contains("text-center"));
        const isBold = Boolean(input.classList && input.classList.contains("fw-bold"));
        const isFs6 = Boolean(input.classList && input.classList.contains("fs-6"));
        overlay.className = `date-vi-overlay${isCentered ? " is-centered" : ""}${isBold ? " fw-bold" : ""}${isFs6 ? " fs-6" : ""}`;

        const textSpan = document.createElement("span");
        const iconSpan = document.createElement("span");
        iconSpan.className = "date-vi-icon";
        iconSpan.textContent = "📅";

        overlay.appendChild(textSpan);
        overlay.appendChild(iconSpan);
        wrap.appendChild(overlay);

        const syncOverlay = () => {
            const rawVal = nativeValueDesc && nativeValueDesc.get
                ? nativeValueDesc.get.call(input)
                : input.value;
            const formatted = this.formatIsoDateToVi(rawVal);
            if (formatted) {
                textSpan.textContent = formatted;
                overlay.classList.remove("is-empty");
            } else {
                textSpan.textContent = "dd/mm/yyyy";
                overlay.classList.add("is-empty");
            }
        };

        if (nativeValueDesc && nativeValueDesc.get && nativeValueDesc.set) {
            Object.defineProperty(input, "value", {
                configurable: true,
                enumerable: true,
                get() {
                    return nativeValueDesc.get.call(this);
                },
                set(v) {
                    nativeValueDesc.set.call(this, v);
                    syncOverlay();
                }
            });
        }

        input.addEventListener("input", syncOverlay);
        input.addEventListener("change", syncOverlay);
        input.addEventListener("click", () => {
            if (typeof input.showPicker === "function") {
                try {
                    input.showPicker();
                } catch (_) {}
            }
        });

        syncOverlay();
    });
},

renderMealHistory() {
    const member = AuthService.getCurrentMember();
    if (!member) return;

    if (typeof DB !== "undefined" && DB.isCloudReady) {
        DB.ensureMemberRegistrationsLoaded(member.id);
    }

    const filterDate = document.getElementById("historyFilterDate").value || null;
    const histories = MealService.getMemberHistory(member.id, filterDate);

    const tbody = document.getElementById("memberHistoryTableBody");
    if (histories.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-muted py-4">Chưa có lịch sử đăng ký nào.</td></tr>`;
        return;
    }

    tbody.innerHTML = histories.map((item, index) => {
        const isAfterMeal = Number(item.status) === CONFIG.MEAL_STATUS.AFTER_MEAL.id;
        const afterMealBadge = isAfterMeal
            ? (item.afterMealConfirmed
                ? `<span class="badge bg-success ms-1">✅ Đã ăn</span>`
                : `<span class="badge bg-danger ms-1">⏳ Chưa ăn</span>`)
            : "";
        let afterMealAction = "";
        if (isAfterMeal && member.isActive) {
            const confirmTimeCheck = MealService.canConfirmAfterMeal(item.mealDate, item.mealType);
            if (!item.afterMealConfirmed && !confirmTimeCheck.allowed) {
                afterMealAction = `<div class="mt-1">
                        <button type="button"
                            class="btn btn-sm btn-outline-secondary py-0 px-2"
                            style="font-size: 0.75rem;" disabled>
                            🔒 Sau ${item.mealInfo.mealTime} mới đánh Đã ăn
                        </button>
                   </div>`;
            } else {
                afterMealAction = `<div class="mt-1">
                        <button type="button"
                            class="btn btn-sm ${item.afterMealConfirmed ? "btn-outline-secondary" : "btn-outline-success"} py-0 px-2"
                            style="font-size: 0.75rem;"
                            onclick="App.handleConfirmAfterMeal('${item.mealDate}', ${item.mealType}, ${!item.afterMealConfirmed})">
                            ${item.afterMealConfirmed ? "⏳ Đổi Chưa ăn" : "✅ Chọn Đã ăn"}
                        </button>
                   </div>`;
            }
        }

        const isSkippedBadge = item.isSkippedMeal
            ? `<span class="badge bg-danger ms-1">🚫 Bỏ cơm</span>`
            : "";
        const afterMealMetaHtml = (isAfterMeal && item.afterMealConfirmed)
            ? `<div class="small text-success mt-1">🍽️ Đã ăn${item.afterMealConfirmedAt ? ` lúc ${TimeSimulator.formatDateTimeDisplay(item.afterMealConfirmedAt)}` : ""}${item.afterMealConfirmedBy ? ` • Bởi: <strong>${this.escapeHtml(item.afterMealConfirmedBy)}</strong>` : ""}</div>`
            : "";
        const skipNoteHtml = item.skipReportNote
            ? `<div class="small text-danger fw-semibold mt-1">🚫 ${this.escapeHtml(item.skipReportNote)}</div>`
            : "";
        return `
            <tr>
                <td>${index + 1}</td>
                <td><strong>${TimeSimulator.formatDateTimeDisplay(new Date(item.mealDate + "T00:00:00")).split(" ")[0]}</strong></td>
                <td><span class="badge ${item.mealInfo.badgeClass}">${item.mealInfo.name}</span></td>
                <td>
                    <span class="badge ${item.statusInfo.badgeClass}">${item.statusInfo.name}</span>${afterMealBadge}${isSkippedBadge}
                    ${afterMealMetaHtml}
                    ${afterMealAction}
                    ${skipNoteHtml}
                </td>
                <td>
                    <span class="fw-medium">${this.escapeHtml(item.registeredBy || member.fullName || "Thành viên")}</span>
                    ${item.isOverride
                        ? `<span class="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle ms-1">Admin đăng ký thay</span>`
                        : `<span class="badge bg-light text-secondary border ms-1">Tự đăng ký</span>`}
                </td>
                <td class="small text-muted">${TimeSimulator.formatDateTimeDisplay(item.registeredAt) || "Tự động ghi nhận"}</td>
            </tr>
        `;
    }).join("");
},

// ==========================================
// 5. XỬ LÝ XÁC NHẬN ĂN SAU CHO ADMIN
// ==========================================
async handleAdminConfirmAfterMeal(memberId, dateStr, mealType, hasEaten) {
    if (!AuthService.isAdmin()) {
        this.showToast("Chỉ tài khoản Admin mới có quyền xác nhận ăn sau hộ thành viên!", "danger");
        return;
    }

    const currentUser = AuthService.getCurrentUser();
    const actorName = currentUser ? (currentUser.fullName || currentUser.userName) : "Quản Trị Viên";
    const res = AdminService.confirmAfterMealForMember(memberId, dateStr, mealType, hasEaten, actorName);

    if (!res.success) {
        this.showToast(res.message, "danger");
        return;
    }

    if (this.currentView === "admin-stats") {
        this.renderAdminStats(this.activeAdminDate || dateStr);
    } else if (this.currentView === "admin-reminders") {
        this.renderAdminReminders(this.activeAdminReminderDate || dateStr, this.activeAdminReminderMealType);
    }

    if (!res.changed) {
        this.showToast(res.message, "info");
        return;
    }

    const cloudRes = await DB.saveRegistrationItemsToCloud([res.record]);
    if (cloudRes && cloudRes.synced) {
        this.showToast(res.message, hasEaten ? "success" : "warning");
    } else {
        this.showToast(`${res.message} (Đã lưu tạm trên máy, đang chờ đồng bộ)`, "warning");
    }
},

// ==========================================
// 6. MÀN HÌNH ĐĂNG KÝ CƠM THAY (ADMIN OVERRIDE)
// ==========================================
renderAdminOverride() {
    this.syncMealTypeSelectLabels();
    const selectMember = document.getElementById("overrideMemberSelect");
    const activeMembers = MemberService.getActiveMembers();

    selectMember.innerHTML = `
            <option value="">-- Chọn thành viên --</option>
            ${activeMembers.map(m => `<option value="${m.id}">[${this.escapeHtml(m.roleInfo ? m.roleInfo.label : m.role)}] ${this.escapeHtml(m.fullName)}</option>`).join("")}
        `;

    const dateInput = document.getElementById("overrideDate");
    dateInput.value = this.activeAdminDate || TimeSimulator.getTodayString();

    document.getElementById("overrideReason").value = "";
},

submitAdminOverride() {
    const memberId = document.getElementById("overrideMemberSelect").value;
    const dateStr = document.getElementById("overrideDate").value;
    const mealType = document.getElementById("overrideMealType").value;
    const newStatus = document.getElementById("overrideStatus").value;
    const reason = document.getElementById("overrideReason").value;

    const currentUser = AuthService.getCurrentUser();

    const result = AdminService.overrideRegistration({
        memberId,
        dateStr,
        mealType,
        newStatus,
        reason,
        actorName: currentUser ? (currentUser.fullName || currentUser.userName) : "Admin",
        actorUserId: currentUser ? currentUser.id : "admin"
    });

    if (result.success) {
        this.showToast(result.message, "success");
        this.activeAdminDate = dateStr;
        window.location.hash = "#admin-stats";
    } else {
        this.showToast(result.message, "danger");
    }
},

// ==========================================
// 7. MÀN HÌNH LỊCH SỬ THAY ĐỔI (AUDIT LOG)
// ==========================================
renderAdminHistory(dateStr) {
    this.updateCloudMeasureButtonsState();
    if (typeof DB !== "undefined" && DB.isCloudReady && !DB._cloudMeasureLockSynced && typeof DB.syncCloudMeasureLockFromCloud === "function") {
        DB.syncCloudMeasureLockFromCloud().then(() => this.updateCloudMeasureButtonsState());
    }
    const targetDate = dateStr || this.activeAdminDate || TimeSimulator.getTodayString();
    document.getElementById("adminHistoryDate").value = targetDate;

    const noteEl = document.getElementById("adminHistoryRetentionNote");
    if (noteEl && typeof DB !== "undefined" && typeof DB.getHistoryRetentionCutoffDate === "function") {
        const cutoff = DB.getHistoryRetentionCutoffDate(1);
        const parts = cutoff.split("-");
        const cutoffDisplay = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : cutoff;
        noteEl.textContent = `Tự động dọn (1 lần/ngày khi Admin mở) các bản ghi cũ hơn 1 tháng (trước ngày ${cutoffDisplay}).`;
    }

    if (typeof DB !== "undefined" && DB.isCloudReady) {
        DB.ensureDateHistoriesLoaded(targetDate);
    }

    const histories = AdminService.getHistories(targetDate);
    const tbody = document.getElementById("adminHistoryTableBody");

    if (histories.length === 0) {
        tbody.innerHTML = `<tr><td colspan="8" class="text-muted py-4">Không có bản ghi can thiệp nào trong ngày ${targetDate}.</td></tr>`;
        return;
    }

    tbody.innerHTML = histories.map((h, index) => {
        const defaultOldStatus = getDefaultMealStatus(h.mealDate, h.mealType, h.memberRole);
        const hasOldStatus = h.oldStatusInfo && h.oldStatus !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id;
        return `
            <tr>
                <td>${index + 1}</td>
                <td class="text-start fw-bold">${this.escapeHtml(h.memberName)}</td>
                <td><span class="badge ${h.mealInfo.badgeClass}">${h.mealInfo.name}</span></td>
                <td>${hasOldStatus ? `<span class="badge ${h.oldStatusInfo.badgeClass}">${h.oldStatusInfo.name}</span>` : `<span class="badge ${defaultOldStatus.badgeClass}">${defaultOldStatus.name} (Mặc định)</span>`}</td>
                <td>➡️ <span class="badge ${h.newStatusInfo.badgeClass}">${h.newStatusInfo.name}</span></td>
                <td class="fw-bold">${this.escapeHtml(h.actorName)}</td>
                <td class="small text-muted">${TimeSimulator.formatDateTimeDisplay(h.actionAt)}</td>
                <td class="small text-start">${this.escapeHtml(h.reason)}</td>
            </tr>
        `;
    }).join("");
},

async handleCleanupOldHistory(btnEl) {
    if (!AuthService.isAdmin()) {
        this.showToast("Chỉ tài khoản Admin mới có quyền dọn lịch sử cũ!", "danger");
        return;
    }

    const cutoff = DB.getHistoryRetentionCutoffDate(1);
    const parts = cutoff.split("-");
    const cutoffDisplay = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : cutoff;

    if (!confirm(`Xác nhận dọn dẹp toàn bộ lịch sử đăng ký cơm, nhật ký can thiệp và tin nhắn/ảnh trò chuyện cũ hơn 1 tháng (trước ngày ${cutoffDisplay})?\n\nDữ liệu từ ngày ${cutoffDisplay} trở về sau vẫn được giữ nguyên.`)) {
        return;
    }

    const originalHtml = btnEl ? btnEl.innerHTML : "";
    if (btnEl) {
        btnEl.disabled = true;
        btnEl.innerHTML = "⏳ Đang dọn dữ liệu cũ...";
    }

    try {
        const res = await DB.cleanupOldHistoryData(1);
        if (!res.success) {
            this.showToast(res.message || "Không thể dọn dữ liệu cũ lúc này!", "danger");
            return;
        }

        if (res.totalDeleted === 0) {
            this.showToast(`ℹ️ Không có dữ liệu nào cũ hơn 1 tháng (trước ngày ${cutoffDisplay}) cần xóa.`, "info");
        } else {
            this.showToast(
                `✅ Đã xóa ${res.deletedRegistrations} bản ghi đăng ký cơm, ${res.deletedHistories} log can thiệp và ${res.deletedChatMessages || 0} tin nhắn/ảnh trò chuyện cũ hơn 1 tháng (trước ${cutoffDisplay})!`,
                "success"
            );
            this.refreshCurrentView();
        }
    } finally {
        if (btnEl) {
            btnEl.disabled = false;
            btnEl.innerHTML = originalHtml || "🧹 Dọn Lịch Sử Cũ (&gt; 1 Tháng)";
        }
    }
},

formatStorageBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
},

updateCloudMeasureButtonsState() {
    if (typeof document === "undefined" || typeof DB === "undefined" || typeof DB.getCloudMeasureCooldownState !== "function") return;
    const state = DB.getCloudMeasureCooldownState();
    const btns = document.querySelectorAll(".admin-measure-cloud-btn");
    btns.forEach(btn => {
        const defaultLabel = btn.getAttribute("data-default-label") || "📊 Đo dung lượng Cloud";
        if (state.locked) {
            btn.disabled = true;
            btn.classList.remove("btn-outline-primary");
            btn.classList.add("btn-outline-secondary");
            btn.innerHTML = `🔒 Khóa đo Cloud (còn ${state.remainingLabel})`;
            btn.title = `Nút đo dung lượng đang tạm khóa 3 ngày để tránh đầy băng thông. Mở khóa lại vào lúc ${state.unlockDisplay}`;
        } else {
            btn.disabled = false;
            btn.classList.remove("btn-outline-secondary");
            btn.classList.add("btn-outline-primary");
            btn.innerHTML = defaultLabel;
            btn.title = "Đo tổng dung lượng lưu trữ & băng thông thực tế trên Firebase Cloud (tối đa 1 lần / 3 ngày)";
        }
    });
},

async handleMeasureCloudStorage(btnEl) {
    if (!AuthService.isAdmin()) return;
    if (typeof DB === "undefined" || typeof DB.measureCloudStorageUsage !== "function") return;

    if (typeof DB.getCloudMeasureCooldownState === "function") {
        const preCheck = DB.getCloudMeasureCooldownState();
        if (preCheck.locked) {
            this.updateCloudMeasureButtonsState();
            this.showToast(
                `🔒 Nút đo dung lượng đang tạm khóa 3 ngày để hạn chế bấm nhiều lần làm đầy băng thông! Vui lòng đợi thêm <b>${preCheck.remainingLabel}</b> (mở khóa lúc <b>${preCheck.unlockDisplay}</b>).`,
                "warning"
            );
            return;
        }
    }

    const allBtns = typeof document !== "undefined" ? Array.from(document.querySelectorAll(".admin-measure-cloud-btn")) : [];
    if (btnEl && !allBtns.includes(btnEl)) allBtns.push(btnEl);
    allBtns.forEach(b => {
        b.disabled = true;
        b.innerHTML = "⏳ Đang đo...";
    });

    try {
        const res = await DB.measureCloudStorageUsage({ enforceCooldown: true });
        if (!res.success) {
            this.showToast(res.message || "Không thể đo dung lượng lúc này!", res.locked ? "warning" : "danger");
            return;
        }

        const totalMb = (res.totalBytes / (1024 * 1024)).toFixed(2);
        const pct = Math.min(100, (res.totalBytes / res.quotaBytes) * 100);
        const pctDisplay = pct < 0.01 && res.totalBytes > 0 ? "< 0.01" : pct.toFixed(2);
        const barWidth = Math.max(pct, res.totalBytes > 0 ? 1 : 0);
        const b = res.breakdown;
        const bw = res.bandwidth || null;

        let bandwidthHtml = "";
        if (bw) {
            const devStats = bw.deviceMonthStats || { month: "", totalBytes: 0, chatBytes: 0, otherBytes: 0 };
            const monthParts = String(devStats.month || "").split("-");
            const monthLabel = monthParts.length === 2 ? `${monthParts[1]}/${monthParts[0]}` : "tháng này";
            const estMb = (bw.estTotalCommunityBytes / (1024 * 1024)).toFixed(2);
            const bwPct = Math.min(100, (bw.estTotalCommunityBytes / bw.quotaBytes) * 100);
            const bwPctDisplay = bwPct < 0.01 && bw.estTotalCommunityBytes > 0 ? "< 0.01" : bwPct.toFixed(2);
            const bwBarWidth = Math.max(bwPct, bw.estTotalCommunityBytes > 0 ? 1 : 0);

            bandwidthHtml = `
                <div class="p-3 rounded border bg-light mb-3">
                    <div class="d-flex justify-content-between align-items-end mb-2">
                        <div>
                            <div class="small text-muted fw-bold text-uppercase">📡 Băng thông tải ra ước tính cả cộng đoàn (Tháng ${monthLabel})</div>
                            <div class="fs-4 fw-bold text-info-emphasis">${this.formatStorageBytes(bw.estTotalCommunityBytes)} <span class="fs-6 text-muted fw-normal">/ 10.240 MB (10 GiB/tháng)</span></div>
                        </div>
                        <span class="badge bg-info text-dark fs-6">${bwPctDisplay}% (${estMb} MB)</span>
                    </div>
                    <div class="progress mb-2" style="height: 12px;">
                        <div class="progress-bar ${bwPct > 80 ? "bg-danger" : (bwPct > 50 ? "bg-warning" : "bg-info")}" role="progressbar" style="width: ${bwBarWidth}%;"></div>
                    </div>
                    <div class="row g-2 small">
                        <div class="col-md-6">
                            <div class="p-2 bg-white rounded border">
                                <div class="text-muted">💻 Đã tải về máy này (tháng ${monthLabel}):</div>
                                <div class="fw-bold text-dark">${this.formatStorageBytes(devStats.totalBytes)} <span class="text-muted fw-normal">(Chat/ảnh: ${this.formatStorageBytes(devStats.chatBytes)})</span></div>
                                ${res.scanDownloadBytes > 0 ? `<div class="text-muted">Riêng lần bấm đo này tải: <strong>${this.formatStorageBytes(res.scanDownloadBytes)}</strong></div>` : ""}
                            </div>
                        </div>
                        <div class="col-md-6">
                            <div class="p-2 bg-white rounded border">
                                <div class="text-muted">👥 Ước tính chia theo ${bw.activeParticipants.total} tài khoản (${bw.daysInMonthSoFar} ngày):</div>
                                <div class="fw-bold text-dark">Chat/ảnh nhóm: ~${this.formatStorageBytes(bw.estChatCommunityBytes)}</div>
                                <div class="fw-bold text-dark">Đồng bộ cơm hằng ngày: ~${this.formatStorageBytes(bw.estMealCommunityBytes)}</div>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        }

        const sourceBadge = res.source === "cloud"
            ? '<span class="badge bg-success">☁️ Đã đo trực tiếp từ Cloud Firestore</span>'
            : '<span class="badge bg-warning text-dark">💾 Đang đo từ LocalStorage (Chưa nối Cloud)</span>';

        const modalBody = document.getElementById("cloudStorageModalBody");
        if (modalBody) {
            modalBody.innerHTML = `
                <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                    ${sourceBadge}
                    <span class="small text-muted">Đã quét <strong>${res.totalDocs}</strong> tài liệu (~${res.totalDocs} lượt đọc cho lần kiểm tra này)</span>
                </div>

                <div class="p-3 rounded border bg-light mb-3">
                    <div class="d-flex justify-content-between align-items-end mb-2">
                        <div>
                            <div class="small text-muted fw-bold text-uppercase">📦 Tổng dung lượng lưu trữ đang sử dụng</div>
                            <div class="fs-3 fw-bold text-primary">${this.formatStorageBytes(res.totalBytes)} <span class="fs-6 text-muted fw-normal">/ 1.024 MB (1 GiB)</span></div>
                        </div>
                        <span class="badge bg-primary fs-6">${pctDisplay}% (${totalMb} MB)</span>
                    </div>
                    <div class="progress" style="height: 14px;">
                        <div class="progress-bar ${pct > 80 ? "bg-danger" : (pct > 50 ? "bg-warning" : "bg-success")}" role="progressbar" style="width: ${barWidth}%;"></div>
                    </div>
                    <div class="small text-muted mt-2">
                        Còn trống khoảng <strong>${(1024 - parseFloat(totalMb)).toFixed(2)} MB</strong> trên gói Firebase Spark miễn phí.
                    </div>
                </div>

                ${bandwidthHtml}

                <div class="table-responsive mb-3">
                    <table class="table table-bordered table-sm align-middle mb-0">
                        <thead class="table-light">
                            <tr>
                                <th>Loại dữ liệu</th>
                                <th class="text-center">Số lượng</th>
                                <th class="text-end">Dung lượng ước tính</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr>
                                <td>💬 Trò chuyện 3 nhóm (kèm <strong>${b.chat.imageCount}</strong> hình ảnh ~${this.formatStorageBytes(b.chat.imageBytes)})</td>
                                <td class="text-center fw-bold">${b.chat.count} tin</td>
                                <td class="text-end fw-bold text-primary">${this.formatStorageBytes(b.chat.bytes)}</td>
                            </tr>
                            <tr>
                                <td>🍽️ Danh sách đăng ký cơm</td>
                                <td class="text-center fw-bold">${b.registrations.count} lượt</td>
                                <td class="text-end fw-bold">${this.formatStorageBytes(b.registrations.bytes)}</td>
                            </tr>
                            <tr>
                                <td>🕒 Nhật ký can thiệp Admin</td>
                                <td class="text-center fw-bold">${b.histories.count} log</td>
                                <td class="text-end fw-bold">${this.formatStorageBytes(b.histories.bytes)}</td>
                            </tr>
                            <tr>
                                <td>👥 Thành viên, Tài khoản & Cấu hình</td>
                                <td class="text-center fw-bold">${b.accountsAndConfig.count} bản ghi</td>
                                <td class="text-end fw-bold">${this.formatStorageBytes(b.accountsAndConfig.bytes)}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>

                <div class="small text-muted">
                    💾 Bộ nhớ tạm trên trình duyệt máy này: <strong>${this.formatStorageBytes(res.localBytes)}</strong> / ~5 MB.<br>
                    ${res.cooldown && res.cooldown.locked ? `🔒 Nút đo dung lượng vừa được khóa <strong>3 ngày</strong> để tránh bấm nhiều lần làm tốn băng thông (mở khóa lại lúc <strong>${res.cooldown.unlockDisplay}</strong>).<br>` : ""}
                    ℹ️ Dung lượng là kích thước dữ liệu & metadata tài liệu (chưa tính index hệ thống của Google); băng thông trên máy này được đo từ dữ liệu tải thực tế, còn số cộng đoàn là mức ước tính theo số thành viên.
                </div>
            `;
        }

        const modalEl = document.getElementById("cloudStorageModal");
        if (modalEl && typeof bootstrap !== "undefined" && bootstrap.Modal) {
            bootstrap.Modal.getOrCreateInstance(modalEl).show();
        }
    } finally {
        this.updateCloudMeasureButtonsState();
    }
},

// ==========================================
// 7B. THỐNG KÊ TRUY CẬP & THIẾT BỊ (CLOUDFLARE WORKER)
// ==========================================
activeVisitDays: 7,

async openVisitAnalyticsModal(days = 7) {
    if (!AuthService.isAdmin()) {
        this.showToast("Chỉ Admin mới có quyền xem thống kê truy cập.", "warning");
        return;
    }
    this.activeVisitDays = days;
    const modalEl = document.getElementById("visitAnalyticsModal");
    if (modalEl && typeof bootstrap !== "undefined" && bootstrap.Modal) {
        bootstrap.Modal.getOrCreateInstance(modalEl).show();
    }
    await this.loadVisitAnalytics(days);
},

async loadVisitAnalytics(days = 7) {
    this.activeVisitDays = Math.max(1, Math.min(30, Number(days) || 7));
    document.querySelectorAll(".visit-range-btn").forEach(btn => {
        const d = Number(btn.getAttribute("data-days"));
        if (d === this.activeVisitDays) {
            btn.classList.remove("btn-outline-success");
            btn.classList.add("btn-success");
        } else {
            btn.classList.remove("btn-success");
            btn.classList.add("btn-outline-success");
        }
    });

    const bodyEl = document.getElementById("visitAnalyticsModalBody");
    if (!bodyEl) return;

    if (typeof AnalyticsService === "undefined") {
        bodyEl.innerHTML = `<div class="alert alert-danger mb-0">Không tìm thấy AnalyticsService. Hãy tải lại trang (Ctrl + F5).</div>`;
        return;
    }

    bodyEl.innerHTML = `
        <div class="text-center py-5 text-muted">
            <div class="spinner-border text-success mb-2" role="status"></div>
            <div>Đang tải dữ liệu truy cập từ Cloudflare Worker...</div>
        </div>
    `;

    try {
        const data = await AnalyticsService.fetchStats(this.activeVisitDays);
        if (!data || !data.ok) {
            bodyEl.innerHTML = `
                <div class="alert alert-warning mb-0">
                    <div class="fw-bold mb-1">⚠️ Không thể lấy dữ liệu thống kê từ Cloudflare</div>
                    <div class="small">${this.escapeHtml((data && data.error) || "Lỗi không xác định")}</div>
                </div>
            `;
            return;
        }
        bodyEl.innerHTML = this.buildVisitAnalyticsHtml(data);
    } catch (e) {
        bodyEl.innerHTML = `
            <div class="alert alert-danger mb-0">
                Lỗi kết nối tới Cloudflare Worker: ${this.escapeHtml(e.message || String(e))}
            </div>
        `;
    }
},

buildVisitAnalyticsHtml(data) {
    const renderBadges = (obj, colorClass) => {
        const entries = Object.entries(obj || {}).sort((a, b) => Number(b[1]) - Number(a[1]));
        if (!entries.length) return `<span class="text-muted small">Chưa có dữ liệu</span>`;
        return entries.map(([k, v]) =>
            `<span class="badge ${colorClass} me-1 mb-1">${this.escapeHtml(k)}: <strong>${Number(v)}</strong></span>`
        ).join("");
    };

    const byType = data.byDeviceType || {};
    const mobileCount = Number(byType.Mobile || 0) + Number(byType.Tablet || 0);
    const desktopCount = Number(byType.Desktop || 0);

    const dailyRows = (data.daily || []).slice().reverse().map(d => {
        const max = Math.max(1, ...(data.daily || []).map(x => Number(x.total) || 0));
        const pct = Math.round(((Number(d.total) || 0) / max) * 100);
        const parts = String(d.date || "").split("-");
        const label = parts.length === 3 ? `${parts[2]}/${parts[1]}` : d.date;
        return `
            <div class="d-flex align-items-center gap-2 mb-1 small">
                <div class="text-muted fw-semibold" style="width: 48px;">${this.escapeHtml(label)}</div>
                <div class="progress flex-grow-1" style="height: 16px;">
                    <div class="progress-bar bg-success" role="progressbar" style="width: ${pct}%">${d.total ? d.total : ""}</div>
                </div>
                <div class="text-end text-muted" style="width: 82px;">${Number(d.total || 0)} lượt (${Number(d.uniqueDevices || 0)} TB)</div>
            </div>
        `;
    }).join("");

    const formatTimeVn = (ms) => {
        if (!ms) return "—";
        try {
            return new Date(Number(ms)).toLocaleString("vi-VN", {
                timeZone: "Asia/Ho_Chi_Minh",
                day: "2-digit",
                month: "2-digit",
                hour: "2-digit",
                minute: "2-digit"
            });
        } catch (e) {
            return "—";
        }
    };

    const recentRows = (data.recent || []).map(r => {
        const specsParts = [];
        if (r.cpuCores) specsParts.push(`${r.cpuCores} nhân CPU`);
        if (r.ramGb) specsParts.push(`~${r.ramGb} GB RAM`);
        if (r.network) specsParts.push(this.escapeHtml(r.network));
        const specsText = specsParts.length ? specsParts.join(" • ") : "Trình duyệt ẩn cấu hình";

        const userHtml = r.user && r.user.name
            ? `<div class="fw-bold text-success">${this.escapeHtml(r.user.name)}</div><div class="small text-muted">${this.escapeHtml(r.user.role || "")}</div>`
            : `<span class="badge bg-light text-secondary border">Khách</span>`;

        const typeIcon = r.deviceType === "Mobile" ? "📱" : (r.deviceType === "Tablet" ? "📲" : "💻");
        const pwaBadge = r.isPwa ? ` <span class="badge bg-info text-dark">PWA</span>` : "";
        const locParts = [r.city, r.country].filter(Boolean).map(x => this.escapeHtml(x)).join(", ");
        const locHtml = `${locParts || "—"}${r.colo ? `<div class="small text-muted">CF: ${this.escapeHtml(r.colo)}</div>` : ""}`;

        return `
            <tr>
                <td class="text-nowrap small">${this.escapeHtml(formatTimeVn(r.at))}</td>
                <td class="text-start">${userHtml}</td>
                <td class="text-start">
                    <div class="fw-bold">${typeIcon} ${this.escapeHtml(r.deviceName || "Thiết bị không rõ")}${pwaBadge}</div>
                    <div class="small text-muted">${this.escapeHtml(r.os || "")}${r.view ? ` • ${this.escapeHtml(r.view)}` : ""}</div>
                </td>
                <td class="text-start small">
                    <div>${this.escapeHtml(r.browser || "")}</div>
                    <div class="text-muted">${this.escapeHtml(r.screen || "")}</div>
                </td>
                <td class="text-start small">${specsText}</td>
                <td class="text-start small">${locHtml}</td>
            </tr>
        `;
    }).join("");

    return `
        <div class="row g-3 mb-4">
            <div class="col-6 col-md-3">
                <div class="card border-success bg-success bg-opacity-10 h-100">
                    <div class="card-body py-3 text-center">
                        <div class="small text-muted fw-semibold">Tổng lượt (${data.days} ngày)</div>
                        <div class="fs-3 fw-bold text-success">${Number(data.totalVisits || 0)}</div>
                    </div>
                </div>
            </div>
            <div class="col-6 col-md-3">
                <div class="card border-primary bg-primary bg-opacity-10 h-100">
                    <div class="card-body py-3 text-center">
                        <div class="small text-muted fw-semibold">Thiết bị duy nhất</div>
                        <div class="fs-3 fw-bold text-primary">${Number(data.uniqueDevices || 0)}</div>
                    </div>
                </div>
            </div>
            <div class="col-6 col-md-3">
                <div class="card border-warning bg-warning bg-opacity-10 h-100">
                    <div class="card-body py-3 text-center">
                        <div class="small text-muted fw-semibold">Hôm nay</div>
                        <div class="fs-3 fw-bold text-dark">${Number(data.todayVisits || 0)}</div>
                    </div>
                </div>
            </div>
            <div class="col-6 col-md-3">
                <div class="card border-info bg-info bg-opacity-10 h-100">
                    <div class="card-body py-3 text-center">
                        <div class="small text-muted fw-semibold">Điện thoại / Máy tính</div>
                        <div class="fs-4 fw-bold text-dark">📱 ${mobileCount} / 💻 ${desktopCount}</div>
                    </div>
                </div>
            </div>
        </div>

        <div class="row g-3 mb-4">
            <div class="col-lg-6">
                <div class="card h-100">
                    <div class="card-header bg-light fw-bold small">📊 Lượt truy cập theo ngày</div>
                    <div class="card-body py-2">${dailyRows || `<span class="text-muted small">Chưa có dữ liệu</span>`}</div>
                </div>
            </div>
            <div class="col-lg-6">
                <div class="card h-100">
                    <div class="card-header bg-light fw-bold small">🧩 Phân loại thiết bị, hệ điều hành &amp; trình duyệt</div>
                    <div class="card-body small">
                        <div class="mb-2"><strong>Hệ điều hành:</strong> ${renderBadges(data.byOS, "bg-primary")}</div>
                        <div class="mb-2"><strong>Trình duyệt:</strong> ${renderBadges(data.byBrowser, "bg-success")}</div>
                        <div><strong>Trang xem nhiều:</strong> ${renderBadges(data.byView, "bg-secondary")}</div>
                    </div>
                </div>
            </div>
        </div>

        <div class="card">
            <div class="card-header bg-light fw-bold small d-flex justify-content-between align-items-center">
                <span>🖥️ Chi tiết thiết bị &amp; cấu hình máy gần đây</span>
                <span class="badge bg-secondary">${(data.recent || []).length} lượt gần nhất</span>
            </div>
            <div class="table-responsive" style="max-height: 360px;">
                <table class="table table-sm table-hover align-middle mb-0 text-center">
                    <thead class="table-light sticky-top">
                        <tr>
                            <th>Thời gian</th>
                            <th class="text-start">Người dùng</th>
                            <th class="text-start">Thiết bị &amp; OS</th>
                            <th class="text-start">Trình duyệt / Màn hình</th>
                            <th class="text-start">Cấu hình máy</th>
                            <th class="text-start">Vị trí (CF)</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${recentRows || `<tr><td colspan="6" class="text-muted py-4">Chưa có lượt truy cập nào trong khoảng thời gian này.</td></tr>`}
                    </tbody>
                </table>
            </div>
        </div>

        <div class="small text-muted mt-3">
            ℹ️ Tên model máy chính xác và RAM/CPU chỉ được trình duyệt Chromium (Chrome, Edge, Android) cung cấp; iPhone/Safari ẩn model cụ thể và RAM vì lý do bảo mật.
        </div>
    `;
},

async handleClearOldVisitLogs(btnEl) {
    if (!AuthService.isAdmin()) return;
    const ok = confirm("Bạn có chắc muốn xóa toàn bộ log truy cập cũ hơn 30 ngày trên Cloudflare KV không?");
    if (!ok) return;

    const origText = btnEl ? btnEl.innerHTML : "";
    if (btnEl) {
        btnEl.disabled = true;
        btnEl.innerHTML = "⏳ Đang dọn...";
    }
    try {
        const res = await AnalyticsService.clearOldStats(30);
        if (res && res.ok) {
            this.showToast(`Đã xóa ${res.deleted || 0} ngày log truy cập cũ (> 30 ngày).`, "success");
            await this.loadVisitAnalytics(this.activeVisitDays || 7);
        } else {
            this.showToast((res && res.error) || "Không thể xóa log cũ.", "danger");
        }
    } finally {
        if (btnEl) {
            btnEl.disabled = false;
            btnEl.innerHTML = origText;
        }
    }
},

// ==========================================
// 8. MÀN HÌNH THỐNG KÊ (ADMIN STATS)
// ==========================================
buildRoleStatsTableHtml(stats, totalRowLabel, totalRowClass = "table-light") {
    const totalOnTime = stats.reduce((sum, s) => sum + s.onTimeCount, 0);
    const totalEarlyMeal = stats.reduce((sum, s) => sum + (s.earlyMealCount || 0), 0);
    const totalAfterMeal = stats.reduce((sum, s) => sum + s.afterMealCount, 0);
    const totalNoMeal = stats.reduce((sum, s) => sum + s.noMealCount, 0);
    const totalDayEating = stats.reduce((sum, s) => sum + s.totalEatingCount, 0);
    const totalRoleMembers = stats[0] ? stats[0].totalMembers : 0;

    let html = stats.map(s => `
        <tr>
            <td class="text-start fw-bold fs-6">
                ${s.mealInfo.id === 0 ? "🌅" : (s.mealInfo.id === 1 ? "☀️" : "🌇")} ${s.mealInfo.name}
                <div class="small text-muted fw-normal">Hạn chốt: ${s.mealInfo.deadline}</div>
            </td>
            <td class="fw-bold">${s.mealInfo.mealTime}</td>
            <td class="text-success fw-bold fs-6">${s.onTimeCount}</td>
            <td class="text-info fw-bold fs-6">${s.earlyMealCount || 0}</td>
            <td class="text-warning fw-bold fs-6">${s.afterMealCount}</td>
            <td class="text-secondary">${s.noMealCount}</td>
            <td class="table-primary text-primary fw-bold fs-5">${s.totalEatingCount}</td>
            <td class="fw-bold text-muted">${s.totalMembers}</td>
        </tr>
    `).join("");

    html += `
        <tr class="${totalRowClass} fw-bold border-top border-2 border-dark">
            <td class="text-start text-success fs-6">${totalRowLabel}</td>
            <td>-</td>
            <td class="text-success fs-6">${totalOnTime}</td>
            <td class="text-info fs-6">${totalEarlyMeal}</td>
            <td class="text-warning fs-6">${totalAfterMeal}</td>
            <td class="text-secondary">${totalNoMeal}</td>
            <td class="table-success text-success fw-bold fs-4">${totalDayEating}</td>
            <td class="text-dark">${totalRoleMembers}</td>
        </tr>
    `;

    return { html, totalDayEating, totalRoleMembers };
},

renderFullStatsDashboard({ targetDate, dateInputId, priestTbodyId, priestBadgeId, memberTbodyId, memberBadgeId, renderDetailFn }) {
    const dateInput = document.getElementById(dateInputId);
    if (dateInput) dateInput.value = targetDate;

    if (typeof DB !== "undefined" && DB.isCloudReady) {
        DB.ensureDateRegistrationsLoaded(targetDate);
    }

    const { priestStats, memberStats } = AdminService.getRoleStatisticsBundle(targetDate);

    // 1. Bảng thống kê riêng cho vai trò CHA/THẦY (Phía trên)
    const priestTbody = document.getElementById(priestTbodyId);
    const priestBadge = document.getElementById(priestBadgeId);
    if (priestTbody) {
        const resPriest = this.buildRoleStatsTableHtml(priestStats, "⭐️ TỔNG CỘNG (CHA/THẦY)");
        priestTbody.innerHTML = resPriest.html;
        if (priestBadge) {
            priestBadge.textContent = `${resPriest.totalDayEating} suất ăn (${resPriest.totalRoleMembers} Cha/Thầy)`;
        }
    }

    // 2. Bảng thống kê riêng cho vai trò DỰ TU (Phía dưới)
    const memberTbody = document.getElementById(memberTbodyId);
    const memberBadge = document.getElementById(memberBadgeId);
    if (memberTbody) {
        const resMember = this.buildRoleStatsTableHtml(memberStats, "⭐️ TỔNG CỘNG (DỰ TU)");
        memberTbody.innerHTML = resMember.html;
        if (memberBadge) {
            memberBadge.textContent = `${resMember.totalDayEating} suất ăn (${resMember.totalRoleMembers} Dự tu)`;
        }
    }

    // 3. Render bảng chi tiết danh sách thành viên đăng ký cơm
    this.prepareStatsMembersData(targetDate);
    if (typeof renderDetailFn === "function") {
        renderDetailFn();
    }
},

renderAdminStats(dateStr) {
    this.renderAdminMealsSkipAlert();
    const targetDate = dateStr || this.activeAdminDate || TimeSimulator.getTodayString();
    this.activeAdminDate = targetDate;
    this.renderFullStatsDashboard({
        targetDate,
        dateInputId: "adminStatsDate",
        priestTbodyId: "adminPriestStatsTableBody",
        priestBadgeId: "adminPriestTotalBadge",
        memberTbodyId: "adminStatsTableBody",
        memberBadgeId: "adminMemberTotalBadge",
        renderDetailFn: () => this.renderAdminStatsMembersTable()
    });
},

renderMemberStats(dateStr) {
    const targetDate = dateStr || this.activeMemberStatsDate || TimeSimulator.getTodayString();
    this.activeMemberStatsDate = targetDate;
    this.renderFullStatsDashboard({
        targetDate,
        dateInputId: "memberStatsDate",
        priestTbodyId: "memberStatsPriestTableBody",
        priestBadgeId: "memberStatsPriestTotalBadge",
        memberTbodyId: "memberStatsTableBody",
        memberBadgeId: "memberStatsMemberTotalBadge",
        renderDetailFn: () => this.renderMemberStatsMembersTable()
    });
},

handleExportStatsCsv(dateStr) {
    const targetDate = dateStr || document.getElementById("adminStatsDate")?.value || this.activeAdminDate || TimeSimulator.getTodayString();
    AdminService.exportStatisticsCsv(targetDate);
    this.showToast(`Đã xuất và tải về file Excel thống kê suất ăn ngày ${targetDate}!`, "success");
},

// ==========================================
// 8C. THỐNG KÊ CÔNG KHAI & MÃ QR VĨNH VIỄN
// (PUBLIC STATS & PERMANENT QR CODE)
// ==========================================
renderPublicStats(dateStr) {
    const targetDate = dateStr || this.activePublicStatsDate || TimeSimulator.getTodayString();
    this.activePublicStatsDate = targetDate;

    if (typeof DB !== "undefined" && DB.isCloudReady) {
        DB.ensureDateRegistrationsLoaded(targetDate);
    }

    const dateInput = document.getElementById("publicStatsDate");
    if (dateInput) dateInput.value = targetDate;

    // Định dạng ngày tiếng Việt hiển thị
    const dateLabel = document.getElementById("publicStatsDateLabel");
    if (dateLabel) {
        try {
            const parts = targetDate.split("-");
            const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
            const days = ["Chủ Nhật", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy"];
            dateLabel.textContent = `${days[d.getDay()]}, ${parts[2]}/${parts[1]}/${parts[0]}`;
        } catch (e) {
            dateLabel.textContent = targetDate;
        }
    }

    if (this.publicStatsSyncWaitTimer) {
        clearTimeout(this.publicStatsSyncWaitTimer);
        this.publicStatsSyncWaitTimer = null;
    }

    const syncState = (typeof DB !== "undefined" && typeof DB.getPublicStatsSyncState === "function")
        ? DB.getPublicStatsSyncState(targetDate)
        : { mode: "local", isLive: true, isSyncing: false, isOfflineOrError: false, hasCachedData: true, lastSyncText: null };

    if (syncState.isLive && syncState.mode === "live") {
        this.publicStatsStalePreviewAccepted = false;
    }

    const syncBadge = document.getElementById("publicStatsSyncBadge");
    const offlineNotice = document.getElementById("publicStatsOfflineNotice");
    const metricContainer = document.getElementById("publicStatsMetricCards");
    const summaryCard = document.getElementById("publicStatsSummaryCard");
    const tbody = document.getElementById("publicStatsTableBody");
    const eatingBadge = document.getElementById("publicTotalEatingBadge");

    const showDataContainers = syncState.isLive || (syncState.isOfflineOrError && this.publicStatsStalePreviewAccepted && syncState.hasCachedData);

    if (metricContainer && metricContainer.classList) metricContainer.classList.toggle("d-none", !showDataContainers);
    if (summaryCard && summaryCard.classList) summaryCard.classList.toggle("d-none", !showDataContainers);

    if (syncBadge) {
        if (syncState.mode === "local") {
            syncBadge.className = "badge bg-warning bg-opacity-25 text-dark border border-warning p-2";
            syncBadge.textContent = "💾 Chế độ cục bộ (LocalStorage)";
        } else if (syncState.isLive) {
            syncBadge.className = "badge bg-success bg-opacity-25 text-success border border-success p-2";
            const timeSuffix = syncState.lastSyncText ? ` | Cập nhật ${syncState.lastSyncText}` : "";
            syncBadge.textContent = `🟢 Trực tuyến${timeSuffix}`;
        } else if (syncState.isSyncing) {
            syncBadge.className = "badge bg-info bg-opacity-25 text-dark border border-info p-2";
            syncBadge.textContent = "⏳ Đang đồng bộ từ máy chủ...";
        } else if (this.publicStatsStalePreviewAccepted && syncState.hasCachedData) {
            syncBadge.className = "badge bg-warning text-dark border border-warning p-2";
            syncBadge.textContent = syncState.lastSyncText
                ? `⚠️ Bản lưu cũ (${syncState.lastSyncText})`
                : "⚠️ Đang xem bản lưu cũ";
        } else {
            syncBadge.className = "badge bg-danger bg-opacity-25 text-danger border border-danger p-2";
            syncBadge.textContent = "🔴 Mất kết nối mạng — Chưa thể đồng bộ";
        }
    }

    if (offlineNotice) {
        if (syncState.isLive) {
            if (offlineNotice.classList) offlineNotice.classList.add("d-none");
            offlineNotice.innerHTML = "";
        } else if (syncState.isSyncing) {
            if (offlineNotice.classList) offlineNotice.classList.remove("d-none");
            offlineNotice.innerHTML = `
                <div class="alert alert-info border-info shadow-sm mb-0 text-center py-4">
                    <div class="spinner-border spinner-border-sm text-info me-2" role="status"></div>
                    <strong>Đang kết nối máy chủ để lấy quân số suất ăn hiện tại...</strong>
                </div>
            `;
            this.publicStatsSyncWaitTimer = setTimeout(() => {
                if (this.currentView === "public-stats") {
                    this.renderPublicStats(this.activePublicStatsDate);
                }
            }, 4100);
        } else if (this.publicStatsStalePreviewAccepted && syncState.hasCachedData) {
            if (offlineNotice.classList) offlineNotice.classList.remove("d-none");
            const timeDesc = syncState.lastSyncText ? `lưu từ lúc <strong>${syncState.lastSyncText}</strong>` : "lưu tạm trước đây trên thiết bị";
            offlineNotice.innerHTML = `
                <div class="alert alert-warning border-danger shadow-sm mb-0 d-flex flex-wrap justify-content-between align-items-center gap-2">
                    <div>
                        <div class="fw-bold text-danger">⚠️ ĐANG XEM TẠM DỮ LIỆU CŨ — KHÔNG PHẢI SUẤT ĂN HIỆN TẠI</div>
                        <div class="small text-dark">Thiết bị hiện đang mất kết nối hoặc chưa đồng bộ được máy chủ. Số liệu bên dưới chỉ là bản ${timeDesc}.</div>
                    </div>
                    <div class="d-flex gap-2">
                        <button type="button" class="btn btn-sm btn-outline-danger fw-bold" onclick="App.disablePublicStatsStalePreview()">🙈 Ẩn lại</button>
                        <button type="button" class="btn btn-sm btn-primary fw-bold" onclick="App.retryPublicStatsSync()">🔄 Thử kết nối lại</button>
                    </div>
                </div>
            `;
        } else {
            if (offlineNotice.classList) offlineNotice.classList.remove("d-none");
            const lastSyncLine = syncState.lastSyncText
                ? `<div class="small text-muted mb-3">🕒 Lần đồng bộ có mạng gần nhất trên thiết bị này: <strong>${syncState.lastSyncText}</strong>.</div>`
                : `<div class="small text-muted mb-3">Thiết bị này chưa có dữ liệu đồng bộ từ trước.</div>`;
            const staleBtn = syncState.hasCachedData
                ? `<button type="button" class="btn btn-outline-secondary btn-sm" onclick="App.enablePublicStatsStalePreview()">👁️ Xem tạm dữ liệu cũ${syncState.lastSyncText ? ` (${syncState.lastSyncText})` : ""}</button>`
                : "";
            offlineNotice.innerHTML = `
                <div class="card border-danger shadow-sm">
                    <div class="card-body text-center py-4">
                        <h5 class="fw-bold text-danger mb-2">📵 KHÔNG CÓ KẾT NỐI MẠNG — TẠM ẨN SỐ LIỆU SUẤT ĂN</h5>
                        <p class="mb-2 text-dark">
                            Không thể tải quân số suất ăn ở thời điểm hiện tại. Hệ thống tạm ẩn bảng thống kê để tránh nhìn nhầm số liệu cũ từ lần có mạng trước đó.
                        </p>
                        ${lastSyncLine}
                        <div class="d-flex flex-wrap justify-content-center gap-2">
                            <button type="button" class="btn btn-primary fw-bold" onclick="App.retryPublicStatsSync()">🔄 Thử kết nối lại</button>
                            ${staleBtn}
                        </div>
                    </div>
                </div>
            `;
        }
    }

    if (!showDataContainers) {
        if (metricContainer) metricContainer.innerHTML = "";
        if (tbody) tbody.innerHTML = "";
        if (eatingBadge) eatingBadge.textContent = "Chưa có dữ liệu";
        return;
    }

    // Lấy dữ liệu thống kê dành riêng cho vai trò DỰ TU trên trang QR công khai
    const memberStats = AdminService.getStatistics(targetDate, CONFIG.ROLES.MEMBER);

    // Render 4 thẻ chỉ số nhanh dành riêng cho vai trò DỰ TU
    const totalMemberDayEating = memberStats.reduce((sum, s) => sum + s.totalEatingCount, 0);
    if (eatingBadge) {
        eatingBadge.textContent = `${totalMemberDayEating} suất ăn (Dự tu)`;
    }

    if (metricContainer) {
        const mealIcons = ["🌅", "☀️", "🌇"];
        const cardStyles = [
            { bg: "bg-warning bg-opacity-10", border: "border-warning", text: "text-dark" },
            { bg: "bg-primary bg-opacity-10", border: "border-primary", text: "text-primary" },
            { bg: "bg-info bg-opacity-10", border: "border-info", text: "text-dark" }
        ];

        let cardsHtml = `
            <div class="col-6 col-lg-3">
                <div class="card border-success border-2 shadow-sm h-100 bg-success bg-opacity-10">
                    <div class="card-body p-3 text-center">
                        <div class="text-muted small fw-bold text-uppercase mb-1">🍲 Tổng Suất Dự Tu</div>
                        <h2 class="fw-bold text-success display-6 mb-1">${totalMemberDayEating}</h2>
                        <span class="badge bg-success">Riêng Dự tu (3 bữa)</span>
                    </div>
                </div>
            </div>
        `;

        memberStats.forEach((s, idx) => {
            const style = cardStyles[idx] || cardStyles[0];
            cardsHtml += `
                <div class="col-6 col-lg-3">
                    <div class="card ${style.border} shadow-sm h-100 ${style.bg}">
                        <div class="card-body p-3 text-center">
                            <div class="text-muted small fw-bold text-uppercase mb-1">
                                ${mealIcons[idx]} ${s.mealInfo.name} (${s.mealInfo.mealTime})
                            </div>
                            <h2 class="fw-bold ${style.text} display-6 mb-1">${s.totalEatingCount}</h2>
                            <div class="small">
                                <span class="badge bg-success" title="Ăn đúng giờ">Đúng giờ: ${s.onTimeCount}</span>
                                <span class="badge bg-warning text-dark" title="Ăn sau">Ăn sau: ${s.afterMealCount}</span>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        });

        metricContainer.innerHTML = cardsHtml;
    }

    // 3. Render Bảng tổng hợp số lượng từng bữa dành riêng cho vai trò DỰ TU
    if (tbody) {
        const resMember = this.buildRoleStatsTableHtml(memberStats, "⭐️ TỔNG CỘNG (DỰ TU)");
        tbody.innerHTML = resMember.html;
    }
},

enablePublicStatsStalePreview() {
    this.publicStatsStalePreviewAccepted = true;
    this.renderPublicStats(this.activePublicStatsDate);
},

disablePublicStatsStalePreview() {
    this.publicStatsStalePreviewAccepted = false;
    this.renderPublicStats(this.activePublicStatsDate);
},

retryPublicStatsSync() {
    this.publicStatsStalePreviewAccepted = false;
    if (typeof DB !== "undefined" && DB.isPublicCloudMode()) {
        if (typeof firebase === "undefined" && DB.isBrowserOnline()) {
            window.location.reload();
            return;
        }
        if (!DB.isCloudReady && DB.isBrowserOnline()) {
            DB.initFirebase();
        } else if (DB.isCloudReady && DB.isBrowserOnline()) {
            if (typeof DB.restartRealtimeSyncIfNeeded === "function") {
                DB.restartRealtimeSyncIfNeeded();
            }
            DB.lastCloudError = null;
            DB.cloudSyncStartedAt = Date.now();
            DB.ensureDateRegistrationsLoaded(this.activePublicStatsDate);
        }
    }
    this.renderPublicStats(this.activePublicStatsDate);
},

changePublicStatsDate(offsetDays) {
    const currentDateStr = this.activePublicStatsDate || TimeSimulator.getTodayString();
    const parts = currentDateStr.split("-");
    const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
    d.setDate(d.getDate() + offsetDays);

    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const newDateStr = `${y}-${m}-${day}`;

    this.renderPublicStats(newDateStr);
},

setPublicStatsDateToday() {
    const todayStr = TimeSimulator.getTodayString();
    this.renderPublicStats(todayStr);
},

refreshPublicStats() {
    this.renderPublicStats(this.activePublicStatsDate);
    this.showToast("Đã làm mới dữ liệu thống kê suất ăn!", "success");
},

prepareStatsMembersData(targetDate) {
    const activeMembers = DB.getMembers().filter(m => m.isActive);
    const registrations = DB.getRegistrations().filter(r => r.mealDate === targetDate);
    const mealTypes = [
        CONFIG.MEAL_TYPES.BREAKFAST,
        CONFIG.MEAL_TYPES.LUNCH,
        CONFIG.MEAL_TYPES.DINNER
    ];

    const list = [];
    mealTypes.forEach(meal => {
        activeMembers.forEach(member => {
            const defaultStatusId = getDefaultMealStatusId(targetDate, meal.id, member);
            const reg = registrations.find(r => Number(r.mealType) === Number(meal.id) && Number(r.memberId) === Number(member.id));
            const hasValidReg = reg && reg.status !== null && reg.status !== undefined && Number(reg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id;
            const effectiveStatus = hasValidReg ? Number(reg.status) : defaultStatusId;

            list.push({
                memberId: member.id,
                mealDate: targetDate,
                memberName: member.fullName,
                role: normalizeMemberRole(member.role),
                roleInfo: getRoleInfo(member.role),
                department: member.department || "Cơ quan",
                mealType: meal.id,
                mealName: meal.name,
                mealTime: meal.mealTime,
                status: effectiveStatus,
                afterMealConfirmed: effectiveStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id ? Boolean(reg && reg.afterMealConfirmed) : false,
                afterMealConfirmedAt: effectiveStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id && reg ? (reg.afterMealConfirmedAt || null) : null,
                statusInfo: getMealStatusInfo(effectiveStatus),
                isSkippedMeal: Boolean(reg && reg.isSkippedMeal),
                skipReportNote: hasValidReg ? (reg.skipReportNote || "") : "",
                registeredAt: hasValidReg ? reg.registeredAt : null,
                lateReason: hasValidReg ? (reg.lateReason || "") : ""
            });
        });
    });

    this.publicStatsAllMembers = list;
},

setActiveFilterButton(groupId, btnEl) {
    if (!btnEl) return;
    const group = document.getElementById(groupId);
    if (group) {
        group.querySelectorAll(".btn").forEach(b => b.classList.remove("active"));
        btnEl.classList.add("active");
    }
},

filterAdminStatsMembersByMeal(mealType, btnEl) {
    this.publicStatsFilterMeal = mealType;
    this.setActiveFilterButton("adminDetailMealFilterGroup", btnEl);
    this.renderAdminStatsMembersTable();
},

filterAdminStatsMembersList() {
    const roleEl = document.getElementById("adminDetailRoleFilter");
    if (roleEl) this.publicStatsFilterRole = roleEl.value;

    const statusEl = document.getElementById("adminDetailStatusFilter");
    if (statusEl) this.publicStatsFilterStatus = statusEl.value;

    const searchEl = document.getElementById("adminDetailMemberSearch");
    if (searchEl) this.publicStatsSearchQuery = searchEl.value.trim();

    this.renderAdminStatsMembersTable();
},

filterMemberStatsMembersByMeal(mealType, btnEl) {
    this.memberStatsFilterMeal = mealType;
    this.setActiveFilterButton("memberStatsDetailMealFilterGroup", btnEl);
    this.renderMemberStatsMembersTable();
},

filterMemberStatsMembersList() {
    const roleEl = document.getElementById("memberStatsDetailRoleFilter");
    if (roleEl) this.memberStatsFilterRole = roleEl.value;

    const statusEl = document.getElementById("memberStatsDetailStatusFilter");
    if (statusEl) this.memberStatsFilterStatus = statusEl.value;

    const searchEl = document.getElementById("memberStatsDetailMemberSearch");
    if (searchEl) this.memberStatsSearchQuery = searchEl.value.trim();

    this.renderMemberStatsMembersTable();
},

renderFilteredDetailMembersTable({ targetDate = "", mealFilter, roleFilter, statusFilter, searchQuery, countBadgeId, tbodyId, printFilterSummaryId = "", allowAdminAfterMealAction = false }) {
    if (!this.publicStatsAllMembers) return;

    let items = [...this.publicStatsAllMembers];

    if (mealFilter !== "all") {
        const mealId = parseInt(mealFilter, 10);
        items = items.filter(i => i.mealType === mealId);
    }

    if (roleFilter && roleFilter !== "all") {
        const normalizedTarget = normalizeMemberRole(roleFilter);
        items = items.filter(i => normalizeMemberRole(i.role) === normalizedTarget);
    }

    if (statusFilter === "eating") {
        items = items.filter(i =>
            i.status === CONFIG.MEAL_STATUS.ON_TIME.id ||
            i.status === CONFIG.MEAL_STATUS.EARLY_MEAL.id ||
            i.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id
        );
    } else if (statusFilter !== "all") {
        const statusId = parseInt(statusFilter, 10);
        items = items.filter(i => i.status === statusId);
    }

    if (searchQuery) {
        const q = this.normalizeSearchText(searchQuery);
        items = items.filter(i =>
            this.normalizeSearchText(i.memberName).includes(q) ||
            (i.department && this.normalizeSearchText(i.department).includes(q))
        );
    }

    items.sort((a, b) => {
        if (a.mealType !== b.mealType) return a.mealType - b.mealType;
        const roleOrderA = a.role === CONFIG.ROLES.PRIEST ? 0 : 1;
        const roleOrderB = b.role === CONFIG.ROLES.PRIEST ? 0 : 1;
        if (roleOrderA !== roleOrderB) return roleOrderA - roleOrderB;
        return a.memberName.localeCompare(b.memberName, "vi");
    });

    const countBadge = document.getElementById(countBadgeId);
    if (countBadge) countBadge.textContent = `${items.length} lượt`;

    if (printFilterSummaryId) {
        const printSummaryEl = document.getElementById(printFilterSummaryId);
        if (printSummaryEl) {
            const effectiveDate = targetDate || items[0]?.mealDate || this.publicStatsAllMembers[0]?.mealDate || TimeSimulator.getTodayString();
            const dateParts = effectiveDate.split("-");
            const formattedDate = dateParts.length === 3 ? `${dateParts[2]}/${dateParts[1]}/${dateParts[0]}` : effectiveDate;
            const mealLabels = { all: "Tất cả bữa", "0": "Bữa sáng", "1": "Bữa trưa", "2": "Bữa chiều" };
            const roleLabels = { all: "Tất cả vai trò", Cha: "Cha/Thầy", "Dự tu": "Dự tu" };
            const statusLabels = {
                all: "Tất cả trạng thái",
                eating: "Chỉ người ăn (Đúng giờ + Ăn sớm + Ăn sau)",
                "0": "Ăn đúng giờ",
                "4": "Ăn sớm",
                "2": "Ăn sau",
                "1": "Không ăn"
            };
            const summaryParts = [
                `Ngày: ${formattedDate}`,
                `Bữa: ${mealLabels[String(mealFilter)] || "Tất cả bữa"}`,
                `Vai trò: ${roleLabels[roleFilter] || "Tất cả vai trò"}`,
                `Lựa chọn: ${statusLabels[String(statusFilter)] || "Tất cả trạng thái"}`
            ];
            if (searchQuery) summaryParts.push(`Tìm kiếm: "${searchQuery}"`);
            summaryParts.push(`Tổng: ${items.length} lượt`);
            printSummaryEl.textContent = summaryParts.join("  •  ");
        }
    }

    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;

    if (items.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="text-center py-4 text-muted">
                    Không có thành viên nào phù hợp với bộ lọc hiện tại.
                </td>
            </tr>
        `;
        return;
    }

    const isAdmin = AuthService.isAdmin();
    tbody.innerHTML = items.map((item, idx) => {
        let statusBadge = "";
        if (item.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id) {
            const eatenBadge = item.afterMealConfirmed
                ? '<span class="badge bg-success ms-1">✅ Đã ăn</span>'
                : '<span class="badge bg-danger ms-1">⏳ Chưa ăn</span>';
            const adminBtn = (allowAdminAfterMealAction && AuthService.isAdmin() && item.mealDate)
                ? `<div class="mt-1 d-print-none">
                        <button type="button"
                            class="btn btn-sm ${item.afterMealConfirmed ? "btn-outline-secondary" : "btn-outline-success"} py-0 px-2"
                            style="font-size: 0.75rem;"
                            onclick="App.handleAdminConfirmAfterMeal(${item.memberId}, '${item.mealDate}', ${item.mealType}, ${!item.afterMealConfirmed})">
                            ${item.afterMealConfirmed ? "⏳ Đổi Chưa ăn" : "✅ Đánh Đã ăn"}
                        </button>
                   </div>`
                : "";
            const skipBtn = AuthService.getCurrentUser() && item.mealDate
                ? this.buildSkipReportInlineControl(item.memberId, item.mealDate, item.mealType, item.status, item.isSkippedMeal)
                : "";
            statusBadge = `<span class="badge bg-warning text-dark">⏳ Ăn sau</span>${eatenBadge}${adminBtn}${skipBtn}`;
        } else if (item.status === CONFIG.MEAL_STATUS.EARLY_MEAL.id) {
            statusBadge = '<span class="badge bg-info text-dark">⚡ Ăn sớm</span>';
        } else if (item.status === CONFIG.MEAL_STATUS.NO_MEAL.id) {
            const skipTag = AuthService.getCurrentUser() && item.mealDate
                ? this.buildSkipReportInlineControl(item.memberId, item.mealDate, item.mealType, item.status, item.isSkippedMeal)
                : "";
            statusBadge = `<span class="badge bg-secondary">❌ Không ăn</span>${skipTag}`;
        } else {
            const skipBtn = AuthService.getCurrentUser() && item.mealDate
                ? this.buildSkipReportInlineControl(item.memberId, item.mealDate, item.mealType, item.status, item.isSkippedMeal)
                : "";
            statusBadge = `<span class="badge bg-success">✅ Ăn đúng giờ</span>${skipBtn}`;
        }

        const mealIcon = item.mealType === 0 ? "🌅" : (item.mealType === 1 ? "☀️" : "🌇");
        const formattedTime = item.registeredAt ? new Date(item.registeredAt).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }) : "Mặc định";
        const eatenTimeText = (item.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id && item.afterMealConfirmed && item.afterMealConfirmedAt)
            ? `<span class="text-success fw-medium">Đã ăn lúc ${new Date(item.afterMealConfirmedAt).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })}${item.afterMealConfirmedBy ? ` <span class="text-muted">(${item.afterMealConfirmedByAdmin ? "🛡️ Admin đánh hộ: " : "Bởi: "}<strong>${this.escapeHtml(item.afterMealConfirmedBy)}</strong>)</span>` : ""}</span>`
            : ((item.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id && item.afterMealConfirmed && item.afterMealConfirmedBy)
                ? `<span class="text-success fw-medium">Đã ăn <span class="text-muted">(${item.afterMealConfirmedByAdmin ? "🛡️ Admin đánh hộ: " : "Bởi: "}<strong>${this.escapeHtml(item.afterMealConfirmedBy)}</strong>)</span></span>`
                : "");
        const clockSkewWarnText = (item.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id && item.afterMealConfirmed && item.afterMealClockSkewMinutes !== null && item.afterMealClockSkewMinutes !== undefined && Math.abs(Number(item.afterMealClockSkewMinutes)) >= 2)
            ? `<span class="badge bg-warning text-dark">⚠️ Đồng hồ máy lệch ${Number(item.afterMealClockSkewMinutes) > 0 ? "+" : ""}${Number(item.afterMealClockSkewMinutes)} phút</span>`
            : "";
        const revertAuditText = (item.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id && !item.afterMealConfirmed && item.afterMealLastRevertedAt)
            ? `<span class="small text-muted">Từng đổi Chưa ăn lúc ${new Date(item.afterMealLastRevertedAt).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })}${item.afterMealLastRevertedBy ? ` (${this.escapeHtml(item.afterMealLastRevertedBy)})` : ""}${item.afterMealLastConfirmedBy ? ` • Trước đó đánh bởi: ${this.escapeHtml(item.afterMealLastConfirmedBy)}` : ""}</span>`
            : "";
        const safeLateReason = item.lateReason ? this.escapeHtml(item.lateReason) : "";
        const safeSkipNote = item.skipReportNote ? `<span class="text-danger fw-bold">🚫 ${this.escapeHtml(item.skipReportNote)}</span>` : "";
        const noteLines = [];
        if (safeLateReason && item.status === CONFIG.MEAL_STATUS.EARLY_MEAL.id) {
            noteLines.push(`<span class="text-info-emphasis fw-bold">Ăn sớm lúc: ${safeLateReason}</span>`);
        } else if (safeLateReason) {
            noteLines.push(`<span class="text-danger fw-bold">Ăn lúc: ${safeLateReason}</span>`);
        }
        if (eatenTimeText) {
            noteLines.push(eatenTimeText);
        }
        if (clockSkewWarnText) {
            noteLines.push(clockSkewWarnText);
        }
        if (revertAuditText) {
            noteLines.push(revertAuditText);
        }
        if (safeSkipNote) {
            noteLines.push(safeSkipNote);
        }
        const noteText = noteLines.length > 0 ? noteLines.join("<br>") : '<span class="text-muted">-</span>';

        return `
            <tr>
                <td>${idx + 1}</td>
                <td class="text-start fw-bold text-dark">
                    ${this.escapeHtml(item.memberName)}
                    ${isAdmin ? `<button type="button" class="btn btn-link btn-sm p-0 ms-1 text-decoration-none fw-normal d-print-none" onclick="App.lookupMemberSkipHistory(${Number(item.memberId)})" title="Tra lịch sử bỏ cơm của thành viên này">📜</button>` : ""}
                </td>
                <td><span class="badge ${item.roleInfo.badgeClass}">${item.roleInfo.icon} ${this.escapeHtml(item.roleInfo.label)}</span></td>
                <td><span class="badge bg-light text-dark border">${mealIcon} ${item.mealName}</span></td>
                <td>${statusBadge}</td>
                <td class="small text-muted">${formattedTime}</td>
                <td class="text-start small">${noteText}</td>
            </tr>
        `;
    }).join("");
},

renderAdminStatsMembersTable() {
    this.renderFilteredDetailMembersTable({
        targetDate: this.activeAdminDate,
        mealFilter: this.publicStatsFilterMeal,
        roleFilter: this.publicStatsFilterRole,
        statusFilter: this.publicStatsFilterStatus,
        searchQuery: this.publicStatsSearchQuery,
        countBadgeId: "adminDetailMemberListCount",
        tbodyId: "adminDetailMembersTableBody",
        printFilterSummaryId: "adminStatsPrintFilterSummary",
        allowAdminAfterMealAction: AuthService.isAdmin()
    });
},

renderMemberStatsMembersTable() {
    this.renderFilteredDetailMembersTable({
        targetDate: this.activeMemberStatsDate,
        mealFilter: this.memberStatsFilterMeal,
        roleFilter: this.memberStatsFilterRole,
        statusFilter: this.memberStatsFilterStatus,
        searchQuery: this.memberStatsSearchQuery,
        countBadgeId: "memberStatsDetailMemberListCount",
        tbodyId: "memberStatsDetailMembersTableBody",
        printFilterSummaryId: "memberStatsPrintFilterSummary",
        allowAdminAfterMealAction: false
    });
},

startPublicStatsAutoRefresh() {
    this.stopPublicStatsAutoRefresh();
    // Tự động làm mới dữ liệu sau mỗi 30 giây khi đang mở trang
    this.publicStatsAutoRefreshTimer = setInterval(() => {
        if (this.currentView === "public-stats") {
            this.renderPublicStats(this.activePublicStatsDate);
        }
    }, 30000);
},

stopPublicStatsAutoRefresh() {
    if (this.publicStatsAutoRefreshTimer) {
        clearInterval(this.publicStatsAutoRefreshTimer);
        this.publicStatsAutoRefreshTimer = null;
    }
},

// ==========================================
// CÁC HÀM XỬ LÝ MÃ QR VĨNH VIỄN
// ==========================================
showQrModal() {
    const modalEl = document.getElementById("qrCodeModal");
    if (!modalEl) return;
    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    modal.show();
    setTimeout(() => {
        this.renderQrCodeInModal();
    }, 150);
},

openPublicStatsFromQrModal(event) {
    if (event && typeof event.preventDefault === "function") {
        event.preventDefault();
    }
    const modalEl = document.getElementById("qrCodeModal");
    const navigate = () => {
        if (window.location.hash === "#public-stats") {
            this.showView("public-stats");
        } else {
            window.location.hash = "#public-stats";
        }
    };
    if (modalEl && typeof bootstrap !== "undefined" && bootstrap.Modal) {
        const modal = bootstrap.Modal.getInstance(modalEl) || bootstrap.Modal.getOrCreateInstance(modalEl);
        if (modalEl.classList.contains("show")) {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                navigate();
            };
            modalEl.addEventListener("hidden.bs.modal", finish, { once: true });
            modal.hide();
            setTimeout(finish, 350);
            return;
        }
    }
    navigate();
},

getQrTargetUrl() {
    if (this.qrTargetUrlType === "current" && window.location.origin && window.location.origin !== "null") {
        const pathname = window.location.pathname.replace(/\/+$/, "") + "/";
        return `${window.location.origin}${pathname}#public-stats`;
    }
    // Mặc định luôn là URL triển khai vĩnh viễn trên Cloudflare Pages (không hiện tên tài khoản)
    return "https://dangkycom.pages.dev/#public-stats";
},

handleQrUrlTypeChange(type) {
    this.qrTargetUrlType = type;
    this.renderQrCodeInModal();
},

renderQrCodeInModal() {
    const targetUrl = this.getQrTargetUrl();
    const inputEl = document.getElementById("qrTargetUrlInput");
    if (inputEl) inputEl.value = targetUrl;

    const directLinkEl = document.getElementById("qrDirectLink");
    if (directLinkEl) directLinkEl.href = "#public-stats";

    const canvas = document.getElementById("qrCanvas");
    if (canvas && typeof QRCodeHelper !== "undefined") {
        QRCodeHelper.renderToCanvas(canvas, targetUrl, { cellSize: 8, margin: 20 });
    }
},

copyQrTargetUrl() {
    const url = this.getQrTargetUrl();
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(() => {
            this.showToast("Đã sao chép liên kết thống kê công khai!", "success");
        }).catch(() => {
            this.fallbackCopyText(url);
        });
    } else {
        this.fallbackCopyText(url);
    }
},

fallbackCopyText(text) {
    const inputEl = document.getElementById("qrTargetUrlInput");
    if (inputEl) {
        inputEl.select();
        document.execCommand("copy");
        this.showToast("Đã sao chép liên kết thống kê công khai!", "success");
    }
},

downloadQrCodeImage() {
    const canvas = document.getElementById("qrCanvas");
    if (!canvas) return;

    const link = document.createElement("a");
    link.download = "Ma_QR_Thong_Ke_Com_Vinh_Vien.png";
    link.href = canvas.toDataURL("image/png");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    this.showToast("Đã tải ảnh mã QR vĩnh viễn về máy!", "success");
},

printQrPoster() {
    const targetUrl = this.getQrTargetUrl();
    const canvas = document.getElementById("qrCanvas");
    const dataUrl = canvas ? canvas.toDataURL("image/png") : "qr-thong-ke.png";

    const printWin = window.open("", "_blank");
    if (!printWin) {
        alert("Trình duyệt đang chặn popup. Vui lòng cho phép popup để in biển dán tường!");
        return;
    }

    printWin.document.write(`
        <!DOCTYPE html>
        <html lang="vi">
        <head>
            <meta charset="UTF-8">
            <title>Biển Quét Mã QR Thống Kê Cơm</title>
            <style>
                @page { size: A4 portrait; margin: 15mm; }
                body {
                    font-family: Arial, "Segoe UI", sans-serif;
                    text-align: center;
                    padding: 20px;
                    color: #1a1a1a;
                    background: #fff;
                }
                .poster-frame {
                    border: 4px solid #198754;
                    border-radius: 20px;
                    padding: 30px 20px;
                    max-width: 620px;
                    margin: 0 auto;
                    box-sizing: border-box;
                }
                .icon { font-size: 55px; margin-bottom: 5px; }
                h1 {
                    font-size: 26px;
                    color: #198754;
                    margin: 8px 0;
                    text-transform: uppercase;
                    letter-spacing: -0.5px;
                }
                h2 {
                    font-size: 19px;
                    color: #333;
                    margin: 4px 0 16px;
                }
                .qr-img {
                    width: 320px;
                    height: 320px;
                    border: 2px solid #ddd;
                    border-radius: 12px;
                    padding: 10px;
                    background: #fff;
                    margin: 10px auto;
                    display: block;
                }
                .badge {
                    display: inline-block;
                    background: #ffc107;
                    color: #000;
                    font-weight: bold;
                    padding: 8px 20px;
                    border-radius: 30px;
                    font-size: 15px;
                    margin-bottom: 15px;
                }
                .guide {
                    font-size: 14px;
                    color: #333;
                    line-height: 1.6;
                    margin: 20px auto 10px;
                    max-width: 480px;
                    text-align: left;
                    background: #f8f9fa;
                    padding: 14px 22px;
                    border-radius: 10px;
                    border-left: 4px solid #198754;
                }
                .url {
                    font-family: monospace;
                    font-size: 13px;
                    color: #0d6efd;
                    word-break: break-all;
                    margin-top: 15px;
                }
                .footer {
                    margin-top: 20px;
                    font-size: 12px;
                    color: #888;
                }
                @media print {
                    .no-print { display: none !important; }
                    body { padding: 0; }
                }
            </style>
        </head>
        <body>
            <div class="poster-frame">
                <div style="margin-bottom: 8px;">
                    <img src="assets/icon-192.png" alt="Logo" style="width: 85px; height: 85px; border-radius: 50%; border: 3px solid #198754; object-fit: contain;">
                </div>
                <h1>CỘNG ĐOÀN DỰ TU BIÊN HÒA</h1>
                <h2 style="color: #198754; font-weight: bold; margin: 4px 0 16px;">BẢNG THỐNG KÊ SUẤT ĂN CÔNG KHAI</h2>
                <div class="badge">⚡ KHÔNG CẦN TÀI KHOẢN • KHÔNG CẦN ĐĂNG NHẬP</div>
                <div>
                    <img class="qr-img" src="${dataUrl}" alt="Mã QR Thống Kê">
                </div>
                <div class="guide">
                    <strong>📱 HƯỚNG DẪN QUÉT XEM:</strong><br>
                    1. Mở camera điện thoại (iPhone/Android) hoặc quét qua <strong>Zalo</strong>.<br>
                    2. Hướng camera vào mã QR ở trên.<br>
                    3. Bấm vào đường link hiện ra để xem số lượng suất ăn <strong>Sáng, Trưa, Chiều</strong> và danh sách người ăn theo thời gian thực!
                </div>
                <div class="url">🔗 ${targetUrl}</div>
                <div class="footer">Dán tại cửa nhà bếp / phòng ăn / bảng tin để tiện theo dõi</div>
            </div>
            <div class="no-print" style="margin-top: 20px;">
                <button onclick="window.print()" style="padding: 10px 25px; font-size: 16px; font-weight: bold; background: #198754; color: white; border: none; border-radius: 6px; cursor: pointer;">
                    🖨️ In Biển Ngay
                </button>
            </div>
            <script>
                window.onload = function() {
                    setTimeout(function() { window.print(); }, 400);
                };
            </script>
        </body>
        </html>
    `);
    printWin.document.close();
},

// ==========================================
// 8B. TRUNG TÂM NHẮC NHỞ (ADMIN REMINDERS)
// ==========================================
syncMealTypeSelectLabels() {
    const meals = [
        CONFIG.MEAL_TYPES.BREAKFAST,
        CONFIG.MEAL_TYPES.LUNCH,
        CONFIG.MEAL_TYPES.DINNER
    ];

    const reminderSelect = document.getElementById("adminReminderMealType");
    if (reminderSelect) {
        const curVal = reminderSelect.value;
        meals.forEach(m => {
            const opt = reminderSelect.querySelector(`option[value="${m.id}"]`);
            if (opt) opt.textContent = `${m.name} (Giờ ăn: ${m.mealTime} | Khóa: ${m.deadline})`;
        });
        if (curVal !== undefined && curVal !== "") reminderSelect.value = curVal;
    }

    const overrideSelect = document.getElementById("overrideMealType");
    if (overrideSelect) {
        const curVal = overrideSelect.value;
        meals.forEach(m => {
            const opt = overrideSelect.querySelector(`option[value="${m.id}"]`);
            if (opt) opt.textContent = `${m.name} (Khóa lúc ${m.deadline})`;
        });
        if (curVal !== undefined && curVal !== "") overrideSelect.value = curVal;
    }
},

renderAdminReminders(dateStr, mealTypeId) {
    const targetDate = dateStr || this.activeAdminReminderDate || TimeSimulator.getTodayString();
    const targetMeal = mealTypeId !== undefined ? Number(mealTypeId) : (this.activeAdminReminderMealType !== undefined ? Number(this.activeAdminReminderMealType) : 1);

    this.activeAdminReminderDate = targetDate;
    this.activeAdminReminderMealType = targetMeal;

    if (typeof DB !== "undefined" && DB.isCloudReady) {
        DB.ensureDateRegistrationsLoaded(targetDate);
    }

    this.syncMealTypeSelectLabels();

    const dateInput = document.getElementById("adminReminderDate");
    if (dateInput) dateInput.value = targetDate;

    const mealSelect = document.getElementById("adminReminderMealType");
    if (mealSelect) mealSelect.value = targetMeal;

    const mealInfo = getMealTypeInfo(targetMeal);
    const mealTimeInput = document.getElementById("adminMealTimeInput");
    if (mealTimeInput) {
        const isEditingMealTime = typeof document.activeElement !== "undefined" && document.activeElement === mealTimeInput;
        if (!isEditingMealTime || this._lastReminderMealTimeMeal !== targetMeal) {
            mealTimeInput.value = mealInfo.mealTime;
        }
        this._lastReminderMealTimeMeal = targetMeal;
    }

    const deadlineInput = document.getElementById("adminMealDeadlineInput");
    if (deadlineInput) {
        const isEditingThisInput = typeof document.activeElement !== "undefined" && document.activeElement === deadlineInput;
        if (!isEditingThisInput || this._lastReminderDeadlineMeal !== targetMeal) {
            deadlineInput.value = mealInfo.deadline;
        }
        this._lastReminderDeadlineMeal = targetMeal;
    }

    const checkDeadline = MealService.checkMealDeadline(targetDate, targetMeal);
    const activeMembers = DB.getMembers().filter(m => m.isActive);
    const specialMembers = AdminService.getSpecialMealMembers(targetDate, targetMeal);
    const mealStat = AdminService.getStatistics(targetDate).find(s => s.mealType === targetMeal);
    const totalEatingCount = mealStat ? mealStat.totalEatingCount : activeMembers.length;

    // Cập nhật thẻ tóm tắt
    const elTotal = document.getElementById("reminderTotalMembers");
    const elReg = document.getElementById("reminderRegisteredCount");
    const elUnreg = document.getElementById("reminderUnregisteredCount");
    const elMealTimeBadge = document.getElementById("reminderMealTimeBadge");
    const elBadge = document.getElementById("reminderDeadlineBadge");
    const elTableBadge = document.getElementById("unregisteredTableCountBadge");

    if (elTotal) elTotal.textContent = activeMembers.length;
    if (elReg) elReg.textContent = totalEatingCount;
    if (elUnreg) elUnreg.textContent = specialMembers.length;
    if (elTableBadge) elTableBadge.textContent = `${specialMembers.length} người`;
    if (elMealTimeBadge) elMealTimeBadge.textContent = `🍽️ ${mealInfo.mealTime}`;

    if (elBadge) {
        if (checkDeadline.isExpired) {
            elBadge.className = "badge bg-danger";
            elBadge.textContent = `🔒 Đã khóa (${mealInfo.deadline})`;
        } else {
            elBadge.className = "badge bg-success";
            elBadge.textContent = `🟢 Đang mở (Khóa ${mealInfo.deadline})`;
        }
    }

    // Tạo xem trước tin nhắn
    const previewEl = document.getElementById("reminderMessagePreview");
    if (previewEl) {
        previewEl.value = AdminService.generateReminderMessage(targetDate, targetMeal);
    }

    // Render bảng thành viên báo Ăn sau / Không ăn
    const tbody = document.getElementById("unregisteredMembersTableBody");
    if (!tbody) return;

    if (specialMembers.length === 0) {
        const isDefaultNoMeal = getDefaultMealStatusId(targetDate, targetMeal) === CONFIG.MEAL_STATUS.NO_MEAL.id;
        tbody.innerHTML = `
                <tr>
                    <td colspan="6" class="py-4 ${isDefaultNoMeal ? "text-muted" : "text-success"} fw-bold">
                        ${isDefaultNoMeal
                            ? `ℹ️ Bữa trưa Chủ Nhật: Cha/Thầy mặc định Ăn đúng giờ, Dự tu mặc định Không ăn (chưa có thành viên nào báo khác mặc định).`
                            : `🎉 Tất cả ${activeMembers.length} thành viên đều ăn đúng giờ (chưa có ai báo ăn sau hoặc nghỉ ăn).`}
                    </td>
                </tr>
            `;
        return;
    }

    const users = DB.getUsers();
    tbody.innerHTML = specialMembers.map((m, index) => {
        const user = users.find(u => u.memberId === m.id);
        return `
                <tr>
                    <td>${index + 1}</td>
                    <td class="text-start fw-bold text-dark">${this.escapeHtml(m.fullName)}</td>
                    <td>${m.department ? this.escapeHtml(m.department) : "-"}</td>
                    <td>
                        <span class="badge ${m.statusInfo.badgeClass}">${m.statusInfo.name}</span>
                        ${Number(m.mealStatus) === CONFIG.MEAL_STATUS.AFTER_MEAL.id
                            ? `<span class="badge ${m.afterMealConfirmed ? "bg-success" : "bg-danger"} ms-1">${m.afterMealConfirmed ? "✅ Đã ăn" : "⏳ Chưa ăn"}</span>${m.afterMealConfirmed && m.afterMealConfirmedBy ? `<div class="small text-muted mt-1">${m.afterMealConfirmedByAdmin ? "🛡️ " : ""}Bởi: <strong>${this.escapeHtml(m.afterMealConfirmedBy)}</strong></div>` : ""}`
                            : ""}
                    </td>
                    <td>${user ? `<code>${this.escapeHtml(user.userName)}</code>` : '<span class="badge bg-secondary">Chưa có</span>'}</td>
                    <td>
                        <a href="#admin-override" class="btn btn-sm btn-outline-primary w-100" 
                           onclick="App.prefillOverrideMember(${m.id}, '${targetDate}', ${targetMeal})">
                            ✏️ Đăng ký thay
                        </a>
                        ${(Number(m.mealStatus) === CONFIG.MEAL_STATUS.AFTER_MEAL.id && AuthService.isAdmin()) ? `
                            <button type="button"
                                class="btn btn-sm ${m.afterMealConfirmed ? "btn-outline-secondary" : "btn-success"} mt-1 w-100"
                                onclick="App.handleAdminConfirmAfterMeal(${m.id}, '${targetDate}', ${targetMeal}, ${!m.afterMealConfirmed})">
                                ${m.afterMealConfirmed ? "⏳ Đổi Chưa ăn" : "✅ Đánh Đã ăn"}
                            </button>
                        ` : ""}
                    </td>
                </tr>
            `;
    }).join("");
},

handleAdminReminderFilterChange() {
    const date = document.getElementById("adminReminderDate").value;
    const mealType = document.getElementById("adminReminderMealType").value;
    this.renderAdminReminders(date, mealType);
},

async handleSaveMealDeadline() {
    const mealSelect = document.getElementById("adminReminderMealType");
    const deadlineInput = document.getElementById("adminMealDeadlineInput");
    const saveBtn = document.getElementById("adminSaveDeadlineBtn");

    const targetMeal = mealSelect ? Number(mealSelect.value) : Number(this.activeAdminReminderMealType);
    const rawTime = deadlineInput ? deadlineInput.value.trim() : "";

    if (!/^\d{1,2}:\d{2}$/.test(rawTime)) {
        this.showToast("Vui lòng chọn giờ khóa hợp lệ (HH:MM)!", "warning");
        if (deadlineInput) deadlineInput.focus();
        return;
    }

    const [hhStr, mmStr] = rawTime.split(":");
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
        this.showToast("Giờ khóa không hợp lệ!", "danger");
        return;
    }
    const formattedTime = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;

    const deadlinesMap = getMealDeadlinesMap();
    deadlinesMap[String(targetMeal)] = formattedTime;

    const mealInfo = getMealTypeInfo(targetMeal);
    const originalBtnHtml = saveBtn ? saveBtn.innerHTML : "";
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = "⏳ Đang lưu...";
    }

    try {
        const res = await DB.saveMealDeadlinesToCloud(deadlinesMap);
        this.renderAdminReminders(this.activeAdminReminderDate, targetMeal);
        this.updateLiveCountdowns();

        if (res.ok) {
            this.showToast(`✅ Đã đổi giờ khóa ${mealInfo.name} thành ${formattedTime} và đồng bộ hệ thống!`, "success");
        } else {
            this.showToast(`⚠️ Đã đổi giờ khóa ${mealInfo.name} thành ${formattedTime} trên máy này (chưa đồng bộ được lên Cloud).`, "warning");
        }
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = originalBtnHtml || "💾 Lưu giờ khóa";
        }
    }
},

async handleSaveMealTime() {
    const mealSelect = document.getElementById("adminReminderMealType");
    const mealTimeInput = document.getElementById("adminMealTimeInput");
    const saveBtn = document.getElementById("adminSaveMealTimeBtn");

    const targetMeal = mealSelect ? Number(mealSelect.value) : Number(this.activeAdminReminderMealType);
    const rawTime = mealTimeInput ? mealTimeInput.value.trim() : "";

    if (!/^\d{1,2}:\d{2}$/.test(rawTime)) {
        this.showToast("Vui lòng chọn giờ ăn hợp lệ (HH:MM)!", "warning");
        if (mealTimeInput) mealTimeInput.focus();
        return;
    }

    const [hhStr, mmStr] = rawTime.split(":");
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
        this.showToast("Giờ ăn không hợp lệ!", "danger");
        return;
    }
    const formattedTime = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;

    const mealTimesMap = getMealTimesMap();
    mealTimesMap[String(targetMeal)] = formattedTime;

    const mealInfo = getMealTypeInfo(targetMeal);
    const originalBtnHtml = saveBtn ? saveBtn.innerHTML : "";
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = "⏳ Đang lưu...";
    }

    try {
        const res = await DB.saveMealTimesToCloud(mealTimesMap);
        this.renderAdminReminders(this.activeAdminReminderDate, targetMeal);
        this.updateLiveCountdowns();

        if (res.ok) {
            this.showToast(`✅ Đã đổi giờ ăn ${mealInfo.name} thành ${formattedTime} và đồng bộ hệ thống!`, "success");
        } else {
            this.showToast(`⚠️ Đã đổi giờ ăn ${mealInfo.name} thành ${formattedTime} trên máy này (chưa đồng bộ được lên Cloud).`, "warning");
        }
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = originalBtnHtml || "💾 Lưu giờ ăn";
        }
    }
},

prefillOverrideMember(memberId, dateStr, mealType) {
    window.location.hash = "#admin-override";
    setTimeout(() => {
        const memberSelect = document.getElementById("overrideMemberSelect");
        const dateInput = document.getElementById("overrideDate");
        const mealSelect = document.getElementById("overrideMealType");
        if (memberSelect) memberSelect.value = memberId;
        if (dateInput) dateInput.value = dateStr;
        if (mealSelect) mealSelect.value = mealType;
    }, 100);
},

    async copyReminderMessage() {
    const previewEl = document.getElementById("reminderMessagePreview");
    if (!previewEl || !previewEl.value) return;

    const success = await NotificationService.copyToClipboard(previewEl.value);
    if (success) {
        this.showToast("📋 Đã sao chép tin nhắn nhắc nhở! Bạn có thể dán (Ctrl + V) vào nhóm Zalo.", "success");
    } else {
        this.showToast("Không thể sao chép tự động, vui lòng chọn văn bản và sao chép thủ công.", "warning");
    }
},

    // Gửi nhắc nhở tới nhóm Zalo (Tự động copy tin nhắn + Mở nhóm Zalo để dán ngay)
    async sendZaloReminder() {
    const previewEl = document.getElementById("reminderMessagePreview");
    if (!previewEl || !previewEl.value) return;

    const res = await NotificationService.sendZaloReminder(previewEl.value);
    if (res.success) {
        this.showToast(res.message, "success");
    } else {
        this.showToast(res.message, "danger");
    }
},

showReminderZaloConfigModal() {
    const config = NotificationService.getZaloConfig();
    const groupUrlInput = document.getElementById("botConfigZaloGroupUrl");
    const webhookInput = document.getElementById("botConfigWebhookUrl");

    if (groupUrlInput) groupUrlInput.value = config.zaloGroupUrl || "";
    if (webhookInput) webhookInput.value = config.webhookUrl || "";

    const modalEl = document.getElementById("reminderBotConfigModal");
    if (modalEl) {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
    }
},

saveReminderZaloConfig() {
    const groupUrlInput = document.getElementById("botConfigZaloGroupUrl");
    const webhookInput = document.getElementById("botConfigWebhookUrl");

    const groupUrl = groupUrlInput ? groupUrlInput.value.trim() : "";
    const webhook = webhookInput ? webhookInput.value.trim() : "";

    NotificationService.saveZaloConfig({
        zaloGroupUrl: groupUrl,
        webhookUrl: webhook
    });

    const modalEl = document.getElementById("reminderBotConfigModal");
    if (modalEl) {
        const modal = bootstrap.Modal.getInstance(modalEl);
        if (modal) modal.hide();
    }

    this.showToast("Đã lưu cấu hình Nhóm Zalo & Webhook thành công!", "success");
},

// Tương thích ngược
showReminderBotConfigModal() {
    this.showReminderZaloConfigModal();
},

saveReminderBotConfig() {
    this.saveReminderZaloConfig();
},

sendTelegramReminder() {
    this.sendZaloReminder();
},

// ==========================================
// NHẬP LIỆU & CẤP TÀI KHOẢN HÀNG LOẠT
// ==========================================
showBulkMembersModal() {
    const input = document.getElementById("bulkMembersInput");
    const roleSelect = document.getElementById("bulkMembersRole");
    if (input) input.value = "";
    if (roleSelect) roleSelect.value = "";
    const modalEl = document.getElementById("bulkMembersModal");
    if (modalEl) {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
    }
},

handleBulkAddMembersSubmit() {
    const input = document.getElementById("bulkMembersInput").value;
    const role = document.getElementById("bulkMembersRole")?.value || "";
    const res = MemberService.addMembersBulk(input, role);
    if (res.success) {
        this.showToast(res.message, "success");
        const modalEl = document.getElementById("bulkMembersModal");
        if (modalEl) {
            const modal = bootstrap.Modal.getInstance(modalEl);
            if (modal) modal.hide();
        }
        this.renderAdminMembers();
    } else {
        this.showToast(res.message, "danger");
    }
},

handleBulkGenerateAccounts() {
    if (!confirm("Tự động tạo tài khoản cho toàn bộ thành viên chưa có tài khoản với mật khẩu mặc định 'Member@12345'?")) {
        return;
    }

    const res = MemberService.generateAccountsBulk("Member@12345");
    if (res.success) {
        this.showToast(res.message, "success");
        this.renderAdminMembers();
    } else {
        this.showToast(res.message, "info");
    }
},

    // ==========================================
    // THÔNG BÁO TRÌNH DUYỆT & ĐẾM NGƯỢC THỜI GIAN THỰC
    // ==========================================
    async enableBrowserNotifications() {
    const perm = await NotificationService.requestPermission();
    if (perm === "granted") {
        let bgMsg = "";
        if (typeof NotificationService.subscribeBackgroundPushAsync === "function" && NotificationService.isBackgroundPushConfigured()) {
            const subRes = await NotificationService.subscribeBackgroundPushAsync(true);
            if (subRes && subRes.success) {
                bgMsg = " Bạn sẽ nhận được tin nhắn ngay cả khi đóng hẳn trang web!";
            }
        }
        this.showToast(`🔔 Đã bật thông báo thành công!${bgMsg || " Bạn sẽ nhận được nhắc nhở & tin nhắn mới."}`, "success");
        NotificationService.showBrowserNotification("🍚 Hệ Thống Đăng Ký Cơm", "Đã bật nhận thông báo thành công trên thiết bị này!");
        this.refreshCurrentView();
        this.renderChatPushNotifications();
    } else {
        this.showToast("Trình duyệt đã từ chối quyền thông báo. Vui lòng cho phép quyền thông báo trong cài đặt trình duyệt.", "warning");
    }
},

initServiceWorkerAndBackgroundPush() {
    if (typeof NotificationService === "undefined") return;
    if (typeof NotificationService.registerServiceWorker === "function") {
        NotificationService.registerServiceWorker().then(() => {
            if (NotificationService.getPermission() === "granted" && AuthService.getCurrentUser()) {
                NotificationService.subscribeBackgroundPushAsync().catch(() => {});
            }
        });
    }
    if (typeof navigator !== "undefined" && navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === "function") {
        navigator.serviceWorker.addEventListener("message", (event) => {
            const data = event && event.data ? event.data : null;
            if (data && data.type === "OPEN_CHAT_ROOM" && data.roomId) {
                this.openChatRoomFromPush(data.roomId);
            }
        });
    }
},

startCountdownTimer() {
    if (this.countdownInterval) {
        clearInterval(this.countdownInterval);
    }

    this.countdownInterval = setInterval(() => {
        this.updateLiveCountdowns();
    }, 1000);
},

updateLiveCountdowns() {
    const now = TimeSimulator.now();

    // 1. Cập nhật các badge countdown trên card bữa ăn theo đúng ngày đang chọn
    let needsLockRefresh = false;
    document.querySelectorAll(".meal-countdown").forEach(badge => {
        const mealId = Number(badge.getAttribute("data-meal-id"));
        const targetDateStr = badge.getAttribute("data-meal-date") || this.activeMealDate || TimeSimulator.getTodayString();
        const lockMode = badge.getAttribute("data-lock-mode") || "deadline";
        const mealInfo = getMealTypeInfo(mealId);
        const targetDate = new Date(targetDateStr + "T00:00:00");
        const deadlineDate = new Date(targetDate);
        let lockTimeLabel = mealInfo.deadline;
        if (lockMode === "mealTime") {
            const parts = String(mealInfo.mealTime || "00:00").split(":");
            deadlineDate.setHours(Number(parts[0]) || 0, Number(parts[1]) || 0, 0, 0);
            lockTimeLabel = mealInfo.mealTime;
        } else {
            deadlineDate.setHours(mealInfo.deadlineHour, mealInfo.deadlineMinute, 0, 0);
        }

        const diffMs = deadlineDate - now;
        let nextClassName = badge.className;
        let nextText = badge.textContent;
        if (diffMs <= 0) {
            nextClassName = "badge bg-danger ms-1 meal-countdown";
            nextText = lockMode === "mealTime"
                ? `🔒 Đã quá giờ ăn (${lockTimeLabel})`
                : `🔒 Đã khóa (${lockTimeLabel})`;
            needsLockRefresh = true;
        } else {
            const totalSeconds = Math.floor(diffMs / 1000);
            const minutes = Math.floor(totalSeconds / 60);
            const seconds = totalSeconds % 60;
            const padSec = String(seconds).padStart(2, "0");

            if (minutes < 30) {
                nextClassName = "badge bg-danger text-white ms-1 meal-countdown";
                nextText = `⏳ Khóa ${lockTimeLabel} (còn ${minutes}:${padSec})`;
            } else if (minutes < 60) {
                nextClassName = "badge bg-warning text-dark ms-1 meal-countdown";
                nextText = `⏳ Khóa ${lockTimeLabel} (còn ${minutes} phút)`;
            } else {
                const hours = Math.floor(minutes / 60);
                const remMins = minutes % 60;
                if (hours >= 24) {
                    const days = Math.floor(hours / 24);
                    const remHours = hours % 24;
                    nextClassName = "badge bg-info text-dark ms-1 meal-countdown";
                    nextText = `Khóa ${lockTimeLabel} (còn ${days} ngày ${remHours}h)`;
                } else {
                    nextClassName = "badge bg-info text-dark ms-1 meal-countdown";
                    nextText = `Khóa ${lockTimeLabel} (còn ${hours}h ${remMins}m)`;
                }
            }
        }
        if (badge.className !== nextClassName) badge.className = nextClassName;
        if (badge.textContent !== nextText) badge.textContent = nextText;
    });

    document.querySelectorAll("[data-after-meal-wait]").forEach(el => {
        const waitMealId = Number(el.getAttribute("data-after-meal-wait"));
        const waitDateStr = el.getAttribute("data-meal-date") || this.activeMealDate || TimeSimulator.getTodayString();
        if (MealService.canConfirmAfterMeal(waitDateStr, waitMealId).allowed) {
            needsLockRefresh = true;
        }
    });

    if (needsLockRefresh && this.currentView === "meal-register") {
        this.renderMealRegister(this.activeMealDate);
    }

    const nowMs = now instanceof Date ? now.getTime() : Date.now();
    if (this.currentView === "admin-history") {
        if (!this._lastCloudMeasureBtnTickAt || (nowMs - this._lastCloudMeasureBtnTickAt) >= 30000) {
            this._lastCloudMeasureBtnTickAt = nowMs;
            this.updateCloudMeasureButtonsState();
        }
    }

    // 2. Kiểm tra nhắc nhở trình duyệt mỗi 15 giây (hoặc khi vừa khóa bữa ăn) để giảm tải CPU/pin
    if (AuthService.isMember()) {
        if (needsLockRefresh || !this._lastBrowserReminderCheckAt || (nowMs - this._lastBrowserReminderCheckAt) >= 15000) {
            this._lastBrowserReminderCheckAt = nowMs;
            this.checkAndTriggerBrowserReminders(now);
        }
    }
},

checkAndTriggerBrowserReminders(now) {
    const member = AuthService.getCurrentMember();
    if (!member || !member.isActive) return;

    const todayStr = TimeSimulator.getTodayString();
    const reminders = MealService.getReminders(member.id, todayStr);
    const hasPushPermission = NotificationService.getPermission() === "granted";

    reminders.forEach(r => {
        if (r.isAfterMealPending) {
            const toastKey = `after_meal_toast_${todayStr}_${member.id}_${r.mealId}`;
            if (!this.notifiedMeals.has(toastKey)) {
                this.notifiedMeals.add(toastKey);
                this.showToast(`🍽️ ${r.plainText || r.text}`, "warning");
            }

            if (hasPushPermission) {
                const pushKey = `after_meal_push_${todayStr}_${member.id}_${r.mealId}`;
                if (!this.notifiedMeals.has(pushKey)) {
                    this.notifiedMeals.add(pushKey);
                    NotificationService.showBrowserNotification(
                        `🍽️ Nhắc nhở ${r.mealName}!`,
                        r.plainText || `Bạn chưa ăn ${r.mealName}, xin vui lòng ăn sớm nhất có thể và đánh vào mục 'đã ăn'`,
                        { url: "meal-register" }
                    );
                }
            }
            return;
        }

        // Nếu còn dưới 30 phút và chưa khóa và chưa bắn thông báo trong phiên này
        if (hasPushPermission && r.isUrgent && !r.isPastDeadline) {
            const notifyKey = `${todayStr}_${member.id}_${r.mealId}`;
            if (!this.notifiedMeals.has(notifyKey)) {
                this.notifiedMeals.add(notifyKey);
                NotificationService.showBrowserNotification(
                    `🍚 Sắp Khóa Đăng Ký ${r.mealName}!`,
                    `Chỉ còn ${r.timeFormatted} nữa là đến giờ chốt (${r.deadline}). Bấm vào đây để chọn cơm ngay!`,
                    { url: "meal-register" }
                );
            }
        }
    });
},

// ==========================================
// 9. MÀN HÌNH QUẢN LÝ THÀNH VIÊN
// ==========================================
normalizeSearchText(str) {
    return String(str || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toLowerCase()
        .trim();
},

filterAdminMembers() {
    const nameInput = document.getElementById("adminMemberNameSearch");
    const deptInput = document.getElementById("adminMemberDeptSearch");
    this.adminMemberSearchName = nameInput ? nameInput.value : "";
    this.adminMemberSearchDept = deptInput ? deptInput.value : "";
    this.renderAdminMembers();
},

resetAdminMemberFilters() {
    this.adminMemberSearchName = "";
    this.adminMemberSearchDept = "";
    const nameInput = document.getElementById("adminMemberNameSearch");
    const deptInput = document.getElementById("adminMemberDeptSearch");
    if (nameInput) nameInput.value = "";
    if (deptInput) deptInput.value = "";
    this.renderAdminMembers();
},

renderAdminMembers() {
    if (typeof DB !== "undefined" && DB.isCloudReady && AuthService.isAdmin()) {
        DB.ensureUsersSyncStarted();
    }
    const allMembers = MemberService.getAllMembers();

    // Cập nhật gợi ý Phòng / Tổ trong datalist
    const deptDatalist = document.getElementById("adminMemberDeptOptions");
    if (deptDatalist) {
        const uniqueDepts = [...new Set(allMembers.map(m => (m.department || "").trim()).filter(Boolean))]
            .sort((a, b) => a.localeCompare(b, "vi"));
        deptDatalist.innerHTML = uniqueDepts.map(d => `<option value="${this.escapeHtml(d)}">`).join("");
    }

    // Đồng bộ lại giá trị ô tìm kiếm nếu view được render lại
    const nameInput = document.getElementById("adminMemberNameSearch");
    const deptInput = document.getElementById("adminMemberDeptSearch");
    if (nameInput && nameInput.value !== this.adminMemberSearchName) {
        nameInput.value = this.adminMemberSearchName;
    }
    if (deptInput && deptInput.value !== this.adminMemberSearchDept) {
        deptInput.value = this.adminMemberSearchDept;
    }

    const nameQuery = this.normalizeSearchText(this.adminMemberSearchName);
    const deptQuery = this.normalizeSearchText(this.adminMemberSearchDept);

    const members = allMembers.filter(m => {
        if (nameQuery) {
            const matchName = this.normalizeSearchText(m.fullName).includes(nameQuery);
            const matchNickname = this.normalizeSearchText(m.nickname || "").includes(nameQuery);
            if (!matchName && !matchNickname) {
                return false;
            }
        }
        if (deptQuery && !this.normalizeSearchText(m.department).includes(deptQuery)) {
            return false;
        }
        return true;
    });

    const countBadge = document.getElementById("adminMemberCountBadge");
    if (countBadge) {
        countBadge.textContent = (nameQuery || deptQuery)
            ? `${members.length} / ${allMembers.length} thành viên`
            : `${allMembers.length} thành viên`;
    }

    const tbody = document.getElementById("membersTableBody");
    if (!tbody) return;

    if (allMembers.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" class="text-center text-muted py-4">Chưa có thành viên nào trong hệ thống.</td></tr>`;
        return;
    }

    if (members.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" class="text-center text-muted py-4">Không tìm thấy thành viên nào phù hợp với từ khóa tìm kiếm.</td></tr>`;
        return;
    }

    const getAutoShrinkStyle = (text, thresholds) => {
        const len = String(text || "").length;
        for (const [minLen, fontSize] of thresholds) {
            if (len >= minLen) return ` style="font-size: ${fontSize};"`;
        }
        return "";
    };

    const revealedKeys = this.revealedMemberCredentialKeys || new Set();
    const hasAnyUserRevealed = members.some(m => revealedKeys.has(`user_${Number(m.id)}`));
    const hasAnyPassRevealed = members.some(m => revealedKeys.has(`pass_${Number(m.id)}`));
    const nameColHeader = document.getElementById("adminMembersNameColHeader");
    const userColHeader = document.getElementById("adminMembersUserColHeader");
    const passColHeader = document.getElementById("adminMembersPassColHeader");
    if (nameColHeader) {
        nameColHeader.classList.remove("is-compact");
    }
    if (userColHeader) {
        userColHeader.classList.toggle("is-expanded", hasAnyUserRevealed);
    }
    if (passColHeader) {
        passColHeader.classList.toggle("is-expanded", hasAnyPassRevealed);
    }

    tbody.innerHTML = members.map(m => {
        const memberIdNum = Number(m.id);
        const isUserRevealed = Boolean(revealedKeys.has(`user_${memberIdNum}`));
        const isPassRevealed = Boolean(revealedKeys.has(`pass_${memberIdNum}`));
        const passStyle = getAutoShrinkStyle(m.password, [[24, "0.60rem"], [18, "0.65rem"], [13, "0.69rem"]]);
        const userCellHtml = m.hasAccount
            ? (isUserRevealed
                ? `<span class="d-inline-flex align-items-center justify-content-center gap-1 flex-nowrap"><code class="fw-bold text-primary notranslate" translate="no">${this.escapeHtml(m.userName)}</code><button type="button" class="btn btn-outline-secondary btn-sm py-0 px-1 d-inline-flex align-items-center" onclick="App.toggleMemberCredentialField(${memberIdNum}, 'user')" title="Ẩn tên tài khoản" aria-label="Ẩn tên tài khoản">${this.getPasswordEyeIconSvg(true, 13)}</button></span>`
                : `<span class="d-inline-flex align-items-center justify-content-center gap-1 flex-nowrap"><span class="text-muted font-monospace cred-mask-dots">••••••</span><button type="button" class="btn btn-outline-secondary btn-sm py-0 px-1 d-inline-flex align-items-center" onclick="App.toggleMemberCredentialField(${memberIdNum}, 'user')" title="Bấm để xem tên tài khoản" aria-label="Xem tên tài khoản">${this.getPasswordEyeIconSvg(false, 13)}</button></span>`)
            : '<span class="badge bg-secondary">Chưa cấp</span>';
        const passCellHtml = m.password
            ? (isPassRevealed
                ? `<span class="d-inline-flex align-items-center justify-content-center gap-1 flex-nowrap"><code class="text-secondary notranslate" translate="no"${passStyle}>${this.escapeHtml(m.password)}</code><button type="button" class="btn btn-outline-secondary btn-sm py-0 px-1 d-inline-flex align-items-center" onclick="App.toggleMemberCredentialField(${memberIdNum}, 'pass')" title="Ẩn mật khẩu" aria-label="Ẩn mật khẩu">${this.getPasswordEyeIconSvg(true, 13)}</button><button type="button" class="btn btn-outline-secondary btn-sm py-0 px-1" style="font-size: 0.68rem; line-height: 1.2;" onclick="App.copyMemberPassword(${memberIdNum})" title="Sao chép chính xác mật khẩu gốc">📋</button></span>`
                : `<span class="d-inline-flex align-items-center justify-content-center gap-1 flex-nowrap"><span class="text-muted font-monospace cred-mask-dots">••••••</span><button type="button" class="btn btn-outline-secondary btn-sm py-0 px-1 d-inline-flex align-items-center" onclick="App.toggleMemberCredentialField(${memberIdNum}, 'pass')" title="Bấm để xem mật khẩu" aria-label="Xem mật khẩu">${this.getPasswordEyeIconSvg(false, 13)}</button></span>`)
            : '<span class="text-muted">Chưa có</span>';
        return `
            <tr>
                <td class="text-center admin-members-code-cell">
                    <span class="badge bg-light text-dark border fw-bold">#${m.code || m.id}</span>
                </td>
                <td class="text-start admin-members-name-cell">
                    <span class="fw-bold text-dark member-full-name">${this.escapeHtml(m.fullName)}</span>
                </td>
                <td class="text-center admin-members-nick-cell">
                    ${m.nickname ? `<span class="badge bg-info bg-opacity-10 text-dark border border-info">${this.escapeHtml(m.nickname)}</span>` : `<span class="text-muted">-</span>`}
                </td>
                <td class="text-center admin-members-role-cell">
                    <span class="badge ${m.roleInfo.badgeClass}">${m.roleInfo.icon} ${this.escapeHtml(m.roleInfo.label)}</span>
                </td>
                <td class="text-center admin-members-dept-cell">
                    ${m.department ? `<span class="badge bg-light text-dark border">${this.escapeHtml(m.department)}</span>` : `<span class="text-muted">-</span>`}
                </td>
                <td class="admin-members-cred-cell">${userCellHtml}</td>
                <td class="admin-members-cred-cell admin-members-pass-cell">${passCellHtml}</td>
                <td class="admin-members-status-cell">
                    ${m.isActive
            ? '<span class="badge bg-success">Đang hoạt động</span>'
            : '<span class="badge bg-danger">Đã khóa</span>'}
                </td>
                <td class="admin-members-actions-cell">
                    <div class="d-flex justify-content-center flex-nowrap member-actions-wrap">
                        <button class="btn btn-sm btn-outline-primary"
                                onclick="App.showEditMemberModal(${m.id})" title="Chỉnh sửa thông tin thành viên (Họ tên, Vai trò, Phòng/Tổ, Tài khoản, Mật khẩu)">
                            ✏️ Sửa
                        </button>
                        <button class="btn btn-sm ${m.isActive ? "btn-outline-warning text-dark" : "btn-outline-success"}"
                                onclick="App.handleToggleMember(${m.id})" title="${m.isActive ? "Vô hiệu hóa tạm thời (Khóa)" : "Mở kích hoạt"}">
                            ${m.isActive ? "Khóa" : "Mở"}
                        </button>
                        <button class="btn btn-sm btn-outline-danger"
                                onclick="App.confirmDeleteMember(${m.id})" title="Xóa vĩnh viễn thành viên và dữ liệu liên quan">
                            🗑️ Xóa
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join("");
},

handleAddMember() {
    const nameInput = document.getElementById("newMemberFullName");
    const nicknameInput = document.getElementById("newMemberNickname");
    const roleSelect = document.getElementById("newMemberRole");
    const deptInput = document.getElementById("newMemberDepartment");
    const userInput = document.getElementById("newMemberUsername");
    const passInput = document.getElementById("newMemberPassword");

    const fullName = nameInput ? nameInput.value.trim() : "";
    const nickname = nicknameInput ? nicknameInput.value.trim() : "";
    const role = roleSelect ? roleSelect.value.trim() : "";
    const department = deptInput ? deptInput.value.trim() : "";
    const userName = userInput ? userInput.value.trim() : "";
    const password = passInput ? passInput.value.trim() : "";

    if (!fullName) {
        this.showToast("Vui lòng nhập họ và tên thành viên!", "warning");
        if (nameInput) nameInput.focus();
        return;
    }

    if (!role) {
        this.showToast("Vui lòng chọn vai trò (Cha/Thầy hoặc Dự tu) trước khi thêm!", "warning");
        if (roleSelect) roleSelect.focus();
        return;
    }

    const result = MemberService.addMember({
        fullName,
        nickname,
        role,
        department,
        userName,
        password
    });

    if (result.success) {
        this.showToast(result.message, "success");
        if (nameInput) nameInput.value = "";
        if (nicknameInput) nicknameInput.value = "";
        if (roleSelect) roleSelect.value = "";
        if (deptInput) deptInput.value = "";
        if (userInput) userInput.value = "";
        if (passInput) passInput.value = "Member@12345";
        this.renderAdminMembers();
    } else {
        this.showToast(result.message, "danger");
    }
},

showEditMemberModal(memberId) {
    const member = MemberService.getMemberById(memberId);
    if (!member) {
        this.showToast("Không tìm thấy thông tin thành viên!", "danger");
        return;
    }

    document.getElementById("editMemberId").value = member.id;
    document.getElementById("editMemberCode").value = member.code ? `#${member.code}` : `#${member.id}`;
    document.getElementById("editMemberFullName").value = member.fullName || "";
    const editNicknameEl = document.getElementById("editMemberNickname");
    if (editNicknameEl) editNicknameEl.value = member.nickname || "";
    const roleEl = document.getElementById("editMemberRole");
    if (roleEl) roleEl.value = normalizeMemberRole(member.role);
    document.getElementById("editMemberDepartment").value = member.department || "";
    document.getElementById("editMemberUsername").value = member.userName || "";
    document.getElementById("editMemberPassword").value = member.password || "";
    document.getElementById("editMemberActive").checked = !!member.isActive;

    const modalEl = document.getElementById("editMemberModal");
    if (modalEl) {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
    }
},

handleSaveEditMember() {
    const id = document.getElementById("editMemberId").value;
    const fullName = document.getElementById("editMemberFullName").value.trim();
    const editNicknameEl = document.getElementById("editMemberNickname");
    const nickname = editNicknameEl ? editNicknameEl.value.trim() : undefined;
    const role = document.getElementById("editMemberRole")?.value || CONFIG.ROLES.MEMBER;
    const department = document.getElementById("editMemberDepartment").value.trim();
    const userName = document.getElementById("editMemberUsername").value.trim();
    const password = document.getElementById("editMemberPassword").value.trim();
    const isActive = document.getElementById("editMemberActive").checked;

    if (!fullName) {
        this.showToast("Họ và tên thành viên không được để trống!", "warning");
        return;
    }

    const res = MemberService.updateMember({
        id,
        fullName,
        nickname,
        role,
        department,
        userName,
        password,
        isActive
    });

    if (res.success) {
        this.showToast(res.message, "success");
        const modalEl = document.getElementById("editMemberModal");
        if (modalEl) {
            const modal = bootstrap.Modal.getInstance(modalEl);
            if (modal) modal.hide();
        }
        this.renderAdminMembers();
    } else {
        this.showToast(res.message, "danger");
    }
},

updateMemberNicknameDisplay(member) {
    const nicknameEl = document.getElementById("memberDisplayNickname");
    if (!nicknameEl || !member) return;
    if (member.nickname) {
        nicknameEl.className = "badge bg-info bg-opacity-25 text-dark border border-info px-2 py-1";
        nicknameEl.textContent = member.nickname;
    } else {
        nicknameEl.className = "badge bg-light text-muted border px-2 py-1";
        nicknameEl.textContent = "Chưa đặt biệt danh";
    }
},

showOwnNicknameModal() {
    const member = AuthService.getCurrentMember();
    if (!member) {
        this.showToast("Chỉ tài khoản thành viên mới có biệt danh cá nhân!", "warning");
        return;
    }

    const fullNameEl = document.getElementById("ownNicknameFullName");
    const inputEl = document.getElementById("ownNicknameInput");
    const errEl = document.getElementById("ownNicknameErrorAlert");
    if (fullNameEl) fullNameEl.value = member.fullName || "";
    if (inputEl) inputEl.value = member.nickname || "";
    if (errEl) {
        errEl.classList.add("d-none");
        errEl.textContent = "";
    }

    const modalEl = document.getElementById("ownNicknameModal");
    if (modalEl && typeof bootstrap !== "undefined" && bootstrap.Modal) {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
    }
},

async handleSaveOwnNickname() {
    const member = AuthService.getCurrentMember();
    if (!member) {
        this.showToast("Không tìm thấy tài khoản thành viên đang đăng nhập!", "danger");
        return;
    }

    const inputEl = document.getElementById("ownNicknameInput");
    const errEl = document.getElementById("ownNicknameErrorAlert");
    const saveBtn = document.getElementById("ownNicknameSaveBtn");
    const rawNickname = inputEl ? inputEl.value : "";

    if (errEl) {
        errEl.classList.add("d-none");
        errEl.textContent = "";
    }

    const originalHtml = saveBtn ? saveBtn.innerHTML : "💾 Lưu Biệt Danh";
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = "⏳ Đang lưu...";
    }

    try {
        const res = await MemberService.updateOwnNicknameAsync(member.id, rawNickname);
        if (res.success) {
            this.showToast(res.message, "success");
            const modalEl = document.getElementById("ownNicknameModal");
            if (modalEl && typeof bootstrap !== "undefined" && bootstrap.Modal) {
                const modal = bootstrap.Modal.getInstance(modalEl);
                if (modal) modal.hide();
            }
            this.renderNavbar();
            this.updateMemberNicknameDisplay(AuthService.getCurrentMember());
            if (this.currentView === "meal-register") {
                this.renderMealRegister(this.activeMealDate);
            }
        } else {
            if (errEl) {
                errEl.textContent = res.message || "Không thể lưu biệt danh!";
                errEl.classList.remove("d-none");
            }
            this.showToast(res.message || "Không thể lưu biệt danh!", "danger");
        }
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = originalHtml;
        }
    }
},

getPasswordEyeIconSvg(isClosed, size = 18) {
    const px = Number(size) > 0 ? Number(size) : 18;
    if (isClosed) {
        return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10c2.5 3.8 5.5 5.5 9 5.5s6.5-1.7 9-5.5"/><path d="M12 15.5v3.5"/><path d="M7.5 14.5l-2 3"/><path d="M16.5 14.5l2 3"/></svg>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>`;
},

toggleMemberCredentialField(memberId, field) {
    const numId = Number(memberId);
    if (!numId || !["user", "pass"].includes(field)) return;
    if (!this.revealedMemberCredentialKeys) {
        this.revealedMemberCredentialKeys = new Set();
    }
    const key = `${field}_${numId}`;
    if (this.revealedMemberCredentialKeys.has(key)) {
        this.revealedMemberCredentialKeys.delete(key);
    } else {
        this.revealedMemberCredentialKeys.add(key);
    }
    this.renderAdminMembers();
},

toggleLoginPasswordVisibility() {
    const input = document.getElementById("loginPassword");
    const btn = document.getElementById("toggleLoginPasswordBtn");
    if (!input) return;
    const willShow = input.type === "password";
    input.type = willShow ? "text" : "password";
    if (btn) {
        btn.innerHTML = this.getPasswordEyeIconSvg(willShow);
        const label = willShow ? "Ẩn mật khẩu" : "Hiện mật khẩu";
        btn.title = label;
        btn.setAttribute("aria-label", label);
    }
},

handlePasswordPaste(event) {
    const input = event && event.target;
    const clipboard = event && (event.clipboardData || window.clipboardData);
    if (!input || !clipboard) return;
    const raw = clipboard.getData("text");
    if (typeof raw !== "string") return;

    event.preventDefault();
    const cleaned = raw.replace(/[\r\n]+/g, "").trim();
    const start = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
    const end = typeof input.selectionEnd === "number" ? input.selectionEnd : input.value.length;
    input.value = input.value.slice(0, start) + cleaned + input.value.slice(end);
    try {
        const caret = start + cleaned.length;
        input.setSelectionRange(caret, caret);
    } catch (e) {}
},

async copyMemberPassword(memberId) {
    const member = MemberService.getAllMembers().find(m => Number(m.id) === Number(memberId));
    if (!member || !member.password) {
        this.showToast("Thành viên này chưa có mật khẩu!", "warning");
        return;
    }
    const text = String(member.password);
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            await navigator.clipboard.writeText(text);
        } else {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.left = "-9999px";
            document.body.appendChild(ta);
            ta.select();
            document.execCommand("copy");
            document.body.removeChild(ta);
        }
        this.showToast(`📋 Đã sao chép nguyên vẹn mật khẩu của ${member.fullName}!`, "success");
    } catch (e) {
        this.showToast("Không thể tự động sao chép, vui lòng bấm ✏️ Sửa để xem mật khẩu!", "warning");
    }
},

generateRandomPassword(targetInputId) {
    const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let pw = "Mem@";
    for (let i = 0; i < 6; i++) {
        pw += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    const input = document.getElementById(targetInputId);
    if (input) {
        input.value = pw;
        this.showToast(`Đã tạo mật khẩu gợi ý: ${pw}`, "info");
    }
},

handleToggleMember(memberId) {
    const result = MemberService.toggleMemberStatus(memberId);
    if (result.success) {
        this.showToast(result.message, "info");
        this.renderAdminMembers();
    } else {
        this.showToast(result.message, "danger");
    }
},

// Xác nhận và mở modal xóa vĩnh viễn thành viên (xóa cả phần cứng & phần mềm)
confirmDeleteMember(memberId) {
    const summary = MemberService.getMemberDeleteSummary(memberId);
    if (!summary) {
        this.showToast("Không tìm thấy thông tin thành viên!", "danger");
        return;
    }

    this.pendingDeleteMemberId = Number(memberId);

    const nameEl = document.getElementById("deleteModalMemberName");
    const idEl = document.getElementById("deleteModalMemberId");
    const userEl = document.getElementById("deleteModalMemberUser");
    const summaryEl = document.getElementById("deleteModalDataSummary");
    const chk = document.getElementById("confirmPermanentDeleteCheckbox");
    const btn = document.getElementById("btnConfirmPermanentDelete");

    if (nameEl) nameEl.textContent = summary.member.fullName;
    if (idEl) idEl.textContent = `#${summary.member.code || summary.member.id}`;
    if (userEl) userEl.textContent = summary.user ? `${summary.user.userName} (Đang liên kết)` : "Không có tài khoản";
    if (summaryEl) {
        summaryEl.textContent = `${summary.user ? "1 tài khoản đăng nhập, " : ""}${summary.regCount} bản ghi đăng ký cơm, ${summary.histCount} bản ghi lịch sử`;
    }

    if (chk) chk.checked = false;
    if (btn) btn.disabled = true;

    const modalEl = document.getElementById("deleteMemberConfirmModal");
    if (modalEl) {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
    }
},

// Thực thi xóa vĩnh viễn thành viên khỏi toàn bộ hệ thống
executePermanentDeleteMember() {
    if (!this.pendingDeleteMemberId) return;

    const res = MemberService.permanentDeleteMember(this.pendingDeleteMemberId);
    this.pendingDeleteMemberId = null;

    const modalEl = document.getElementById("deleteMemberConfirmModal");
    if (modalEl) {
        const modal = bootstrap.Modal.getInstance(modalEl);
        if (modal) modal.hide();
    }

    if (res.success) {
        this.showToast(res.message, "success");
        this.renderAdminMembers();
    } else {
        this.showToast(res.message, "danger");
    }
},

// ==========================================
// 10. CẤP TÀI KHOẢN (ĐÃ GỘP VÀO QUẢN LÝ THÀNH VIÊN)
// ==========================================
renderAdminAccounts() {
    this.renderAdminMembers();
},

getActiveEarlyMealNotifications() {
    if (typeof DB === "undefined") return [];
    const todayStr = TimeSimulator.getTodayString();
    const activeMembers = DB.getMembers().filter(m => m.isActive);
    const regs = DB.getRegistrations().filter(r =>
        r.mealDate &&
        r.mealDate >= todayStr &&
        Number(r.status) === CONFIG.MEAL_STATUS.EARLY_MEAL.id
    );

    const items = [];
    regs.forEach(reg => {
        const member = activeMembers.find(m => Number(m.id) === Number(reg.memberId));
        if (!member) return;
        const mealInfo = getMealTypeInfo(Number(reg.mealType));
        const timeNote = reg.lateReason ? String(reg.lateReason).trim() : "";
        const dateParts = String(reg.mealDate).split("-");
        const dateDisplay = dateParts.length === 3 ? `${dateParts[2]}/${dateParts[1]}` : reg.mealDate;
        items.push({
            key: `${reg.mealDate}_${member.id}_${mealInfo.id}_${timeNote}`,
            memberId: member.id,
            memberName: member.fullName,
            roleInfo: getRoleInfo(member.role),
            mealDate: reg.mealDate,
            isToday: reg.mealDate === todayStr,
            dateDisplay,
            mealType: mealInfo.id,
            mealName: mealInfo.name,
            timeNote
        });
    });

    items.sort((a, b) => {
        if (a.mealDate !== b.mealDate) return a.mealDate.localeCompare(b.mealDate);
        if (a.mealType !== b.mealType) return a.mealType - b.mealType;
        return a.memberName.localeCompare(b.memberName, "vi");
    });

    return items;
},

toggleEarlyMealBanner(minimized) {
    this.isEarlyMealBannerMinimized = Boolean(minimized);
    this.renderEarlyMealPushNotifications();
},

renderEarlyMealPushNotifications() {
    const container = document.getElementById("earlyMealPushContainer");
    const items = this.getActiveEarlyMealNotifications();

    const currentKeys = new Set(items.map(i => i.key));
    if (this.isEarlyMealBannerInitialized) {
        const newlyAdded = items.filter(i => !this.notifiedEarlyMeals.has(i.key));
        if (newlyAdded.length > 0) {
            this.isEarlyMealBannerMinimized = false;
            newlyAdded.forEach(item => {
                if (typeof NotificationService !== "undefined" && NotificationService.getPermission() === "granted") {
                    const timePart = item.timeNote ? ` - Thời gian muốn ăn: ${item.timeNote}` : "";
                    const datePart = item.isToday ? "hôm nay" : `ngày ${item.dateDisplay}`;
                    NotificationService.showBrowserNotification(
                        `⚡ Đăng ký Ăn sớm (${item.mealName} ${datePart})`,
                        `${item.memberName}${timePart}`,
                        { tag: `early_meal_${item.mealDate}_${item.memberId}_${item.mealType}` }
                    );
                }
            });
        }
    }
    this.isEarlyMealBannerInitialized = true;
    this.notifiedEarlyMeals = currentKeys;

    if (!container) return;

    if (items.length === 0) {
        container.classList.add("d-none");
        container.innerHTML = "";
        return;
    }

    container.classList.remove("d-none");

    if (this.isEarlyMealBannerMinimized) {
        container.innerHTML = `
            <div class="d-flex justify-content-end">
                <button type="button" class="btn btn-info text-dark fw-bold shadow-lg border border-2 border-white rounded-pill px-3 py-2"
                    onclick="App.toggleEarlyMealBanner(false)">
                    ⚡ Thông báo Ăn sớm (${items.length})
                </button>
            </div>
        `;
        return;
    }

    const listHtml = items.map(item => {
        const mealIcon = item.mealType === 0 ? "🌅" : (item.mealType === 1 ? "☀️" : "🌇");
        const dateTag = item.isToday ? "Hôm nay" : item.dateDisplay;
        const noteHtml = item.timeNote
            ? `<div class="small text-primary-emphasis fw-semibold mt-1">⏰ Thời gian muốn ăn: ${this.escapeHtml(item.timeNote)}</div>`
            : "";
        return `
            <div class="p-2 mb-2 rounded border border-info-subtle bg-info bg-opacity-10">
                <div class="d-flex justify-content-between align-items-start gap-2">
                    <div class="fw-bold text-dark">${this.escapeHtml(item.memberName)}</div>
                    <span class="badge bg-light text-dark border text-nowrap">${mealIcon} ${this.escapeHtml(item.mealName)} • ${dateTag}</span>
                </div>
                ${noteHtml}
            </div>
        `;
    }).join("");

    container.innerHTML = `
        <div class="card border-info border-2 shadow-lg bg-white">
            <div class="card-header bg-info text-dark fw-bold d-flex justify-content-between align-items-center py-2 px-3">
                <span>⚡ THÔNG BÁO ĐĂNG KÝ ĂN SỚM (${items.length})</span>
                <button type="button" class="btn btn-sm btn-outline-dark py-0 px-2 fw-semibold"
                    onclick="App.toggleEarlyMealBanner(true)" title="Thu gọn thông báo">
                    Thu gọn
                </button>
            </div>
            <div class="card-body p-2 pb-1" style="max-height: 280px; overflow-y: auto;">
                ${listHtml}
            </div>
        </div>
    `;
},

// ==========================================
// TOAST THÔNG BÁO
// ==========================================
showToast(message, type = "success") {
    const toastContainer = document.getElementById("toastContainer");
    if (!toastContainer) return;

    const id = `toast_${Date.now()}`;
    const toastHtml = `
            <div id="${id}" class="toast align-items-center text-white bg-${type} border-0 mb-2 shadow" role="alert" aria-live="assertive" aria-atomic="true">
                <div class="d-flex">
                    <div class="toast-body">
                        ${message}
                    </div>
                    <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast" aria-label="Close"></button>
                </div>
            </div>
        `;

    toastContainer.insertAdjacentHTML("beforeend", toastHtml);
    const toastEl = document.getElementById(id);
    const toast = new bootstrap.Toast(toastEl, { delay: 4000 });
    toast.show();

    toastEl.addEventListener("hidden.bs.toast", () => {
        toastEl.remove();
    });
},

// ==========================================
// 10. TRANG TRÒ CHUYỆN NỘI BỘ (3 NHÓM CÓ ADMIN)
// ==========================================
goBackFromChat() {
    window.location.hash = AuthService.isAdmin() ? "#admin-stats" : "#meal-register";
},

renderChatView() {
    if (typeof ChatService === "undefined") return;
    const accessibleRooms = ChatService.getAccessibleRooms();
    if (accessibleRooms.length === 0) {
        window.location.hash = "#login";
        return;
    }
    if (!ChatService.canAccessRoom(this.activeChatRoomId)) {
        this.activeChatRoomId = ChatService.getDefaultRoomId();
    }

    // Xóa thông báo đẩy chưa đọc của phòng đang mở
    this.dismissChatPushAlerts(this.activeChatRoomId);

    const notifBtn = document.getElementById("chatEnableNotifBtn");
    if (notifBtn && notifBtn.classList && typeof NotificationService !== "undefined") {
        const perm = NotificationService.getPermission();
        notifBtn.classList.toggle("d-none", perm !== "default" && perm !== "prompt");
    }

    this.renderChatRoomSidebar();
    this.renderChatRoomHeader();
    this.renderChatParticipantsPanel();

    if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.ensureChatRoomSyncStarted === "function") {
        DB.ensureChatRoomSyncStarted(this.activeChatRoomId, (err) => {
            const code = err && err.code ? err.code : "";
            if (code === "permission-denied") {
                this.chatSyncErrorMessage = "Chưa bật quyền đọc nhóm trò chuyện trên Cloud Firestore Rules. Vui lòng báo Admin Publish file firestore.rules mới!";
            } else {
                this.chatSyncErrorMessage = "Kết nối phòng trò chuyện đang tạm gián đoạn.";
            }
            this.renderChatMessages(false);
        });
    }

    this.renderChatMessages(true);
},

selectChatRoom(roomId) {
    if (typeof ChatService === "undefined") return;
    if (!ChatService.canAccessRoom(roomId)) {
        this.showToast("Bạn không thuộc nhóm trò chuyện này!", "warning");
        this.activeChatRoomId = ChatService.getDefaultRoomId();
    } else {
        this.activeChatRoomId = roomId;
    }
    this.chatSyncErrorMessage = "";
    this.isChatParticipantsOpen = false;
    const panel = document.getElementById("chatParticipantsPanel");
    if (panel && panel.classList) panel.classList.add("d-none");

    this.renderChatView();
},

renderChatRoomSidebar() {
    const sidebar = document.getElementById("chatRoomsSidebar");
    const countBadge = document.getElementById("chatAccessibleRoomsCount");
    const rooms = ChatService.getAccessibleRooms();
    if (countBadge) countBadge.textContent = `${rooms.length} nhóm`;
    if (!sidebar) return;

    sidebar.innerHTML = rooms.map(room => {
        const isActive = room.id === this.activeChatRoomId;
        const participants = ChatService.getRoomParticipants(room.id);
        return `
            <button type="button"
                class="btn ${isActive ? "btn-success text-white shadow-sm" : "btn-outline-secondary text-dark bg-white"} chat-room-btn p-3"
                onclick="App.selectChatRoom('${room.id}')">
                <div class="d-flex justify-content-between align-items-center mb-1">
                    <span class="fw-bold">${room.icon} ${this.escapeHtml(room.name)}</span>
                    <span class="badge ${isActive ? "bg-light text-success" : room.badgeClass}">${participants.length} người</span>
                </div>
                <div class="small ${isActive ? "text-white-50" : "text-muted"}">${this.escapeHtml(room.subtitle)}</div>
            </button>
        `;
    }).join("");
},

renderChatRoomHeader() {
    const room = ChatService.getRoomInfo(this.activeChatRoomId);
    const participants = ChatService.getRoomParticipants(room.id);
    const titleEl = document.getElementById("chatRoomTitle");
    const roleBadgeEl = document.getElementById("chatRoomRoleBadge");
    const subEl = document.getElementById("chatRoomSubtitle");
    const countEl = document.getElementById("chatParticipantsCountBadge");

    if (titleEl) titleEl.textContent = `${room.icon} ${room.name}`;
    if (roleBadgeEl) {
        roleBadgeEl.className = `badge ${room.badgeClass}`;
        roleBadgeEl.textContent = room.roleSummary;
    }
    if (subEl) subEl.textContent = room.subtitle;
    if (countEl) countEl.textContent = String(participants.length);
},

toggleChatParticipantsPanel() {
    this.isChatParticipantsOpen = !this.isChatParticipantsOpen;
    const panel = document.getElementById("chatParticipantsPanel");
    if (panel && panel.classList) {
        panel.classList.toggle("d-none", !this.isChatParticipantsOpen);
    }
    if (this.isChatParticipantsOpen) {
        this.renderChatParticipantsPanel();
    }
},

renderChatParticipantsPanel() {
    const listEl = document.getElementById("chatParticipantsList");
    const countEl = document.getElementById("chatParticipantsCountBadge");
    const participants = ChatService.getRoomParticipants(this.activeChatRoomId);
    if (countEl) countEl.textContent = String(participants.length);
    if (!listEl) return;

    listEl.innerHTML = participants.map(p => {
        const nickText = p.nickname ? ` (${this.escapeHtml(p.nickname)})` : "";
        const lockText = p.isActive ? "" : " 🔒";
        return `
            <span class="badge ${p.roleInfo.badgeClass} py-1 px-2">
                ${p.roleInfo.icon} ${this.escapeHtml(p.fullName)}${nickText}${lockText}
            </span>
        `;
    }).join("");
},

renderChatMessages(scrollToBottom = true) {
    const listEl = document.getElementById("chatMessagesList");
    const errEl = document.getElementById("chatErrorAlert");
    if (errEl) {
        let notice = this.chatSyncErrorMessage || "";
        if (!notice && typeof DB !== "undefined" && typeof DB.isBrowserOnline === "function" && !DB.isBrowserOnline()) {
            notice = "📵 Thiết bị đang mất kết nối mạng. Bạn có thể xem tin nhắn đã tải trước đó, nhưng chưa thể gửi tin nhắn mới.";
        }
        if (notice) {
            errEl.textContent = notice;
            if (errEl.classList) errEl.classList.remove("d-none");
        } else {
            errEl.textContent = "";
            if (errEl.classList) errEl.classList.add("d-none");
        }
    }
    if (!listEl) return;

    const messages = ChatService.getMessages(this.activeChatRoomId);
    if (messages.length === 0) {
        listEl.innerHTML = `
            <div class="text-center text-muted my-auto py-5">
                <div class="fs-3 mb-2">💬</div>
                <div>Chưa có tin nhắn nào trong nhóm này. Hãy gửi lời chào đầu tiên!</div>
            </div>
        `;
        return;
    }

    const myKey = ChatService.getSenderKey();
    const isAdmin = AuthService.isAdmin();

    listEl.innerHTML = messages.map(m => {
        const isOwn = m.senderKey === myKey;
        const roleInfo = getRoleInfo(m.senderRole);
        const nickPart = m.senderNickname ? ` (${this.escapeHtml(m.senderNickname)})` : "";
        const timeText = this.formatChatTimestamp(m.createdAt);
        const canDelete = isAdmin || isOwn;
        const deleteBtn = canDelete
            ? `<button type="button" class="btn btn-link btn-sm p-0 ms-2 text-danger text-decoration-none" title="Xóa tin nhắn" onclick="App.handleDeleteChatMessage('${this.escapeHtml(m.id)}')">🗑️</button>`
            : "";

        const hasValidImage = Boolean(m.imageData && ChatService.validateImageDataUrl(m.imageData));
        const imageHtml = hasValidImage
            ? `<img src="${m.imageData}" loading="lazy" decoding="async" class="chat-msg-image img-fluid ${m.text ? "mb-2" : ""}" alt="Hình ảnh đính kèm" onclick="App.showChatImagePreviewModal(this.src)">`
            : "";
        const textHtml = m.text ? `<div>${this.escapeHtml(m.text)}</div>` : "";

        return `
            <div class="chat-msg-row ${isOwn ? "own" : "other"}">
                <div class="small text-muted mb-1 d-flex align-items-center gap-1 flex-wrap">
                    <span class="badge ${roleInfo.badgeClass}" style="font-size: 0.7rem;">${roleInfo.icon} ${this.escapeHtml(roleInfo.label)}</span>
                    <strong class="text-dark">${this.escapeHtml(m.senderName)}${nickPart}</strong>
                    <span>• ${timeText}</span>
                    ${deleteBtn}
                </div>
                <div class="chat-bubble">${imageHtml}${textHtml}</div>
            </div>
        `;
    }).join("");

    if (scrollToBottom) {
        listEl.scrollTop = listEl.scrollHeight;
    }
},

formatChatTimestamp(ts) {
    const d = new Date(Number(ts) || Date.now());
    if (Number.isNaN(d.getTime())) return "";
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    return `${hh}:${mi} ${dd}/${mm}`;
},

handleChatInputKeydown(event) {
    if (event && event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        this.handleSendChatMessage();
    }
},

async handleChatImageSelected(inputEl) {
    const file = inputEl && inputEl.files && inputEl.files[0] ? inputEl.files[0] : null;
    if (!file) return;
    await this.attachCompressedChatImage(file);
    if (inputEl) inputEl.value = "";
},

async handleChatPaste(event) {
    const items = event && event.clipboardData ? event.clipboardData.items : null;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
        if (items[i] && items[i].type && items[i].type.startsWith("image/")) {
            const file = items[i].getAsFile();
            if (file) {
                event.preventDefault();
                await this.attachCompressedChatImage(file);
                break;
            }
        }
    }
},

async attachCompressedChatImage(file) {
    if (typeof ChatService === "undefined" || typeof ChatService.compressImageFile !== "function") return;
    const res = await ChatService.compressImageFile(file);
    if (!res.success) {
        this.showToast(res.message || "Không thể xử lý hình ảnh!", "warning");
        return;
    }
    this.pendingChatImageData = res.dataUrl;

    const previewBox = document.getElementById("chatImagePreviewBox");
    const thumbEl = document.getElementById("chatPendingImageThumb");
    const infoEl = document.getElementById("chatPendingImageInfo");
    if (thumbEl) thumbEl.src = res.dataUrl;
    if (infoEl) {
        const kb = Math.max(1, Math.round((res.dataUrl.length * 0.75) / 1024));
        infoEl.textContent = `${file.name || "Ảnh dán"} (~${kb} KB)`;
    }
    if (previewBox && previewBox.classList) previewBox.classList.remove("d-none");
},

clearPendingChatImage() {
    this.pendingChatImageData = "";
    const previewBox = document.getElementById("chatImagePreviewBox");
    const thumbEl = document.getElementById("chatPendingImageThumb");
    const fileInput = document.getElementById("chatImageInput");
    if (thumbEl) thumbEl.src = "";
    if (fileInput) fileInput.value = "";
    if (previewBox && previewBox.classList) previewBox.classList.add("d-none");
},

showChatImagePreviewModal(src) {
    if (!src) return;
    const imgEl = document.getElementById("chatImageModalImg");
    const dlEl = document.getElementById("chatImageModalDownload");
    if (imgEl) imgEl.src = src;
    if (dlEl) dlEl.href = src;
    const modalEl = document.getElementById("chatImageViewerModal");
    if (modalEl && typeof bootstrap !== "undefined" && bootstrap.Modal) {
        bootstrap.Modal.getOrCreateInstance(modalEl).show();
    }
},

async handleSendChatMessage() {
    const input = document.getElementById("chatMessageInput");
    const sendBtn = document.getElementById("chatSendBtn");
    const text = input ? input.value : "";
    const pendingImage = this.pendingChatImageData || "";
    if (!String(text || "").trim() && !pendingImage) {
        if (input && typeof input.focus === "function") input.focus();
        return;
    }

    const originalHtml = sendBtn ? sendBtn.innerHTML : "📤 Gửi";
    if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.innerHTML = "⏳ Đang gửi...";
    }

    try {
        const res = await ChatService.sendMessageAsync(this.activeChatRoomId, text, pendingImage);
        if (res.success) {
            if (input) input.value = "";
            this.clearPendingChatImage();
            this.chatSyncErrorMessage = "";
            this.renderChatMessages(true);
            if (input && typeof input.focus === "function") input.focus();
        } else {
            this.showToast(res.message || "Không thể gửi tin nhắn!", "danger");
        }
    } finally {
        if (sendBtn) {
            sendBtn.disabled = false;
            sendBtn.innerHTML = originalHtml;
        }
    }
},

handleIncomingChatMessage(roomId, msg) {
    if (!msg || !msg.id || typeof ChatService === "undefined") return;
    if (!AuthService.getCurrentUser() || !ChatService.canAccessRoom(roomId)) return;

    const myKey = ChatService.getSenderKey();
    if (msg.senderKey === myKey) return;
    if (this.notifiedChatMessageIds.has(msg.id)) return;
    this.notifiedChatMessageIds.add(msg.id);

    const roomInfo = ChatService.getRoomInfo(roomId);
    const isViewingSameRoom = this.currentView === "chat" && this.activeChatRoomId === roomId;
    const isPageHidden = typeof document !== "undefined" && Boolean(document.hidden);
    const displayMsgText = (msg.text && msg.text.trim())
        ? (msg.imageData ? `📷 [Ảnh] ${msg.text.trim()}` : msg.text.trim())
        : (msg.imageData ? "📷 Đã gửi một hình ảnh" : "");

    // Phát thông báo trình duyệt + âm thanh khi ở màn hình khác hoặc thu nhỏ trình duyệt
    if (!isViewingSameRoom || isPageHidden) {
        if (typeof NotificationService !== "undefined") {
            if (NotificationService.getPermission() === "granted") {
                const nickPart = msg.senderNickname ? ` (${msg.senderNickname})` : "";
                NotificationService.showBrowserNotification(
                    `💬 ${roomInfo.name}: ${msg.senderName}${nickPart}`,
                    String(displayMsgText).slice(0, 140),
                    {
                        tag: `chat_msg_${msg.id}`,
                        onClick: () => App.openChatRoomFromPush(roomId)
                    }
                );
            } else {
                NotificationService.playReminderChime();
            }
        }
    }

    if (!isViewingSameRoom) {
        this.chatPushAlerts = [
            {
                roomId,
                roomName: roomInfo.name,
                roomIcon: roomInfo.icon,
                roomBadgeClass: roomInfo.badgeClass,
                id: msg.id,
                senderName: msg.senderName,
                senderNickname: msg.senderNickname || "",
                senderRole: msg.senderRole,
                text: displayMsgText,
                createdAt: msg.createdAt
            },
            ...this.chatPushAlerts.filter(a => a.id !== msg.id)
        ].slice(0, 5);

        this.isChatPushMinimized = false;
        this.renderChatPushNotifications();
        this.renderNavbar();
    }
},

openChatRoomFromPush(roomId) {
    if (typeof ChatService !== "undefined" && ChatService.canAccessRoom(roomId)) {
        this.activeChatRoomId = roomId;
    }
    this.dismissChatPushAlerts(roomId);
    if (window.location.hash !== "#chat") {
        window.location.hash = "#chat";
    } else {
        this.showView("chat");
    }
},

dismissChatPushAlerts(roomId = null) {
    if (roomId) {
        this.chatPushAlerts = this.chatPushAlerts.filter(a => a.roomId !== roomId);
    } else {
        this.chatPushAlerts = [];
    }
    this.renderChatPushNotifications();
    this.renderNavbar();
},

toggleChatPushBanner(minimized) {
    this.isChatPushMinimized = Boolean(minimized);
    this.renderChatPushNotifications();
},

renderChatPushNotifications() {
    const container = document.getElementById("chatPushContainer");
    if (!container) return;

    if (!AuthService.getCurrentUser() || this.chatPushAlerts.length === 0) {
        if (container.classList) container.classList.add("d-none");
        container.innerHTML = "";
        return;
    }

    if (container.classList) container.classList.remove("d-none");

    if (this.isChatPushMinimized) {
        container.innerHTML = `
            <div class="d-flex justify-content-end">
                <button type="button" class="btn btn-success text-white fw-bold shadow-lg border border-2 border-white rounded-pill px-3 py-2"
                    onclick="App.toggleChatPushBanner(false)">
                    💬 Tin nhắn mới (${this.chatPushAlerts.length})
                </button>
            </div>
        `;
        return;
    }

    const itemsHtml = this.chatPushAlerts.map(item => {
        const nickPart = item.senderNickname ? ` (${this.escapeHtml(item.senderNickname)})` : "";
        const timeText = this.formatChatTimestamp(item.createdAt);
        const previewText = String(item.text || "").length > 110
            ? `${String(item.text).slice(0, 110)}...`
            : String(item.text || "");
        return `
            <div class="p-2 mb-2 rounded border border-success-subtle bg-success bg-opacity-10">
                <div class="d-flex justify-content-between align-items-start gap-2 mb-1">
                    <span class="badge ${item.roomBadgeClass}">${item.roomIcon} ${this.escapeHtml(item.roomName)}</span>
                    <span class="small text-muted">${timeText}</span>
                </div>
                <div class="fw-bold text-dark small">${this.escapeHtml(item.senderName)}${nickPart}</div>
                <div class="small text-dark mt-1" style="white-space: pre-wrap;">${this.escapeHtml(previewText)}</div>
                <div class="d-flex justify-content-end gap-2 mt-2">
                    <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2"
                        onclick="App.dismissChatPushAlerts('${item.roomId}')">Đã xem</button>
                    <button type="button" class="btn btn-sm btn-success fw-bold py-0 px-2"
                        onclick="App.openChatRoomFromPush('${item.roomId}')">💬 Xem & Trả lời</button>
                </div>
            </div>
        `;
    }).join("");

    const perm = (typeof NotificationService !== "undefined") ? NotificationService.getPermission() : "unsupported";
    const enableNotifHtml = (perm === "default" || perm === "prompt")
        ? `<button type="button" class="btn btn-sm btn-outline-success w-100 fw-semibold mt-1" onclick="App.enableBrowserNotifications()">🔔 Bật thông báo đẩy ra ngoài trình duyệt</button>`
        : "";

    container.innerHTML = `
        <div class="card border-success border-2 shadow-lg bg-white">
            <div class="card-header bg-success text-white fw-bold d-flex justify-content-between align-items-center py-2 px-3">
                <span>💬 TIN NHẮN MỚI (${this.chatPushAlerts.length})</span>
                <div class="d-flex gap-1">
                    <button type="button" class="btn btn-sm btn-outline-light py-0 px-2"
                        onclick="App.toggleChatPushBanner(true)" title="Thu gọn">Thu gọn</button>
                    <button type="button" class="btn btn-sm btn-outline-light py-0 px-2"
                        onclick="App.dismissChatPushAlerts()" title="Đóng tất cả">✕</button>
                </div>
            </div>
            <div class="card-body p-2" style="max-height: 290px; overflow-y: auto;">
                ${itemsHtml}
                ${enableNotifHtml}
            </div>
        </div>
    `;
},

async handleDeleteChatMessage(messageId) {
    const res = await ChatService.deleteMessageAsync(this.activeChatRoomId, messageId);
    if (res.success) {
        this.renderChatMessages(false);
        this.showToast(res.message, "success");
    } else {
        this.showToast(res.message || "Không thể xóa tin nhắn!", "danger");
    }
},

// ==========================================
// 11. BÁO CÁO NGƯỜI BỎ CƠM & ADMIN DUYỆT
// ==========================================
formatViDateDisplay(dateStr) {
    if (!dateStr) return "";
    const parts = String(dateStr).split("-");
    return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : dateStr;
},

buildSkipReportStatusBadge(report) {
    if (!report) return '<span class="badge bg-light text-muted border">Chưa báo cáo</span>';
    if (report.status === "pending") {
        return '<span class="badge bg-warning text-dark">⏳ Chờ Admin duyệt bỏ cơm</span>';
    }
    if (report.status === "approved") {
        return '<span class="badge bg-danger">✅ Admin đã duyệt bỏ cơm</span>';
    }
    return '<span class="badge bg-secondary">❌ Admin đã từ chối</span>';
},

buildSkipReportInlineControl(memberId, dateStr, mealType, statusId, isSkippedMeal = false) {
    if (!AuthService.getCurrentUser() || !dateStr) return "";
    const todayStr = TimeSimulator.getTodayString();
    const existing = (typeof MealService !== "undefined" && typeof MealService.getSkipReportForMeal === "function")
        ? MealService.getSkipReportForMeal(memberId, dateStr, mealType)
        : null;

    if (isSkippedMeal || (existing && existing.status === "approved")) {
        return `<div class="mt-1"><span class="badge bg-danger">🚫 Bỏ cơm</span></div>`;
    }
    if (existing && existing.status === "pending") {
        return `<div class="mt-1 d-print-none"><span class="badge bg-warning text-dark">⏳ Chờ duyệt bỏ cơm</span></div>`;
    }

    const numStatus = Number(statusId);
    const eligibleStatus = numStatus === CONFIG.MEAL_STATUS.ON_TIME.id || numStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id;
    if (!eligibleStatus || dateStr > todayStr) return "";

    return `
        <div class="mt-1 d-print-none">
            <button type="button" class="btn btn-outline-danger btn-sm py-0 px-2"
                style="font-size: 0.75rem;"
                onclick="App.showSkipMealReportModal(${Number(memberId)}, '${dateStr}', ${Number(mealType)})">
                🚩 Báo bỏ cơm
            </button>
        </div>
    `;
},

renderAdminMealsSkipAlert() {
    const alertBox = document.getElementById("adminMealsSkipAlert");
    const btnBadge = document.getElementById("adminMealsSkipBtnBadge");
    if (!AuthService.isAdmin() || typeof AdminService.getPendingSkipReports !== "function") {
        if (btnBadge && btnBadge.classList) btnBadge.classList.add("d-none");
        if (alertBox) {
            if (alertBox.classList) alertBox.classList.add("d-none");
            alertBox.innerHTML = "";
        }
        return;
    }
    const pendingList = AdminService.getPendingSkipReports();
    if (btnBadge) {
        btnBadge.textContent = String(pendingList.length);
        if (btnBadge.classList) btnBadge.classList.toggle("d-none", pendingList.length === 0);
    }
    if (!alertBox) return;
    if (pendingList.length === 0) {
        if (alertBox.classList) alertBox.classList.add("d-none");
        alertBox.innerHTML = "";
        return;
    }
    if (alertBox.classList) alertBox.classList.remove("d-none");
    alertBox.innerHTML = `
        <div class="alert alert-warning border-warning shadow-sm mb-0 d-flex flex-wrap justify-content-between align-items-center gap-2">
            <div>
                <strong>🚩 Có ${pendingList.length} báo cáo bỏ cơm (không ăn) đang chờ Admin duyệt!</strong>
                <div class="small text-dark">Bấm Duyệt để đánh dấu "🚫 Bỏ cơm" &amp; lưu ghi chú (vẫn giữ nguyên trạng thái Ăn đúng giờ / Ăn sau).</div>
            </div>
            <a href="#skip-reports" class="btn btn-danger btn-sm fw-bold">
                👁️ Xem &amp; Duyệt ngay (${pendingList.length})
            </a>
        </div>
    `;
},

renderSkipReportsView(dateStr) {
    const currentUser = AuthService.getCurrentUser();
    if (!currentUser) {
        this.showView("login");
        return;
    }

    const todayStr = TimeSimulator.getTodayString();
    let targetDate = dateStr || this.activeSkipReportDate || todayStr;
    if (targetDate > todayStr) targetDate = todayStr;
    this.activeSkipReportDate = targetDate;

    const dateInput = document.getElementById("skipReportDate");
    if (dateInput) {
        dateInput.max = todayStr;
        dateInput.value = targetDate;
    }

    if (typeof DB !== "undefined" && DB.isCloudReady) {
        DB.ensureDateRegistrationsLoaded(targetDate);
    }

    const isAdmin = AuthService.isAdmin();
    const titleEl = document.getElementById("skipReportsViewTitle");
    const subEl = document.getElementById("skipReportsViewSubtitle");
    const backBtn = document.getElementById("skipReportsBackBtn");
    const adminQueueCard = document.getElementById("skipReportsAdminQueueCard");
    const historyTitleEl = document.getElementById("skipReportsHistoryTitle");

    if (titleEl) {
        titleEl.textContent = isAdmin
            ? "🚩 DUYỆT BÁO BỎ CƠM & ĐÁNH DẤU NGƯỜI BỎ CƠM"
            : "🚩 BÁO NGƯỜI BỎ CƠM (KHÔNG ĂN)";
    }
    if (subEl) {
        subEl.innerHTML = isAdmin
            ? "Xem xét và duyệt các trường hợp bỏ cơm do các tài khoản gửi về, hoặc đánh dấu trực tiếp."
            : "Đánh dấu thành viên đã đăng ký <strong>Ăn đúng giờ</strong> hoặc <strong>Ăn sau</strong> nhưng thực tế bỏ cơm. Báo cáo sẽ được gửi về cho tài khoản <strong>Admin duyệt</strong>.";
    }
    if (backBtn) {
        backBtn.href = isAdmin ? "#admin-stats" : "#meal-register";
    }
    if (adminQueueCard && adminQueueCard.classList) {
        adminQueueCard.classList.toggle("d-none", !isAdmin);
    }
    if (historyTitleEl) {
        historyTitleEl.textContent = isAdmin
            ? "📜 LỊCH SỬ & TRA CỨU BỎ CƠM"
            : "📜 LỊCH SỬ BÁO BỎ CƠM ĐÃ GỬI";
    }

    this.populateSkipHistoryMemberSelect();
    if (isAdmin) {
        this.renderSkipPendingAdminTable();
    }
    this.renderSkipCandidatesTable();
    this.renderSkipReportsHistoryTable();
},

populateSkipHistoryMemberSelect() {
    const selectEl = document.getElementById("skipHistoryMemberSelect");
    if (!selectEl) return;
    const prevVal = selectEl.value;
    const members = (typeof MemberService !== "undefined" && typeof MemberService.getAllMembers === "function")
        ? MemberService.getAllMembers()
        : DB.getMembers();

    const optionsHtml = members.map(m => {
        const nickPart = m.nickname ? ` (${m.nickname})` : "";
        const lockPart = m.isActive === false ? " [Đã khóa]" : "";
        return `<option value="${Number(m.id)}">${this.escapeHtml(m.fullName + nickPart)}${lockPart}</option>`;
    }).join("");
    selectEl.innerHTML = `<option value="">-- Tất cả thành viên --</option>${optionsHtml}`;
    if (prevVal) {
        selectEl.value = prevVal;
    }
},

handleSkipHistorySearchInputChange() {
    const selectEl = document.getElementById("skipHistoryMemberSelect");
    if (selectEl && selectEl.value) {
        selectEl.value = "";
    }
    this.renderSkipReportsHistoryTable();
},

handleSkipHistoryMemberSelectChange(memberId) {
    const inputEl = document.getElementById("skipHistoryMemberSearchInput");
    if (inputEl && memberId) {
        inputEl.value = "";
    }
    if (memberId && typeof DB !== "undefined" && DB.isCloudReady && typeof DB.ensureMemberSkipReportsLoaded === "function") {
        DB.ensureMemberSkipReportsLoaded(Number(memberId));
    }
    this.renderSkipReportsHistoryTable();
},

handleSearchSkipHistory() {
    const selectEl = document.getElementById("skipHistoryMemberSelect");
    const inputEl = document.getElementById("skipHistoryMemberSearchInput");
    const selectedId = selectEl ? selectEl.value : "";
    const query = (inputEl ? inputEl.value : "").trim().toLowerCase();

    if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.ensureMemberSkipReportsLoaded === "function") {
        if (selectedId) {
            DB.ensureMemberSkipReportsLoaded(Number(selectedId));
        } else if (query) {
            const matches = DB.getMembers().filter(m =>
                String(m.fullName || "").toLowerCase().includes(query) ||
                String(m.nickname || "").toLowerCase().includes(query)
            );
            matches.slice(0, 5).forEach(m => DB.ensureMemberSkipReportsLoaded(Number(m.id)));
        }
    }
    this.renderSkipReportsHistoryTable();
},

clearSkipHistorySearch() {
    const inputEl = document.getElementById("skipHistoryMemberSearchInput");
    const selectEl = document.getElementById("skipHistoryMemberSelect");
    const statusEl = document.getElementById("skipHistoryStatusFilter");
    if (inputEl) inputEl.value = "";
    if (selectEl) selectEl.value = "";
    if (statusEl) statusEl.value = "all";
    this.renderSkipReportsHistoryTable();
},

lookupMemberSkipHistory(memberId) {
    if (this.currentView !== "skip-reports") {
        if (typeof window !== "undefined" && window.location) {
            window.location.hash = "#skip-reports";
        }
        this.showView("skip-reports");
    }
    const selectEl = document.getElementById("skipHistoryMemberSelect");
    const inputEl = document.getElementById("skipHistoryMemberSearchInput");
    if (inputEl) inputEl.value = "";
    if (selectEl) selectEl.value = String(Number(memberId));
    if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.ensureMemberSkipReportsLoaded === "function") {
        DB.ensureMemberSkipReportsLoaded(Number(memberId));
    }
    this.renderSkipReportsHistoryTable();
    const card = document.getElementById("skipReportsHistoryCard");
    if (card && typeof card.scrollIntoView === "function") {
        card.scrollIntoView({ behavior: "smooth", block: "start" });
    }
},

handleSkipReportDateChange(newDate) {
    const todayStr = TimeSimulator.getTodayString();
    const cleanDate = (!newDate || newDate > todayStr) ? todayStr : newDate;
    this.activeSkipReportDate = cleanDate;
    this.renderSkipReportsView(cleanDate);
},

renderSkipPendingAdminTable() {
    const tbody = document.getElementById("skipReportsPendingTableBody");
    const badge = document.getElementById("skipReportsPendingBadge");
    if (!tbody) return;

    const pending = AdminService.getPendingSkipReports();
    if (badge) badge.textContent = `${pending.length} chờ duyệt`;

    if (pending.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="text-center text-muted py-4">
                    ✅ Hiện không có báo cáo bỏ cơm nào đang chờ Admin duyệt.
                </td>
            </tr>
        `;
        return;
    }

    tbody.innerHTML = pending.map((r, idx) => {
        const mealInfo = getMealTypeInfo(r.mealType);
        const statusInfo = getMealStatusInfo(r.reportedStatus);
        const memberRoleInfo = getRoleInfo(r.memberRole);
        const reporterRoleInfo = getRoleInfo(r.reporterRole);
        const timeText = this.formatChatTimestamp(r.createdAt);
        return `
            <tr>
                <td>${idx + 1}</td>
                <td>
                    <div class="fw-bold">${this.formatViDateDisplay(r.mealDate)}</div>
                    <span class="badge ${mealInfo.badgeClass}">${mealInfo.name}</span>
                </td>
                <td class="text-start">
                    <div class="fw-bold text-dark">${this.escapeHtml(r.memberName)}</div>
                    <span class="badge ${memberRoleInfo.badgeClass}" style="font-size: 0.7rem;">${memberRoleInfo.icon} ${this.escapeHtml(memberRoleInfo.label)}</span>
                    <button type="button" class="btn btn-link btn-sm p-0 ms-1 text-decoration-none"
                        onclick="App.lookupMemberSkipHistory(${Number(r.memberId)})"
                        title="Tra lịch sử bỏ cơm của thành viên này">
                        📜 Tra lịch sử
                    </button>
                </td>
                <td><span class="badge ${statusInfo.badgeClass}">${statusInfo.name}</span></td>
                <td class="text-start">
                    <div class="fw-semibold">${this.escapeHtml(r.reporterName)}</div>
                    <div class="small text-muted">${reporterRoleInfo.icon} ${this.escapeHtml(reporterRoleInfo.label)} • ${timeText}</div>
                </td>
                <td class="text-start small">${r.note ? this.escapeHtml(r.note) : '<span class="text-muted">-</span>'}</td>
                <td>
                    <div class="d-flex flex-wrap justify-content-center gap-1">
                        <button type="button" class="btn btn-success btn-sm fw-bold"
                            onclick="App.handleAdminReviewSkipReport('${this.escapeHtml(r.id)}', true)">
                            ✅ Duyệt
                        </button>
                        <button type="button" class="btn btn-outline-danger btn-sm fw-bold"
                            onclick="App.handleAdminReviewSkipReport('${this.escapeHtml(r.id)}', false)">
                            ❌ Từ chối
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join("");
},

renderSkipCandidatesTable() {
    const tbody = document.getElementById("skipCandidatesTableBody");
    const countBadge = document.getElementById("skipCandidatesCountBadge");
    if (!tbody) return;

    const targetDate = this.activeSkipReportDate || TimeSimulator.getTodayString();
    const mealFilter = document.getElementById("skipReportMealFilter")?.value || "all";
    const roleFilter = document.getElementById("skipReportRoleFilter")?.value || "all";
    const statusFilter = document.getElementById("skipReportStatusFilter")?.value || "all";
    const searchQuery = (document.getElementById("skipReportSearchInput")?.value || "").trim().toLowerCase();

    let list = MealService.getEligibleSkipCandidates(targetDate, mealFilter);
    if (roleFilter !== "all") {
        list = list.filter(item => item.memberRole === roleFilter);
    }
    if (statusFilter !== "all") {
        list = list.filter(item => Number(item.status) === Number(statusFilter));
    }
    if (searchQuery) {
        list = list.filter(item => item.memberName.toLowerCase().includes(searchQuery));
    }

    if (countBadge) countBadge.textContent = `${list.length} lượt đủ điều kiện`;

    if (list.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="text-center text-muted py-4">
                    Không có thành viên nào đang ở trạng thái Ăn đúng giờ hoặc Ăn sau phù hợp với bộ lọc.
                </td>
            </tr>
        `;
        return;
    }

    const isAdmin = AuthService.isAdmin();
    tbody.innerHTML = list.map((item, idx) => {
        const mealIcon = item.mealType === 0 ? "🌅" : (item.mealType === 1 ? "☀️" : "🌇");
        const rep = item.skipReport;
        let statusHtml = `<span class="badge ${item.statusInfo.badgeClass}">${item.statusInfo.name}</span>`;
        if (item.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id) {
            statusHtml += item.afterMealConfirmed
                ? ' <span class="badge bg-success">✅ Đã ăn</span>'
                : ' <span class="badge bg-danger">⏳ Chưa ăn</span>';
        }

        const reportStateHtml = rep
            ? `<div>${this.buildSkipReportStatusBadge(rep)}</div>
               <div class="small text-muted mt-1">Báo bởi: ${this.escapeHtml(rep.reporterName)}${rep.note ? ` (${this.escapeHtml(rep.note)})` : ""}</div>`
            : '<span class="text-muted small">Chưa có báo cáo</span>';

        let actionHtml = "";
        if (rep && rep.status === "pending") {
            actionHtml = isAdmin
                ? `<div class="d-flex justify-content-center gap-1">
                        <button type="button" class="btn btn-success btn-sm" onclick="App.handleAdminReviewSkipReport('${this.escapeHtml(rep.id)}', true)">✅ Duyệt</button>
                        <button type="button" class="btn btn-outline-danger btn-sm" onclick="App.handleAdminReviewSkipReport('${this.escapeHtml(rep.id)}', false)">❌ Từ chối</button>
                   </div>`
                : '<span class="badge bg-warning text-dark">⏳ Đã gửi Admin</span>';
        } else if (rep && rep.status === "approved") {
            actionHtml = '<span class="badge bg-danger">🚫 Bỏ cơm (Đã duyệt)</span>';
        } else if (rep && rep.status === "rejected" && !isAdmin) {
            actionHtml = '<span class="badge bg-secondary">Admin đã từ chối</span>';
        } else {
            actionHtml = `
                <button type="button" class="btn btn-outline-danger btn-sm fw-bold"
                    onclick="App.showSkipMealReportModal(${item.memberId}, '${item.mealDate}', ${item.mealType})">
                    🚩 Đánh dấu bỏ cơm
                </button>
            `;
        }

        return `
            <tr>
                <td>${idx + 1}</td>
                <td class="text-start fw-bold text-dark">
                    ${this.escapeHtml(item.memberName)}
                    ${isAdmin ? `<button type="button" class="btn btn-link btn-sm p-0 ms-1 text-decoration-none fw-normal" onclick="App.lookupMemberSkipHistory(${Number(item.memberId)})" title="Tra lịch sử bỏ cơm của thành viên này">📜</button>` : ""}
                </td>
                <td><span class="badge ${item.roleInfo.badgeClass}">${item.roleInfo.icon} ${this.escapeHtml(item.roleInfo.label)}</span></td>
                <td><span class="badge bg-light text-dark border">${mealIcon} ${item.mealInfo.name}</span></td>
                <td>${statusHtml}</td>
                <td>${reportStateHtml}</td>
                <td>${actionHtml}</td>
            </tr>
        `;
    }).join("");
},

renderSkipReportsHistoryTable() {
    const tbody = document.getElementById("skipReportsHistoryTableBody");
    const countBadge = document.getElementById("skipReportsHistoryCountBadge");
    const summaryEl = document.getElementById("skipMemberHistorySummary");
    if (!tbody) return;

    const isAdmin = AuthService.isAdmin();
    const myMember = (!isAdmin && typeof AuthService.getCurrentMember === "function") ? AuthService.getCurrentMember() : null;
    const myKey = isAdmin ? "" : (myMember ? `member_${Number(myMember.id)}` : "");

    const selectedMemberId = document.getElementById("skipHistoryMemberSelect")?.value || "";
    const searchQuery = (document.getElementById("skipHistoryMemberSearchInput")?.value || "").trim();
    const statusFilter = document.getElementById("skipHistoryStatusFilter")?.value || "all";

    const summary = MealService.getMemberSkipHistorySummary({
        memberId: selectedMemberId || null,
        searchQuery,
        statusFilter,
        reporterKeyOnly: myKey
    });
    const reports = summary.items;

    if (summaryEl) {
        if (selectedMemberId || searchQuery) {
            const members = DB.getMembers();
            const targetMember = selectedMemberId
                ? members.find(m => Number(m.id) === Number(selectedMemberId))
                : (() => {
                    const q = searchQuery.toLowerCase();
                    const matched = members.filter(m =>
                        String(m.fullName || "").toLowerCase().includes(q) ||
                        String(m.nickname || "").toLowerCase().includes(q)
                    );
                    return matched.length === 1 ? matched[0] : null;
                })();

            let headerLine = "";
            if (targetMember) {
                const rInfo = getRoleInfo(targetMember.role);
                const nickPart = targetMember.nickname ? ` (${this.escapeHtml(targetMember.nickname)})` : "";
                headerLine = `🔍 Lịch sử bỏ cơm của <strong>${this.escapeHtml(targetMember.fullName)}${nickPart}</strong> <span class="badge ${rInfo.badgeClass} ms-1">${rInfo.icon} ${this.escapeHtml(rInfo.label)}</span>`;
            } else {
                headerLine = `🔍 Kết quả tìm kiếm thành viên theo từ khóa <strong>"${this.escapeHtml(searchQuery)}"</strong>`;
            }

            if (summaryEl.classList) summaryEl.classList.remove("d-none");
            summaryEl.innerHTML = `
                <div class="alert alert-light border border-primary shadow-sm mb-0 py-2 px-3">
                    <div class="mb-2">${headerLine}</div>
                    <div class="d-flex flex-wrap gap-2 small">
                        <span class="badge bg-danger fs-6">🚫 Đã duyệt bỏ cơm: ${summary.totalApproved} lần</span>
                        <span class="badge bg-success bg-opacity-75">Ăn đúng giờ bỏ: ${summary.onTimeSkipped}</span>
                        <span class="badge bg-warning text-dark">Ăn sau bỏ: ${summary.afterMealSkipped}</span>
                        <span class="badge bg-light text-dark border">⏳ Chờ duyệt: ${summary.totalPending}</span>
                        <span class="badge bg-light text-muted border">❌ Từ chối: ${summary.totalRejected}</span>
                        <span class="badge bg-secondary">Tổng báo cáo: ${summary.totalAll}</span>
                    </div>
                </div>
            `;
        } else {
            if (summaryEl.classList) summaryEl.classList.add("d-none");
            summaryEl.innerHTML = "";
        }
    }

    if (countBadge) countBadge.textContent = `${reports.length} báo cáo`;

    if (reports.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="text-center text-muted py-4">
                    ${(selectedMemberId || searchQuery) ? "Thành viên này chưa có lịch sử báo bỏ cơm nào." : "Chưa có báo cáo bỏ cơm nào."}
                </td>
            </tr>
        `;
        return;
    }

    tbody.innerHTML = reports.map((r, idx) => {
        const mealInfo = getMealTypeInfo(r.mealType);
        const origStatusInfo = getMealStatusInfo(r.reportedStatus);
        const reviewMeta = r.reviewedAt
            ? `<div class="small text-muted mt-1">${this.escapeHtml(r.reviewedBy || "Admin")} • ${this.formatChatTimestamp(r.reviewedAt)}</div>`
            : "";
        const deleteAction = isAdmin
            ? `<button type="button" class="btn btn-link btn-sm text-danger p-0 mt-1" onclick="App.handleAdminDeleteSkipReport('${this.escapeHtml(r.id)}')">🗑️ Xóa</button>`
            : "";

        return `
            <tr>
                <td>${idx + 1}</td>
                <td>
                    <div class="fw-bold">${this.formatViDateDisplay(r.mealDate)}</div>
                    <span class="badge ${mealInfo.badgeClass}">${mealInfo.name}</span>
                </td>
                <td class="text-start fw-bold text-dark">
                    <button type="button" class="btn btn-link p-0 text-start fw-bold text-dark text-decoration-none"
                        onclick="App.lookupMemberSkipHistory(${Number(r.memberId)})"
                        title="Xem toàn bộ lịch sử bỏ cơm của thành viên này">
                        ${this.escapeHtml(r.memberName)}
                    </button>
                </td>
                <td><span class="badge ${origStatusInfo.badgeClass}">${origStatusInfo.name}</span></td>
                <td class="text-start small">
                    <div class="fw-semibold">${this.escapeHtml(r.reporterName)}</div>
                    <div class="text-muted">${this.formatChatTimestamp(r.createdAt)}</div>
                </td>
                <td class="text-start small">${r.note ? this.escapeHtml(r.note) : '<span class="text-muted">-</span>'}</td>
                <td>
                    ${this.buildSkipReportStatusBadge(r)}
                    ${reviewMeta}
                    ${deleteAction}
                </td>
            </tr>
        `;
    }).join("");
},

showSkipMealReportModal(memberId, dateStr, mealType) {
    if (!AuthService.getCurrentUser()) {
        this.showToast("Vui lòng đăng nhập để sử dụng chức năng này!", "warning");
        return;
    }

    const member = DB.getMembers().find(m => Number(m.id) === Number(memberId) && m.isActive);
    if (!member) {
        this.showToast("Không tìm thấy thành viên hợp lệ!", "danger");
        return;
    }

    const regs = DB.getRegistrations().filter(r =>
        r.mealDate === dateStr &&
        Number(r.mealType) === Number(mealType) &&
        Number(r.memberId) === Number(memberId)
    );
    const reg = regs[0] || null;
    const defaultStatusId = getDefaultMealStatusId(dateStr, Number(mealType), member);
    const effectiveStatus = (reg && reg.status !== null && reg.status !== undefined && Number(reg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
        ? Number(reg.status)
        : defaultStatusId;

    if (effectiveStatus !== CONFIG.MEAL_STATUS.ON_TIME.id && effectiveStatus !== CONFIG.MEAL_STATUS.AFTER_MEAL.id) {
        this.showToast("Chỉ đánh dấu bỏ cơm được khi thành viên đang ở trạng thái Ăn đúng giờ hoặc Ăn sau!", "warning");
        return;
    }

    this.pendingSkipReportTarget = { memberId: Number(memberId), dateStr, mealType: Number(mealType) };

    const mealInfo = getMealTypeInfo(Number(mealType));
    const statusInfo = getMealStatusInfo(effectiveStatus);
    const memberEl = document.getElementById("skipModalMemberName");
    const mealEl = document.getElementById("skipModalMealInfo");
    const statusEl = document.getElementById("skipModalCurrentStatus");
    const noteEl = document.getElementById("skipModalNoteInput");

    if (memberEl) memberEl.textContent = member.fullName;
    if (mealEl) mealEl.textContent = `${mealInfo.name} — Ngày ${this.formatViDateDisplay(dateStr)}`;
    if (statusEl) statusEl.innerHTML = `<span class="badge ${statusInfo.badgeClass}">${statusInfo.name}</span>`;
    if (noteEl) noteEl.value = "";

    const modalEl = document.getElementById("skipMealReportModal");
    if (modalEl && typeof bootstrap !== "undefined" && bootstrap.Modal) {
        bootstrap.Modal.getOrCreateInstance(modalEl).show();
    }
},

async submitSkipMealReportModal() {
    const target = this.pendingSkipReportTarget;
    if (!target) return;

    const note = document.getElementById("skipModalNoteInput")?.value || "";
    const submitBtn = document.getElementById("skipModalSubmitBtn");
    const origHtml = submitBtn ? submitBtn.innerHTML : "";
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = "⏳ Đang gửi...";
    }

    try {
        const res = await MealService.submitSkipReport({
            memberId: target.memberId,
            dateStr: target.dateStr,
            mealType: target.mealType,
            note
        });

        if (!res.success) {
            this.showToast(res.message || "Không thể gửi báo cáo bỏ cơm!", "warning");
            return;
        }

        const modalEl = document.getElementById("skipMealReportModal");
        if (modalEl && typeof bootstrap !== "undefined" && bootstrap.Modal) {
            const modalInstance = bootstrap.Modal.getInstance(modalEl);
            if (modalInstance) modalInstance.hide();
        }
        this.pendingSkipReportTarget = null;
        this.showToast(res.message, "success");
        this.renderNavbar();
        this.refreshCurrentView();
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerHTML = origHtml || "📤 Gửi Admin duyệt";
        }
    }
},

async handleAdminReviewSkipReport(reportId, approve) {
    if (!AuthService.isAdmin()) {
        this.showToast("Chỉ tài khoản Admin mới có quyền duyệt báo cáo!", "danger");
        return;
    }

    const res = await AdminService.reviewSkipReport(reportId, Boolean(approve));
    if (!res.success) {
        this.showToast(res.message || "Không thể xử lý báo cáo lúc này!", "danger");
        return;
    }

    this.showToast(res.message, approve ? "success" : "info");
    this.renderNavbar();
    this.renderAdminMealsSkipAlert();
    this.refreshCurrentView();
},

async handleAdminDeleteSkipReport(reportId) {
    if (!AuthService.isAdmin()) return;
    if (!confirm("Xóa bản ghi báo cáo bỏ cơm này khỏi danh sách?")) return;
    const res = await AdminService.deleteSkipReport(reportId);
    if (res.success) {
        this.showToast(res.message, "info");
        this.renderNavbar();
        this.refreshCurrentView();
    }
}
};

// Khởi chạy khi DOM sẵn sàng
document.addEventListener("DOMContentLoaded", () => {
    App.init();
});
