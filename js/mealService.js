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
    // Thành viên vai trò Cha/Thầy (CONFIG.ROLES.PRIEST): không khóa trước giờ chốt (deadline), chỉ khóa khi đã quá giờ ăn (mealTime) và luôn chặn ngày quá khứ
    checkMealDeadline(dateStr, mealTypeId, roleOrMember = null) {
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

        const resolvedRole = roleOrMember
            ? normalizeMemberRole(typeof roleOrMember === "object" ? roleOrMember.role : roleOrMember)
            : null;
        if (resolvedRole === CONFIG.ROLES.PRIEST) {
            const timeParts = String(mealInfo.mealTime || "00:00").split(":");
            const hh = Number(timeParts[0]) || 0;
            const mm = Number(timeParts[1]) || 0;
            const mealLockDate = new Date(selectedDate);
            mealLockDate.setHours(hh, mm, 0, 0);

            if (selectedDate > todayDate) {
                return {
                    isExpired: false,
                    isDeadlineExempt: true,
                    lockTime: mealInfo.mealTime,
                    deadlineDate: mealLockDate,
                    deadlineText: `Khóa khi đến giờ ăn (${mealInfo.mealTime}) ngày ${TimeSimulator.formatDateTimeDisplay(selectedDate).split(" ")[0]}`,
                    message: null
                };
            }

            const isPastMealTime = now >= mealLockDate;
            return {
                isExpired: isPastMealTime,
                isDeadlineExempt: true,
                lockTime: mealInfo.mealTime,
                deadlineDate: mealLockDate,
                deadlineText: `Khóa khi đến giờ ăn (${mealInfo.mealTime})`,
                message: isPastMealTime ? `Đã quá giờ ăn ${mealInfo.name} (${mealInfo.mealTime}), không thể sửa đăng ký!` : null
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
        const targetMember = DB.getMembers().find(m => Number(m.id) === Number(memberId));
        const isPriestRole = Boolean(targetMember && normalizeMemberRole(targetMember.role) === CONFIG.ROLES.PRIEST);

        const meals = [
            CONFIG.MEAL_TYPES.BREAKFAST,
            CONFIG.MEAL_TYPES.LUNCH,
            CONFIG.MEAL_TYPES.DINNER
        ];

        meals.forEach(meal => {
            const todayDate = new Date(todayStr + "T00:00:00");
            const reminderEndDate = new Date(todayDate);
            reminderEndDate.setHours(meal.reminderEndHour, meal.reminderEndMinute, 0, 0);

            const defaultStatusId = getDefaultMealStatusId(dateStr, meal.id, targetMember);
            const currentReg = registrations.find(r => Number(r.mealType) === Number(meal.id));
            const status = (currentReg && currentReg.status !== null && currentReg.status !== undefined && Number(currentReg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
                ? Number(currentReg.status)
                : defaultStatusId;
            const statusInfo = getMealStatusInfo(status);

            // Nếu đã qua giờ ăn đúng giờ mà thành viên đăng ký Ăn sau vẫn chưa đánh "Đã ăn" -> nhắc ăn sớm & đánh "Đã ăn"
            if (now >= reminderEndDate) {
                if (currentReg && status === CONFIG.MEAL_STATUS.AFTER_MEAL.id && !currentReg.afterMealConfirmed) {
                    const shortMealName = String(meal.name || "").replace(/^Bữa\s+/i, "").toLowerCase();
                    const overdueText = `Bạn chưa ăn bữa ${shortMealName} xin vui lòng ăn sớm nhất có thể và đánh vào mục 'đã ăn'`;
                    reminders.push({
                        mealId: meal.id,
                        mealName: meal.name,
                        mealTime: meal.mealTime,
                        deadline: meal.deadline,
                        isPastDeadline: true,
                        isUrgent: true,
                        isAfterMealPending: true,
                        remainingSeconds: 0,
                        remainingMinutes: 0,
                        timeFormatted: "",
                        plainText: overdueText,
                        text: `<strong class="text-danger">🍽️ ${overdueText}</strong>`
                    });
                }
                return;
            }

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

            // Nhắc nhở thành viên về trạng thái bữa ăn trước giờ khóa (Cha/Thầy không bị khóa giờ nên không cần nhắc hạn chốt)
            if (!isPastDeadline && !isPriestRole) {
                let text = "";
                if (status !== defaultStatusId) {
                    const highlightClass = status === CONFIG.MEAL_STATUS.ON_TIME.id ? "text-success" : "text-danger";
                    text = `Bữa ${meal.name}: Bạn đang chọn <strong class="${highlightClass}">${statusInfo.name}</strong>. Có thể đổi lại trước ${meal.deadline} (còn ${timeFormatted}).`;
                } else if (defaultStatusId === CONFIG.MEAL_STATUS.NO_MEAL.id) {
                    text = `Bữa ${meal.name} (Chủ Nhật): Mặc định là <strong class="text-secondary">Không ăn</strong>. Nếu muốn <strong>Ăn đúng giờ</strong> hoặc <strong>Ăn sau</strong>, vui lòng tự đăng ký trước ${meal.deadline} (còn ${timeFormatted}).`;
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

    // Chuẩn bị (và tùy chọn lưu cục bộ) đăng ký cơm, trả về danh sách các bản ghi vừa thay đổi để đẩy lên Cloud
    prepareAndSaveLocalRegistrations(memberId, dateStr, selections, options = {}) {
        const deferLocalSave = Boolean(options && options.deferLocalSave);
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
        const allRegistrations = deferLocalSave ? DB.getRegistrations().map(r => ({ ...r })) : DB.getRegistrations();
        const changedItems = [];
        let savedCount = 0;
        const nowIso = TimeSimulator.now().toISOString();

        validSelections.forEach(selection => {
            const check = this.checkMealDeadline(dateStr, selection.mealType, targetMember);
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
            if (nextStatus === CONFIG.MEAL_STATUS.EARLY_MEAL.id && normalizeMemberRole(targetMember.role) !== CONFIG.ROLES.PRIEST) {
                errors.push("Chỉ thành viên vai trò Cha/Thầy mới được chọn Ăn sớm!");
                return;
            }
            const canConfirmEaten = nextStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id &&
                this.canConfirmAfterMeal(dateStr, selection.mealType).allowed;
            const nextAfterMealConfirmed = canConfirmEaten
                ? Boolean(selection.afterMealConfirmed)
                : false;
            const supportsTimeNote = nextStatus === CONFIG.MEAL_STATUS.EARLY_MEAL.id ||
                nextStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id;
            const hasExplicitTimeNote = selection.timeNote !== undefined;
            const normalizedTimeNote = supportsTimeNote && hasExplicitTimeNote
                ? (String(selection.timeNote || "").trim() || null)
                : null;

            const defaultStatusId = getDefaultMealStatusId(dateStr, selection.mealType, targetMember);
            if (existingIndex >= 0) {
                const existing = allRegistrations[existingIndex];
                const prevStatus = Number(existing.status);
                const prevAfterMealConfirmed = prevStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id
                    ? Boolean(existing.afterMealConfirmed)
                    : false;
                const prevTimeNote = (existing.lateReason ? String(existing.lateReason).trim() : "") || null;
                const nextTimeNote = supportsTimeNote
                    ? (hasExplicitTimeNote ? normalizedTimeNote : (prevStatus === nextStatus ? prevTimeNote : null))
                    : null;

                if (prevStatus !== nextStatus) {
                    existing.memberId = Number(memberId);
                    existing.mealType = Number(selection.mealType);
                    existing.status = nextStatus;
                    existing.registeredAt = nowIso;
                    existing.registeredBy = selfMemberName;
                    existing.isOverride = false;
                    existing.afterMealConfirmed = nextAfterMealConfirmed;
                    existing.afterMealConfirmedAt = nextAfterMealConfirmed ? nowIso : null;
                    existing.afterMealConfirmedBy = nextAfterMealConfirmed ? selfMemberName : null;
                    existing.afterMealConfirmedByAdmin = false;
                    existing.afterMealDeviceTime = nextAfterMealConfirmed ? new Date().toISOString() : null;
                    existing.afterMealClockSkewMinutes = (nextAfterMealConfirmed && typeof TimeSimulator.isServerTimeSynced === "function" && TimeSimulator.isServerTimeSynced())
                        ? Math.round(TimeSimulator.getClockSkewMs() / 60000)
                        : null;
                    existing.lateReason = nextTimeNote;
                    changedItems.push(existing);
                } else {
                    let updatedSameStatus = false;
                    if (
                        nextStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id &&
                        selection.afterMealConfirmed !== undefined &&
                        nextAfterMealConfirmed !== prevAfterMealConfirmed
                    ) {
                        existing.afterMealConfirmed = nextAfterMealConfirmed;
                        existing.afterMealConfirmedAt = nextAfterMealConfirmed ? nowIso : null;
                        existing.afterMealConfirmedBy = nextAfterMealConfirmed ? selfMemberName : null;
                        existing.afterMealConfirmedByAdmin = false;
                        existing.afterMealDeviceTime = nextAfterMealConfirmed ? new Date().toISOString() : null;
                        existing.afterMealClockSkewMinutes = (nextAfterMealConfirmed && typeof TimeSimulator.isServerTimeSynced === "function" && TimeSimulator.isServerTimeSynced())
                            ? Math.round(TimeSimulator.getClockSkewMs() / 60000)
                            : null;
                        updatedSameStatus = true;
                    }
                    if (supportsTimeNote && hasExplicitTimeNote && nextTimeNote !== prevTimeNote) {
                        existing.lateReason = nextTimeNote;
                        existing.registeredAt = nowIso;
                        updatedSameStatus = true;
                    }
                    if (updatedSameStatus) {
                        changedItems.push(existing);
                    }
                }
            } else if (nextStatus !== defaultStatusId) {
                // Chỉ tạo bản ghi mới khi khác mặc định để lưu & tải nhanh hơn (ngày thường khác Ăn đúng giờ; riêng trưa Chủ Nhật khác Không ăn)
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
                    afterMealConfirmed: nextAfterMealConfirmed,
                    afterMealConfirmedAt: nextAfterMealConfirmed ? nowIso : null,
                    afterMealConfirmedBy: nextAfterMealConfirmed ? selfMemberName : null,
                    afterMealConfirmedByAdmin: false,
                    afterMealDeviceTime: nextAfterMealConfirmed ? new Date().toISOString() : null,
                    afterMealClockSkewMinutes: (nextAfterMealConfirmed && typeof TimeSimulator.isServerTimeSynced === "function" && TimeSimulator.isServerTimeSynced())
                        ? Math.round(TimeSimulator.getClockSkewMs() / 60000)
                        : null,
                    lateReason: normalizedTimeNote
                };
                allRegistrations.push(newRecord);
                changedItems.push(newRecord);
            }
            savedCount++;
        });

        if (changedItems.length > 0 && !deferLocalSave) {
            // Chỉ ghi vào cache cục bộ ngay nếu không ở chế độ chờ xác nhận Cloud
            DB.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, allRegistrations);
        }

        return {
            success: errors.length === 0,
            savedCount,
            changedItems,
            nextAllRegistrations: allRegistrations,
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

    // Kiểm tra đã qua giờ ăn đúng giờ chưa (chỉ khi qua giờ ăn đúng giờ mới được đánh Đã ăn)
    canConfirmAfterMeal(dateStr, mealTypeId) {
        const mealInfo = getMealTypeInfo(mealTypeId);
        const now = TimeSimulator.now();

        const selectedDate = new Date(dateStr + "T00:00:00");
        const todayStr = TimeSimulator.getTodayString();
        const todayDate = new Date(todayStr + "T00:00:00");

        if (selectedDate > todayDate) {
            return {
                allowed: false,
                mealTime: mealInfo.mealTime,
                message: `Chưa đến giờ ăn ${mealInfo.name} (${mealInfo.mealTime}). Chỉ được phép đánh Đã ăn sau ${mealInfo.mealTime}!`
            };
        }

        if (selectedDate < todayDate) {
            return {
                allowed: true,
                mealTime: mealInfo.mealTime,
                message: null
            };
        }

        const timeParts = String(mealInfo.mealTime || "00:00").split(":");
        const hh = Number(timeParts[0]) || 0;
        const mm = Number(timeParts[1]) || 0;

        const mealStartDate = new Date(todayDate);
        mealStartDate.setHours(hh, mm, 0, 0);

        if (now < mealStartDate) {
            return {
                allowed: false,
                mealTime: mealInfo.mealTime,
                mealStartDate,
                message: `Chưa qua giờ ăn ${mealInfo.name} (${mealInfo.mealTime}). Chỉ được phép đánh Đã ăn sau ${mealInfo.mealTime}!`
            };
        }

        return {
            allowed: true,
            mealTime: mealInfo.mealTime,
            mealStartDate,
            message: null
        };
    },

    // Xác nhận tình trạng đã ăn / chưa ăn cho bữa đã báo Ăn sau (thực hiện được kể cả sau giờ khóa đăng ký; mặc định chỉ được đánh Đã ăn sau giờ ăn đúng giờ, trừ khi Admin đánh hộ với bypassTimeCheck: true)
    confirmAfterMealStatus(memberId, dateStr, mealType, hasEaten, options = {}) {
        if (!memberId || !dateStr) {
            return { success: false, changed: false, message: "Thông tin xác nhận không hợp lệ!" };
        }

        const bypassTimeCheck = Boolean(options && options.bypassTimeCheck);
        const deferLocalSave = Boolean(options && options.deferLocalSave);
        const targetMember = DB.getMembers().find(m => Number(m.id) === Number(memberId));
        if (!targetMember || !targetMember.isActive) {
            return {
                success: false,
                changed: false,
                message: bypassTimeCheck
                    ? "Thành viên không tồn tại hoặc tài khoản đang bị khóa!"
                    : "Tài khoản của bạn đã bị khóa, vui lòng liên hệ quản trị viên (admin) để được mở khóa."
            };
        }

        const nextConfirmed = Boolean(hasEaten);
        if (nextConfirmed && !bypassTimeCheck) {
            const mealTimeCheck = this.canConfirmAfterMeal(dateStr, mealType);
            if (!mealTimeCheck.allowed) {
                return {
                    success: false,
                    changed: false,
                    message: mealTimeCheck.message
                };
            }
        }

        const allRegistrations = deferLocalSave ? DB.getRegistrations().map(r => ({ ...r })) : DB.getRegistrations();
        const existingIndex = allRegistrations.findIndex(r =>
            Number(r.memberId) === Number(memberId) &&
            r.mealDate === dateStr &&
            Number(r.mealType) === Number(mealType)
        );

        if (existingIndex < 0 || Number(allRegistrations[existingIndex].status) !== CONFIG.MEAL_STATUS.AFTER_MEAL.id) {
            return {
                success: false,
                changed: false,
                message: "Bữa ăn này chưa được lưu ở trạng thái Ăn sau!"
            };
        }

        const existing = allRegistrations[existingIndex];
        const prevConfirmed = Boolean(existing.afterMealConfirmed);

        if (nextConfirmed === prevConfirmed) {
            return {
                success: true,
                changed: false,
                record: existing,
                memberName: targetMember.fullName,
                message: nextConfirmed ? "Đã xác nhận: Đã ăn." : "Trạng thái hiện tại: Chưa ăn."
            };
        }

        const nowIso = TimeSimulator.now().toISOString();
        existing.afterMealConfirmed = nextConfirmed;
        existing.afterMealConfirmedAt = nextConfirmed ? nowIso : null;
        existing.afterMealConfirmedBy = nextConfirmed
            ? (options && options.confirmedBy ? options.confirmedBy : targetMember.fullName)
            : null;
        existing.afterMealConfirmedByAdmin = nextConfirmed ? Boolean(bypassTimeCheck) : false;
        existing.afterMealDeviceTime = nextConfirmed ? new Date().toISOString() : null;
        existing.afterMealClockSkewMinutes = (nextConfirmed && typeof TimeSimulator.isServerTimeSynced === "function" && TimeSimulator.isServerTimeSynced())
            ? Math.round(TimeSimulator.getClockSkewMs() / 60000)
            : null;
        const actorLabel = (options && options.confirmedBy) ? options.confirmedBy : targetMember.fullName;
        if (nextConfirmed) {
            existing.afterMealLastConfirmedAt = nowIso;
            existing.afterMealLastConfirmedBy = actorLabel;
        } else {
            existing.afterMealLastRevertedAt = nowIso;
            existing.afterMealLastRevertedBy = actorLabel;
        }

        if (!deferLocalSave) {
            DB.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, allRegistrations);
        }

        return {
            success: true,
            changed: true,
            record: existing,
            nextAllRegistrations: allRegistrations,
            memberName: targetMember.fullName,
            message: nextConfirmed ? "✅ Đã xác nhận: Đã ăn cơm xong!" : "⏳ Đã cập nhật lại trạng thái: Chưa ăn."
        };
    },

    // Lấy danh sách những người đăng ký Ăn sau theo từng bữa trong ngày (chỉ hiển thị cho tài khoản đang đăng ký Ăn sau ở bữa đó)
    getAfterMealPeersForMemberDate(memberId, dateStr) {
        if (!memberId || !dateStr) {
            return { allowed: false, meals: [] };
        }

        const numericMemberId = Number(memberId);
        const allMembers = DB.getMembers();
        const currentMember = allMembers.find(m => Number(m.id) === numericMemberId);
        if (!currentMember || !currentMember.isActive) {
            return { allowed: false, meals: [] };
        }

        const viewerRole = normalizeMemberRole(currentMember.role);
        const viewerRoleInfo = getRoleInfo(currentMember.role);
        // Chỉ lấy thành viên đang hoạt động có cùng vai trò (Cha/Thầy chỉ xem Cha/Thầy; Dự tu chỉ xem Dự tu)
        const sameRoleMembers = allMembers.filter(m =>
            m.isActive && normalizeMemberRole(m.role) === viewerRole
        );
        const dateRegs = DB.getRegistrations().filter(r => r.mealDate === dateStr);
        const mealDefs = [
            CONFIG.MEAL_TYPES.BREAKFAST,
            CONFIG.MEAL_TYPES.LUNCH,
            CONFIG.MEAL_TYPES.DINNER
        ];

        const meals = [];
        mealDefs.forEach(meal => {
            const selfReg = dateRegs.find(r =>
                Number(r.memberId) === numericMemberId &&
                Number(r.mealType) === Number(meal.id) &&
                Number(r.status) === CONFIG.MEAL_STATUS.AFTER_MEAL.id
            );

            if (!selfReg) {
                return;
            }

            const afterMealRegs = dateRegs.filter(r =>
                Number(r.mealType) === Number(meal.id) &&
                Number(r.status) === CONFIG.MEAL_STATUS.AFTER_MEAL.id
            );

            const peers = [];
            sameRoleMembers.forEach(m => {
                const reg = afterMealRegs.find(r => Number(r.memberId) === Number(m.id));
                if (!reg) return;

                const normalizedRole = normalizeMemberRole(m.role);
                peers.push({
                    memberId: Number(m.id),
                    memberName: m.fullName,
                    role: normalizedRole,
                    roleInfo: getRoleInfo(m.role),
                    department: m.department || "",
                    isSelf: Number(m.id) === numericMemberId,
                    afterMealConfirmed: Boolean(reg.afterMealConfirmed),
                    afterMealConfirmedAt: reg.afterMealConfirmedAt || null,
                    afterMealConfirmedBy: reg.afterMealConfirmedBy || null,
                    afterMealConfirmedByAdmin: Boolean(reg.afterMealConfirmedByAdmin),
                    lateReason: reg.lateReason || null
                });
            });

            // Ưu tiên người Chưa ăn lên trên, sau đó theo tên A-Z
            peers.sort((a, b) => {
                const eatenOrderA = a.afterMealConfirmed ? 1 : 0;
                const eatenOrderB = b.afterMealConfirmed ? 1 : 0;
                if (eatenOrderA !== eatenOrderB) return eatenOrderA - eatenOrderB;
                return a.memberName.localeCompare(b.memberName, "vi");
            });

            const eatenCount = peers.filter(p => p.afterMealConfirmed).length;
            const totalCount = peers.length;

            meals.push({
                mealInfo: meal,
                totalCount,
                eatenCount,
                notEatenCount: totalCount - eatenCount,
                peers
            });
        });

        return {
            allowed: meals.length > 0,
            viewerRole,
            viewerRoleInfo,
            meals
        };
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

            const isAfterMeal = Number(r.status) === CONFIG.MEAL_STATUS.AFTER_MEAL.id;
            return {
                ...r,
                memberName: defaultMemberName,
                registeredBy,
                isOverride,
                afterMealConfirmed: isAfterMeal ? Boolean(r.afterMealConfirmed) : false,
                afterMealConfirmedAt: isAfterMeal ? (r.afterMealConfirmedAt || null) : null,
                afterMealConfirmedBy: isAfterMeal ? (r.afterMealConfirmedBy || null) : null,
                afterMealConfirmedByAdmin: isAfterMeal ? Boolean(r.afterMealConfirmedByAdmin) : false,
                afterMealClockSkewMinutes: isAfterMeal && r.afterMealClockSkewMinutes !== undefined ? r.afterMealClockSkewMinutes : null,
                isSkippedMeal: Boolean(r.isSkippedMeal),
                skipReportNote: r.skipReportNote || "",
                mealInfo: getMealTypeInfo(r.mealType),
                statusInfo: getMealStatusInfo(r.status)
            };
        });
    },

    // ==========================================
    // BÁO CÁO NGƯỜI BỎ CƠM (CHỜ ADMIN DUYỆT)
    // ==========================================
    getSkipReports() {
        const list = (typeof DB !== "undefined" && typeof DB.getSkipReports === "function")
            ? DB.getSkipReports()
            : [];
        return [...list].sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    },

    getSkipReportKey(memberId, dateStr, mealType) {
        return `${dateStr}_${Number(memberId)}_${Number(mealType)}`;
    },

    getSkipReportForMeal(memberId, dateStr, mealType) {
        const key = this.getSkipReportKey(memberId, dateStr, mealType);
        return this.getSkipReports().find(r =>
            r && (r.id === key || (Number(r.memberId) === Number(memberId) && r.mealDate === dateStr && Number(r.mealType) === Number(mealType)))
        ) || null;
    },

    // Chỉ lấy các thành viên đang có trạng thái "Ăn đúng giờ" hoặc "Ăn sau" để đánh dấu bỏ cơm
    getEligibleSkipCandidates(dateStr, mealTypeFilter = "all") {
        const activeMembers = DB.getMembers().filter(m => m.isActive);
        const registrations = DB.getRegistrations().filter(r => r.mealDate === dateStr);
        const reportsMap = new Map();
        this.getSkipReports()
            .filter(r => r && r.mealDate === dateStr)
            .forEach(r => {
                reportsMap.set(this.getSkipReportKey(r.memberId, r.mealDate, r.mealType), r);
            });

        const mealTypes = [
            CONFIG.MEAL_TYPES.BREAKFAST,
            CONFIG.MEAL_TYPES.LUNCH,
            CONFIG.MEAL_TYPES.DINNER
        ].filter(m => mealTypeFilter === "all" || Number(m.id) === Number(mealTypeFilter));

        const results = [];
        mealTypes.forEach(meal => {
            activeMembers.forEach(member => {
                const defaultStatusId = getDefaultMealStatusId(dateStr, meal.id, member);
                const reg = registrations.find(r => Number(r.mealType) === Number(meal.id) && Number(r.memberId) === Number(member.id));
                const effectiveStatus = (reg && reg.status !== null && reg.status !== undefined && Number(reg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
                    ? Number(reg.status)
                    : defaultStatusId;

                const key = this.getSkipReportKey(member.id, dateStr, meal.id);
                const existingReport = reportsMap.get(key) || null;

                const isEligibleStatus =
                    effectiveStatus === CONFIG.MEAL_STATUS.ON_TIME.id ||
                    effectiveStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id;

                // Nếu Admin vừa duyệt xong thì trạng thái chuyển sang Không ăn, vẫn giữ hiển thị trong ngày nếu muốn theo dõi badge "Đã duyệt"
                if (!isEligibleStatus && !(existingReport && existingReport.status === "approved")) {
                    return;
                }

                results.push({
                    memberId: Number(member.id),
                    memberName: member.fullName,
                    memberRole: normalizeMemberRole(member.role),
                    roleInfo: getRoleInfo(member.role),
                    mealDate: dateStr,
                    mealType: meal.id,
                    mealInfo: meal,
                    status: effectiveStatus,
                    statusInfo: getMealStatusInfo(effectiveStatus),
                    afterMealConfirmed: effectiveStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id ? Boolean(reg && reg.afterMealConfirmed) : false,
                    lateReason: reg && reg.lateReason ? reg.lateReason : "",
                    skipReport: existingReport
                });
            });
        });

        results.sort((a, b) => {
            if (a.mealType !== b.mealType) return a.mealType - b.mealType;
            const roleA = a.memberRole === CONFIG.ROLES.PRIEST ? 0 : 1;
            const roleB = b.memberRole === CONFIG.ROLES.PRIEST ? 0 : 1;
            if (roleA !== roleB) return roleA - roleB;
            return a.memberName.localeCompare(b.memberName, "vi");
        });

        return results;
    },

    async submitSkipReport({ memberId, dateStr, mealType, note = "" }) {
        const currentUser = (typeof AuthService !== "undefined" && typeof AuthService.getCurrentUser === "function")
            ? AuthService.getCurrentUser()
            : null;
        if (!currentUser) {
            return { success: false, message: "Vui lòng đăng nhập tài khoản để đánh dấu bỏ cơm!" };
        }

        if (!memberId || !dateStr || ![0, 1, 2].includes(Number(mealType))) {
            return { success: false, message: "Thông tin bữa ăn hoặc thành viên không hợp lệ!" };
        }

        const todayStr = TimeSimulator.getTodayString();
        if (dateStr > todayStr) {
            return { success: false, message: "Chỉ có thể đánh dấu bỏ cơm cho ngày hôm nay hoặc những ngày đã qua!" };
        }

        const targetMember = DB.getMembers().find(m => Number(m.id) === Number(memberId) && m.isActive);
        if (!targetMember) {
            return { success: false, message: "Không tìm thấy thành viên đang hoạt động!" };
        }

        const regs = DB.getRegistrations().filter(r =>
            r.mealDate === dateStr &&
            Number(r.mealType) === Number(mealType) &&
            Number(r.memberId) === Number(memberId)
        );
        const reg = regs[0] || null;
        const defaultStatusId = getDefaultMealStatusId(dateStr, Number(mealType), targetMember);
        const effectiveStatus = (reg && reg.status !== null && reg.status !== undefined && Number(reg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
            ? Number(reg.status)
            : defaultStatusId;

        if (effectiveStatus !== CONFIG.MEAL_STATUS.ON_TIME.id && effectiveStatus !== CONFIG.MEAL_STATUS.AFTER_MEAL.id) {
            return {
                success: false,
                message: "Chỉ có thể đánh dấu bỏ cơm khi thành viên đang ở trạng thái Ăn đúng giờ hoặc Ăn sau!"
            };
        }

        const existing = this.getSkipReportForMeal(memberId, dateStr, mealType);
        if (existing) {
            if (existing.status === "pending") {
                return { success: false, message: "Trường hợp này đã được báo bỏ cơm và đang chờ Admin duyệt!" };
            }
            if (existing.status === "approved") {
                return { success: false, message: "Trường hợp này đã được Admin duyệt bỏ cơm trước đó!" };
            }
            if (existing.status === "rejected" && normalizeMemberRole(currentUser.role) !== CONFIG.ROLES.ADMIN) {
                return { success: false, message: "Báo cáo cho bữa ăn này đã được Admin xem xét từ chối trước đó!" };
            }
        }

        const isAdmin = normalizeMemberRole(currentUser.role) === CONFIG.ROLES.ADMIN;
        const reporterMember = (!isAdmin && typeof AuthService.getCurrentMember === "function")
            ? AuthService.getCurrentMember()
            : null;
        if (!isAdmin && (!reporterMember || !reporterMember.isActive)) {
            return { success: false, message: "Tài khoản của bạn đã bị khóa hoặc chưa liên kết thành viên!" };
        }

        const reportId = this.getSkipReportKey(memberId, dateStr, mealType);
        const reportObj = {
            id: reportId,
            memberId: Number(memberId),
            memberName: targetMember.fullName,
            memberRole: normalizeMemberRole(targetMember.role),
            mealDate: dateStr,
            mealType: Number(mealType),
            reportedStatus: effectiveStatus,
            status: "pending",
            reporterKey: isAdmin ? "admin" : `member_${Number(reporterMember.id)}`,
            reporterMemberId: reporterMember ? Number(reporterMember.id) : 0,
            reporterName: isAdmin
                ? (currentUser.fullName || "Quản Trị Viên Hệ Thống")
                : reporterMember.fullName,
            reporterRole: normalizeMemberRole(currentUser.role),
            note: String(note || "").trim().slice(0, 300),
            createdAt: TimeSimulator.now().getTime(),
            reviewedAt: null,
            reviewedBy: null,
            reviewNote: ""
        };

        if (typeof DB !== "undefined" && typeof DB.isPublicCloudMode === "function" && DB.isPublicCloudMode() && (!DB.isCloudReady || !DB.isBrowserOnline())) {
            return {
                success: false,
                message: "Chưa kết nối được máy chủ Cloud Firestore. Vui lòng bật mạng để gửi báo cáo về Admin!"
            };
        }

        if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.saveSkipReportToCloud === "function") {
            const cloudRes = await DB.saveSkipReportToCloud(reportObj);
            if (!cloudRes.ok) {
                return {
                    success: false,
                    message: cloudRes.message || "Không thể gửi báo cáo bỏ cơm lên máy chủ lúc này!"
                };
            }
        }

        const currentList = this.getSkipReports().filter(r => r && r.id !== reportId);
        currentList.unshift(reportObj);
        DB.saveSkipReportsLocal(currentList);

        return {
            success: true,
            report: reportObj,
            message: `✅ Đã gửi báo cáo bỏ cơm cho ${targetMember.fullName} về tài khoản Admin duyệt!`
        };
    },

    getMemberSkipHistorySummary({ memberId = null, searchQuery = "", statusFilter = "all", reporterKeyOnly = "" } = {}) {
        const allMembers = DB.getMembers();
        const membersById = new Map(allMembers.map(m => [Number(m.id), m]));
        const q = String(searchQuery || "").trim().toLowerCase();

        let list = this.getSkipReports();
        if (reporterKeyOnly) {
            list = list.filter(r => r && r.reporterKey === reporterKeyOnly);
        }
        if (memberId !== null && memberId !== "" && !Number.isNaN(Number(memberId))) {
            const targetId = Number(memberId);
            list = list.filter(r => r && Number(r.memberId) === targetId);
        } else if (q) {
            list = list.filter(r => {
                if (!r) return false;
                const mem = membersById.get(Number(r.memberId));
                const nick = mem && mem.nickname ? String(mem.nickname).toLowerCase() : "";
                return String(r.memberName || "").toLowerCase().includes(q) || nick.includes(q);
            });
        }

        const totalApproved = list.filter(r => r.status === "approved").length;
        const totalPending = list.filter(r => r.status === "pending").length;
        const totalRejected = list.filter(r => r.status === "rejected").length;
        const onTimeSkipped = list.filter(r => r.status === "approved" && Number(r.reportedStatus) === CONFIG.MEAL_STATUS.ON_TIME.id).length;
        const afterMealSkipped = list.filter(r => r.status === "approved" && Number(r.reportedStatus) === CONFIG.MEAL_STATUS.AFTER_MEAL.id).length;

        const filteredItems = (statusFilter && statusFilter !== "all")
            ? list.filter(r => r && r.status === statusFilter)
            : list;

        return {
            items: filteredItems,
            totalAll: list.length,
            totalApproved,
            totalPending,
            totalRejected,
            onTimeSkipped,
            afterMealSkipped
        };
    }
};
