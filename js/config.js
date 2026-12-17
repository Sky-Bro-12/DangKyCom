/**
 * config.js - Các hằng số cấu hình hệ thống đăng ký cơm
 */

const CONFIG = {
    APP_NAME: "Hệ Thống Đăng Ký Cơm",
    VERSION: "2.0-Frontend",

    // Vai trò người dùng (Phân cấp: Admin duy nhất, Cha, Dự tu)
    ROLES: {
        ADMIN: "Admin",
        PRIEST: "Cha",
        MEMBER: "Dự tu"
    },

    // Các bữa ăn trong ngày
    MEAL_TYPES: {
        BREAKFAST: {
            id: 0,
            key: "Breakfast",
            name: "Bữa sáng",
            mealTime: "06:30",
            deadline: "04:30",
            deadlineHour: 4,
            deadlineMinute: 30,
            reminderEnd: "06:30",
            reminderEndHour: 6,
            reminderEndMinute: 30,
            badgeClass: "bg-success",
            cardBorder: "border-success"
        },
        LUNCH: {
            id: 1,
            key: "Lunch",
            name: "Bữa trưa",
            mealTime: "11:00",
            deadline: "09:00",
            deadlineHour: 9,
            deadlineMinute: 0,
            reminderEnd: "11:00",
            reminderEndHour: 11,
            reminderEndMinute: 0,
            badgeClass: "bg-primary",
            cardBorder: "border-primary"
        },
        DINNER: {
            id: 2,
            key: "Dinner",
            name: "Bữa chiều",
            mealTime: "17:00",
            deadline: "15:00",
            deadlineHour: 15,
            deadlineMinute: 0,
            reminderEnd: "17:00",
            reminderEndHour: 17,
            reminderEndMinute: 0,
            badgeClass: "bg-warning text-dark",
            cardBorder: "border-warning"
        }
    },

    // Trạng thái đăng ký cơm
    MEAL_STATUS: {
        ON_TIME: {
            id: 0,
            key: "OnTime",
            name: "Ăn đúng giờ",
            badgeClass: "bg-success text-white"
        },
        NO_MEAL: {
            id: 1,
            key: "NoMeal",
            name: "Không ăn",
            badgeClass: "bg-secondary text-white"
        },
        AFTER_MEAL: {
            id: 2,
            key: "AfterMeal",
            name: "Ăn sau",
            badgeClass: "bg-warning text-dark"
        },
        EARLY_MEAL: {
            id: 4,
            key: "EarlyMeal",
            name: "Ăn sớm",
            badgeClass: "bg-info text-dark"
        },
        NOT_REGISTERED: {
            id: 3,
            key: "NotRegistered",
            name: "Chưa đăng ký - Quá hạn",
            badgeClass: "bg-danger text-white"
        }
    },

    // Các khóa lưu trữ LocalStorage
    STORAGE_KEYS: {
        MEMBERS: "meal_app_members",
        USERS: "meal_app_users",
        REGISTRATIONS: "meal_app_registrations",
        HISTORIES: "meal_app_histories",
        CURRENT_USER: "meal_app_current_user",
        MEAL_DEADLINES: "meal_app_meal_deadlines",
        MEAL_TIMES: "meal_app_meal_times",
        CHAT_MESSAGES: "meal_app_chat_messages",
        SKIP_REPORTS: "meal_app_skip_reports",
        PUSH_WORKER_URL: "meal_app_push_worker_url",
        PUSH_DEVICE_ID: "meal_app_push_device_id"
    }
};

// Áp dụng giờ khóa tùy chỉnh (nếu Admin có sửa thủ công) vào CONFIG.MEAL_TYPES
function applyMealDeadlines(deadlinesMap) {
    if (!deadlinesMap || typeof deadlinesMap !== "object") return;
    Object.values(CONFIG.MEAL_TYPES).forEach(meal => {
        const raw = deadlinesMap[meal.id] ?? deadlinesMap[String(meal.id)];
        if (typeof raw === "string" && /^\d{1,2}:\d{2}$/.test(raw.trim())) {
            const [hhStr, mmStr] = raw.trim().split(":");
            const hh = Number(hhStr);
            const mm = Number(mmStr);
            if (Number.isInteger(hh) && Number.isInteger(mm) && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
                meal.deadline = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
                meal.deadlineHour = hh;
                meal.deadlineMinute = mm;
            }
        }
    });
}

// Lấy map giờ khóa hiện tại theo ID bữa ăn ("0", "1", "2")
function getMealDeadlinesMap() {
    const map = {};
    Object.values(CONFIG.MEAL_TYPES).forEach(meal => {
        map[String(meal.id)] = meal.deadline;
    });
    return map;
}

// Áp dụng giờ ăn tùy chỉnh (nếu Admin có sửa thủ công) vào CONFIG.MEAL_TYPES
function applyMealTimes(mealTimesMap) {
    if (!mealTimesMap || typeof mealTimesMap !== "object") return;
    Object.values(CONFIG.MEAL_TYPES).forEach(meal => {
        const raw = mealTimesMap[meal.id] ?? mealTimesMap[String(meal.id)];
        if (typeof raw === "string" && /^\d{1,2}:\d{2}$/.test(raw.trim())) {
            const [hhStr, mmStr] = raw.trim().split(":");
            const hh = Number(hhStr);
            const mm = Number(mmStr);
            if (Number.isInteger(hh) && Number.isInteger(mm) && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
                const formatted = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
                meal.mealTime = formatted;
                meal.reminderEnd = formatted;
                meal.reminderEndHour = hh;
                meal.reminderEndMinute = mm;
            }
        }
    });
}

// Lấy map giờ ăn hiện tại theo ID bữa ăn ("0", "1", "2")
function getMealTimesMap() {
    const map = {};
    Object.values(CONFIG.MEAL_TYPES).forEach(meal => {
        map[String(meal.id)] = meal.mealTime;
    });
    return map;
}

// Helper lấy thông tin MealType theo id hoặc key
function getMealTypeInfo(type) {
    if (typeof type === "number") {
        return Object.values(CONFIG.MEAL_TYPES).find(m => m.id === type) || CONFIG.MEAL_TYPES.BREAKFAST;
    }
    return CONFIG.MEAL_TYPES[type?.toUpperCase()] ||
        Object.values(CONFIG.MEAL_TYPES).find(m => m.key === type) ||
        CONFIG.MEAL_TYPES.BREAKFAST;
}

// Helper chuẩn hóa vai trò (Chuyển dữ liệu cũ "Member" hoặc trống sang "Dự tu", "Cha"/"Cha/Thầy" sang PRIEST)
function normalizeMemberRole(role) {
    if (!role) return CONFIG.ROLES.MEMBER;
    const clean = String(role).trim().toLowerCase();
    if (clean === "admin") return CONFIG.ROLES.ADMIN;
    if (clean === "cha" || clean === "cha/thầy" || clean === "cha/thay" || clean === "priest") return CONFIG.ROLES.PRIEST;
    return CONFIG.ROLES.MEMBER;
}

// Helper lấy thông tin hiển thị cho vai trò
function getRoleInfo(role) {
    const normalized = normalizeMemberRole(role);
    if (normalized === CONFIG.ROLES.ADMIN) {
        return { value: CONFIG.ROLES.ADMIN, label: "Admin", icon: "🛡️", badgeClass: "bg-danger text-white" };
    }
    if (normalized === CONFIG.ROLES.PRIEST) {
        return { value: CONFIG.ROLES.PRIEST, label: "Cha/Thầy", icon: "⛪", badgeClass: "bg-primary text-white" };
    }
    return { value: CONFIG.ROLES.MEMBER, label: "Dự tu", icon: "👤", badgeClass: "bg-info text-dark" };
}

// Helper kiểm tra ngày YYYY-MM-DD có phải Chủ Nhật hay không
function isSundayDateString(dateStr) {
    if (!dateStr || typeof dateStr !== "string") return false;
    const parts = dateStr.split("-");
    if (parts.length !== 3) return false;
    const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    return !Number.isNaN(d.getTime()) && d.getDay() === 0;
}

// Helper lấy trạng thái mặc định của từng bữa theo ngày và vai trò
// Trưa Chủ Nhật: Cha/Thầy mặc định Ăn đúng giờ; Dự tu (hoặc mặc định chung) mặc định Không ăn
function getDefaultMealStatus(dateStr, mealTypeId, roleOrMember = null) {
    if (isSundayDateString(dateStr) && Number(mealTypeId) === CONFIG.MEAL_TYPES.LUNCH.id) {
        const resolvedRole = roleOrMember
            ? normalizeMemberRole(typeof roleOrMember === "object" ? roleOrMember.role : roleOrMember)
            : null;
        if (resolvedRole === CONFIG.ROLES.PRIEST) {
            return CONFIG.MEAL_STATUS.ON_TIME;
        }
        return CONFIG.MEAL_STATUS.NO_MEAL;
    }
    return CONFIG.MEAL_STATUS.ON_TIME;
}

function getDefaultMealStatusId(dateStr, mealTypeId, roleOrMember = null) {
    return getDefaultMealStatus(dateStr, mealTypeId, roleOrMember).id;
}

// Helper lấy thông tin MealStatus theo id hoặc key (Mặc định: Ăn đúng giờ)
function getMealStatusInfo(status) {
    if (typeof status === "number") {
        return Object.values(CONFIG.MEAL_STATUS).find(s => s.id === status) || CONFIG.MEAL_STATUS.ON_TIME;
    }
    return CONFIG.MEAL_STATUS[status?.toUpperCase()] ||
        Object.values(CONFIG.MEAL_STATUS).find(s => s.key === status) ||
        CONFIG.MEAL_STATUS.ON_TIME;
}
