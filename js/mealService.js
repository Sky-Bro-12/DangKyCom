/**
 * mealService.js - Nghiệp vụ đăng ký cơm của Thành viên
 */

const MealService = {
    // Lấy thông tin đăng ký của thành viên trong ngày
    getMemberRegistrationsForDate(memberId, dateStr) {
        const registrations = DB.getRegistrations();
        return registrations.filter(r =>
            Number(r.memberId) === Number(memberId) &&
            r.mealDate === dateStr
        );
    },

    // Kiểm tra thời hạn đăng ký của một bữa ăn cụ thể
    // dateStr: "YYYY-MM-DD", mealTypeId: 0, 1, 2
    checkMealDeadline(dateStr, mealTypeId) {
        const mealInfo = getMealTypeInfo(mealTypeId);
        const now = TimeSimulator.now();

        const selectedDate = new Date(dateStr + "T00:00:00");
        const todayStr = TimeSimulator.getTodayString();
        const todayDate = new Date(todayStr + "T00:00:00");

        // Không cho phép đăng ký cho ngày trong quá khứ
        if (selectedDate < todayDate) {
            return {
                isExpired: true,
                message: "Không thể đăng ký cho ngày đã qua!"
            };
        }

        // Nếu là ngày tương lai thì vẫn còn hạn
        if (selectedDate > todayDate) {
            return {
                isExpired: false,
                deadlineText: `Khóa lúc ${mealInfo.deadline} ngày ${TimeSimulator.formatDateTimeDisplay(selectedDate).split(" ")[0]}`
            };
        }

        // Nếu là ngày hôm nay: Kiểm tra theo giờ chốt
        const deadlineDate = new Date(todayDate);
        deadlineDate.setHours(mealInfo.deadlineHour, mealInfo.deadlineMinute, 0, 0);

        const isExpired = now >= deadlineDate;

        return {
            isExpired,
            deadlineDate,
            deadlineText: `Khóa lúc ${mealInfo.deadline}`,
            message: isExpired ? `Đã hết hạn đăng ký ${mealInfo.name} (Khóa lúc ${mealInfo.deadline})!` : null
        };
    },

    // Lấy danh sách các thông báo nhắc nhở thành viên
    getReminders(memberId, dateStr) {
        const reminders = [];
        const todayStr = TimeSimulator.getTodayString();

        // Chỉ hiển thị nhắc nhở cho ngày hôm nay
        if (dateStr !== todayStr) {
            return reminders;
        }

        const now = TimeSimulator.now();
        const registrations = this.getMemberRegistrationsForDate(memberId, dateStr);

        const meals = [
            CONFIG.MEAL_TYPES.BREAKFAST,
            CONFIG.MEAL_TYPES.LUNCH,
            CONFIG.MEAL_TYPES.DINNER
        ];

        meals.forEach(meal => {
            const todayDate = new Date(todayStr + "T00:00:00");
            const reminderEndDate = new Date(todayDate);
            reminderEndDate.setHours(meal.reminderEndHour, meal.reminderEndMinute, 0, 0);

            // Không nhắc nếu đã qua giờ kết thúc nhắc nhở (giờ ăn)
            if (now >= reminderEndDate) {
                return;
            }

            const currentReg = registrations.find(r => r.mealType === meal.id);
            const status = currentReg ? currentReg.status : CONFIG.MEAL_STATUS.ON_TIME.id;
            const statusInfo = getMealStatusInfo(status);

            const deadlineDate = new Date(todayDate);
            deadlineDate.setHours(meal.deadlineHour, meal.deadlineMinute, 0, 0);

            const diffMs = deadlineDate - now;
            const isPastDeadline = diffMs <= 0;
            const remainingSeconds = Math.max(0, Math.floor(diffMs / 1000));
            const remainingMinutes = Math.floor(remainingSeconds / 60);
            const remainingSecs = remainingSeconds % 60;
            const isUrgent = !isPastDeadline && remainingMinutes < 30;

            let timeFormatted = "";
            if (!isPastDeadline) {
                if (remainingMinutes >= 60) {
                    const hours = Math.floor(remainingMinutes / 60);
                    const mins = remainingMinutes % 60;
                    timeFormatted = `${hours} giờ ${mins} phút`;
                } else {
                    timeFormatted = `${remainingMinutes} phút ${remainingSecs} giây`;
                }
            }

            // Nhắc nhở thành viên về trạng thái bữa ăn trước giờ khóa
            if (!isPastDeadline) {
                let text = "";
                if (currentReg && currentReg.status !== CONFIG.MEAL_STATUS.ON_TIME.id) {
                    text = `Bữa ${meal.name}: Bạn đang chọn <strong class="text-danger">${statusInfo.name}</strong>. Có thể đổi lại trước ${meal.deadline} (còn ${timeFormatted}).`;
                } else {
                    text = `Bữa ${meal.name}: Mặc định là <strong class="text-success">Ăn đúng giờ</strong>. Nếu cần đổi sang Ăn sau hoặc Không ăn, vui lòng chọn trước ${meal.deadline} (còn ${timeFormatted}).`;
                }

                reminders.push({
                    mealId: meal.id,
                    mealName: meal.name,
                    deadline: meal.deadline,
                    deadlineDate,
                    isPastDeadline,
                    isUrgent,
                    remainingSeconds,
                    remainingMinutes,
                    timeFormatted,
                    text
                });
            }
        });

        return reminders;
    },

    // Chuẩn bị và lưu đăng ký vào bộ nhớ cục bộ, trả về danh sách các bản ghi vừa thay đổi để đẩy lên Cloud
    prepareAndSaveLocalRegistrations(memberId, dateStr, selections) {
        if (!memberId) {
            return { success: false, errors: ["Thông tin thành viên không hợp lệ!"], changedItems: [] };
        }

        const targetMember = DB.getMembers().find(m => Number(m.id) === Number(memberId));
        if (!targetMember || !targetMember.isActive) {
            return {
                success: false,
                errors: ["Tài khoản của bạn đã bị khóa, vui lòng liên hệ quản trị viên (admin) để được mở khóa."],
                changedItems: []
            };
        }

        const todayStr = TimeSimulator.getTodayString();
        const selectedDate = new Date(dateStr + "T00:00:00");
        const todayDate = new Date(todayStr + "T00:00:00");

        if (selectedDate < todayDate) {
            return { success: false, errors: ["Không thể đăng ký cho ngày đã qua!"], changedItems: [] };
        }

        const validSelections = selections.filter(s => s.status !== null && s.status !== undefined);
        if (validSelections.length === 0) {
            return { success: false, errors: ["Vui lòng chọn trạng thái cho ít nhất một bữa ăn!"], changedItems: [] };
        }

        const errors = [];
        const allRegistrations = DB.getRegistrations();
        const changedItems = [];
        let savedCount = 0;
        const nowIso = TimeSimulator.now().toISOString();

        validSelections.forEach(selection => {
            const check = this.checkMealDeadline(dateStr, selection.mealType);
            if (check.isExpired) {
                errors.push(check.message || `Đã hết hạn đăng ký bữa ${getMealTypeInfo(selection.mealType).name}!`);
                return;
            }

            // Tìm bản ghi hiện có
            const existingIndex = allRegistrations.findIndex(r =>
                Number(r.memberId) === Number(memberId) &&
                r.mealDate === dateStr &&
                Number(r.mealType) === Number(selection.mealType)
            );

            const selfMemberName = targetMember ? targetMember.fullName : "Thành viên";
            const nextStatus = Number(selection.status);
            if (existingIndex >= 0) {
                const prevStatus = Number(allRegistrations[existingIndex].status);
                if (prevStatus !== nextStatus) {
                    allRegistrations[existingIndex].memberId = Number(memberId);
                    allRegistrations[existingIndex].mealType = Number(selection.mealType);
                    allRegistrations[existingIndex].status = nextStatus;
                    allRegistrations[existingIndex].registeredAt = nowIso;
                    allRegistrations[existingIndex].registeredBy = selfMemberName;
                    allRegistrations[existingIndex].isOverride = false;
                    changedItems.push(allRegistrations[existingIndex]);
                }
            } else if (nextStatus !== CONFIG.MEAL_STATUS.ON_TIME.id) {
                // Chỉ tạo bản ghi mới khi khác mặc định (Ăn sau hoặc Không ăn) để lưu & tải nhanh hơn
                const newId = allRegistrations.length > 0 ?
                    Math.max(...allRegistrations.map(r => Number(r.id) || 0)) + 1 : 1;

                const newRecord = {
                    id: newId,
                    memberId: Number(memberId),
                    mealDate: dateStr,
                    mealType: Number(selection.mealType),
                    status: nextStatus,
                    registeredAt: nowIso,
                    registeredBy: selfMemberName,
                    isOverride: false,
                    lateReason: null
                };
                allRegistrations.push(newRecord);
                changedItems.push(newRecord);
            }
            savedCount++;
        });

        if (changedItems.length > 0) {
            // Lưu ngay vào cache cục bộ
            DB.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, allRegistrations);
        }

        return {
            success: errors.length === 0,
            savedCount,
            changedItems,
            errors
        };
    },

    // Lưu đăng ký cơm cho thành viên và chờ xác nhận đồng bộ lên Cloud Firestore
    async saveRegistrationsAsync(memberId, dateStr, selections) {
        const localRes = this.prepareAndSaveLocalRegistrations(memberId, dateStr, selections);
        if (localRes.changedItems.length === 0) {
            return { ...localRes, syncedToCloud: true, noChangeNeeded: true };
        }

        if (!DB.isCloudReady) {
            DB.queuePendingRegistrations(localRes.changedItems);
            return { ...localRes, syncedToCloud: false };
        }

        const cloudRes = await DB.saveRegistrationItemsToCloud(localRes.changedItems);
        return {
            ...localRes,
            syncedToCloud: !!cloudRes.synced,
            cloudReason: cloudRes.reason || null
        };
    },

    // Giữ bản đồng bộ tương thích ngược (chỉ đẩy đúng các bản ghi vừa thay đổi lên Cloud)
    saveRegistrations(memberId, dateStr, selections) {
        const localRes = this.prepareAndSaveLocalRegistrations(memberId, dateStr, selections);
        if (localRes.changedItems.length > 0) {
            DB.saveRegistrationItemsToCloud(localRes.changedItems);
        }
        return localRes;
    },

    // Lấy lịch sử đăng ký của thành viên
    getMemberHistory(memberId, dateFilter = null) {
        const numericMemberId = Number(memberId);
        const registrations = DB.getRegistrations().filter(r => Number(r.memberId) === numericMemberId);
        const members = DB.getMembers();
        const member = members.find(m => Number(m.id) === numericMemberId);
        const overrideHistories = DB.getHistories()
            .filter(h => Number(h.memberId) === numericMemberId && h.actionType === "OVERRIDE")
            .sort((a, b) => String(b.actionAt || "").localeCompare(String(a.actionAt || "")));

        let filtered = registrations;
        if (dateFilter) {
            filtered = filtered.filter(r => r.mealDate === dateFilter);
        }

        // Sắp xếp ngày giảm dần, bữa ăn tăng dần
        filtered.sort((a, b) => {
            if (a.mealDate !== b.mealDate) {
                return b.mealDate.localeCompare(a.mealDate);
            }
            return a.mealType - b.mealType;
        });

        const defaultMemberName = member ? member.fullName : "Thành viên";

        return filtered.map(r => {
            let registeredBy = r.registeredBy || "";
            let isOverride = Boolean(r.isOverride);

            if (!registeredBy) {
                const matchedOverride = overrideHistories.find(
                    h => h.mealDate === r.mealDate && Number(h.mealType) === Number(r.mealType)
                );
                if (matchedOverride) {
                    registeredBy = matchedOverride.actorName || "Quản Trị Viên";
                    isOverride = true;
                } else if (r.lateReason) {
                    registeredBy = "Quản Trị Viên";
                    isOverride = true;
                } else {
                    registeredBy = defaultMemberName;
                    isOverride = false;
                }
            }

            return {
                ...r,
                memberName: defaultMemberName,
                registeredBy,
                isOverride,
                mealInfo: getMealTypeInfo(r.mealType),
                statusInfo: getMealStatusInfo(r.status)
            };
        });
    }
};
