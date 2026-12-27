/**
 * adminService.js - Nghiệp vụ Quản trị viên (Đăng ký thay, Thống kê, Lịch sử can thiệp)
 */

const AdminService = {
    // Lấy danh sách đăng ký cơm theo ngày (Mặc định tất cả thành viên là Ăn đúng giờ)
    getRegistrationsByDate(dateStr) {
        const registrations = DB.getRegistrations().filter(r => r.mealDate === dateStr);
        const members = DB.getMembers().filter(m => m.isActive);

        const mealTypes = [
            CONFIG.MEAL_TYPES.BREAKFAST,
            CONFIG.MEAL_TYPES.LUNCH,
            CONFIG.MEAL_TYPES.DINNER
        ];

        const results = [];
        mealTypes.forEach(meal => {
            members.forEach(member => {
                const defaultStatusId = getDefaultMealStatusId(dateStr, meal.id, member);
                const reg = registrations.find(r => Number(r.mealType) === Number(meal.id) && Number(r.memberId) === Number(member.id));
                const status = (reg && reg.status !== null && reg.status !== undefined && Number(reg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
                    ? Number(reg.status)
                    : defaultStatusId;
                const isAfterMeal = status === CONFIG.MEAL_STATUS.AFTER_MEAL.id;

                results.push({
                    id: reg ? reg.id : `default_${dateStr}_${member.id}_${meal.id}`,
                    memberId: member.id,
                    mealDate: dateStr,
                    mealType: meal.id,
                    status: status,
                    afterMealConfirmed: isAfterMeal ? Boolean(reg && reg.afterMealConfirmed) : false,
                    afterMealConfirmedAt: isAfterMeal && reg ? (reg.afterMealConfirmedAt || null) : null,
                    afterMealConfirmedBy: isAfterMeal && reg ? (reg.afterMealConfirmedBy || null) : null,
                    afterMealConfirmedByAdmin: isAfterMeal && reg ? Boolean(reg.afterMealConfirmedByAdmin) : false,
                    afterMealDeviceTime: isAfterMeal && reg ? (reg.afterMealDeviceTime || null) : null,
                    afterMealClockSkewMinutes: isAfterMeal && reg && reg.afterMealClockSkewMinutes !== undefined ? reg.afterMealClockSkewMinutes : null,
                    afterMealLastConfirmedAt: isAfterMeal && reg ? (reg.afterMealLastConfirmedAt || null) : null,
                    afterMealLastConfirmedBy: isAfterMeal && reg ? (reg.afterMealLastConfirmedBy || null) : null,
                    afterMealLastRevertedAt: isAfterMeal && reg ? (reg.afterMealLastRevertedAt || null) : null,
                    afterMealLastRevertedBy: isAfterMeal && reg ? (reg.afterMealLastRevertedBy || null) : null,
                    isSkippedMeal: Boolean(reg && reg.isSkippedMeal),
                    skipReportNote: reg && reg.skipReportNote ? reg.skipReportNote : "",
                    registeredAt: reg ? reg.registeredAt : null,
                    lateReason: reg ? reg.lateReason : null,
                    memberName: member.fullName,
                    memberRole: normalizeMemberRole(member.role),
                    roleInfo: getRoleInfo(member.role),
                    memberIsActive: member.isActive,
                    mealInfo: meal,
                    statusInfo: getMealStatusInfo(status),
                    isDefault: !reg
                });
            });
        });

        // Sắp xếp theo bữa ăn, sau đó vai trò (Cha trước Dự tu), rồi theo tên thành viên
        results.sort((a, b) => {
            if (a.mealType !== b.mealType) {
                return a.mealType - b.mealType;
            }
            const roleOrderA = a.memberRole === CONFIG.ROLES.PRIEST ? 0 : 1;
            const roleOrderB = b.memberRole === CONFIG.ROLES.PRIEST ? 0 : 1;
            if (roleOrderA !== roleOrderB) {
                return roleOrderA - roleOrderB;
            }
            return a.memberName.localeCompare(b.memberName, "vi");
        });

        return results;
    },

    // Kiểm tra điều kiện cho phép đăng ký thay (Admin được phép thực hiện trước và sau khi quá hạn khóa đăng ký)
    canOverride(dateStr, mealTypeId) {
        if (!dateStr || Number.isNaN(new Date(dateStr + "T00:00:00").getTime())) {
            return { allowed: false, message: "Ngày đăng ký thay không hợp lệ!" };
        }
        return { allowed: true };
    },

    // Thực hiện đăng ký thay (Override)
    overrideRegistration({ memberId, dateStr, mealType, newStatus, reason, actorName, actorUserId }) {
        // Kiểm tra trạng thái hợp lệ (Không được chọn trạng thái "Chưa đăng ký - Quá hạn")
        if (Number(newStatus) === CONFIG.MEAL_STATUS.NOT_REGISTERED.id) {
            return {
                success: false,
                message: "Không thể chọn trạng thái 'Chưa đăng ký - Quá hạn' khi đăng ký thay!"
            };
        }

        // Kiểm tra lý do bắt buộc
        const cleanReason = (reason || "").trim();
        if (!cleanReason) {
            return {
                success: false,
                message: "Vui lòng nhập lý do đăng ký thay!"
            };
        }

        // Kiểm tra thành viên
        const member = DB.getMembers().find(m => m.id === Number(memberId) && m.isActive);
        if (!member) {
            return {
                success: false,
                message: "Thành viên không tồn tại hoặc đã ngừng hoạt động!"
            };
        }

        // Kiểm tra hạn chốt
        const checkDeadline = this.canOverride(dateStr, mealType);
        if (!checkDeadline.allowed) {
            return {
                success: false,
                message: checkDeadline.message
            };
        }

        const nowIso = TimeSimulator.now().toISOString();
        const allRegistrations = DB.getRegistrations();
        const allHistories = DB.getHistories();

        // Tìm đăng ký hiện tại
        const existingIndex = allRegistrations.findIndex(r =>
            Number(r.memberId) === Number(memberId) &&
            r.mealDate === dateStr &&
            Number(r.mealType) === Number(mealType)
        );

        let oldStatus = null;
        let updatedRegRecord = null;

        const registeredByName = actorName || "Quản Trị Viên";
        const isNextAfterMeal = Number(newStatus) === CONFIG.MEAL_STATUS.AFTER_MEAL.id;
        if (existingIndex >= 0) {
            const existing = allRegistrations[existingIndex];
            oldStatus = existing.status;
            const keepConfirmed = isNextAfterMeal && Number(oldStatus) === CONFIG.MEAL_STATUS.AFTER_MEAL.id;
            existing.memberId = Number(memberId);
            existing.mealType = Number(mealType);
            existing.status = Number(newStatus);
            existing.registeredAt = nowIso;
            existing.registeredBy = registeredByName;
            existing.isOverride = true;
            existing.afterMealConfirmed = keepConfirmed ? Boolean(existing.afterMealConfirmed) : false;
            existing.afterMealConfirmedAt = keepConfirmed ? (existing.afterMealConfirmedAt || null) : null;
            existing.afterMealConfirmedBy = keepConfirmed ? (existing.afterMealConfirmedBy || null) : null;
            existing.afterMealConfirmedByAdmin = keepConfirmed ? Boolean(existing.afterMealConfirmedByAdmin) : false;
            existing.afterMealDeviceTime = keepConfirmed ? (existing.afterMealDeviceTime || null) : null;
            existing.afterMealClockSkewMinutes = keepConfirmed && existing.afterMealClockSkewMinutes !== undefined ? existing.afterMealClockSkewMinutes : null;
            existing.lateReason = cleanReason;
            updatedRegRecord = existing;
        } else {
            const newRegId = allRegistrations.length > 0 ?
                Math.max(...allRegistrations.map(r => Number(r.id) || 0)) + 1 : 1;

            updatedRegRecord = {
                id: newRegId,
                memberId: Number(memberId),
                mealDate: dateStr,
                mealType: Number(mealType),
                status: Number(newStatus),
                registeredAt: nowIso,
                registeredBy: registeredByName,
                isOverride: true,
                afterMealConfirmed: false,
                afterMealConfirmedAt: null,
                afterMealConfirmedBy: null,
                afterMealConfirmedByAdmin: false,
                afterMealDeviceTime: null,
                afterMealClockSkewMinutes: null,
                lateReason: cleanReason
            };
            allRegistrations.push(updatedRegRecord);
        }

        // Ghi nhận Lịch sử thay đổi (Audit Log)
        const newHistoryId = allHistories.length > 0 ?
            Math.max(...allHistories.map(h => Number(h.id) || 0)) + 1 : 1;

        const newHistoryRecord = {
            id: newHistoryId,
            memberId: Number(memberId),
            mealDate: dateStr,
            mealType: Number(mealType),
            oldStatus: oldStatus,
            newStatus: Number(newStatus),
            actorName: actorName || "Quản Trị Viên",
            actorUserId: actorUserId || "admin",
            actionAt: nowIso,
            reason: cleanReason
        };
        allHistories.push(newHistoryRecord);

        // Lưu cục bộ và chỉ đẩy bản ghi đăng ký + lịch sử vừa sửa lên Cloud
        DB.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, allRegistrations);
        if (updatedRegRecord) {
            DB.saveRegistrationItemsToCloud([updatedRegRecord]);
        }
        DB.set(CONFIG.STORAGE_KEYS.HISTORIES, allHistories);
        DB.saveSingleDocToCloud("histories", String(newHistoryRecord.id), newHistoryRecord);

        return {
            success: true,
            message: `Đã lưu đăng ký cơm thay cho ${member.fullName} thành công!`
        };
    },

    // Admin xác nhận "Đã ăn" / "Chưa ăn" hộ thành viên báo Ăn sau (được phép kể cả khi chưa đến giờ ăn đúng giờ)
    confirmAfterMealForMember(memberId, dateStr, mealType, hasEaten, actorName = "Quản Trị Viên") {
        if (typeof AuthService !== "undefined" && typeof AuthService.isAdmin === "function" && !AuthService.isAdmin()) {
            return {
                success: false,
                changed: false,
                message: "Chỉ tài khoản Admin mới có quyền xác nhận ăn sau hộ thành viên trước giờ ăn!"
            };
        }

        const res = MealService.confirmAfterMealStatus(memberId, dateStr, mealType, hasEaten, {
            bypassTimeCheck: true,
            confirmedBy: actorName || "Quản Trị Viên"
        });

        if (res.success && res.changed) {
            const mealInfo = getMealTypeInfo(Number(mealType));
            const memberLabel = res.memberName || "thành viên";
            res.message = Boolean(hasEaten)
                ? `✅ Admin đã xác nhận "Đã ăn" ${mealInfo.name} hộ ${memberLabel}!`
                : `⏳ Admin đã chuyển ${mealInfo.name} của ${memberLabel} về "Chưa ăn".`;
        }

        return res;
    },

    // Lấy lịch sử đăng ký thay (Audit Log)
    getHistories(dateStr) {
        const histories = DB.getHistories().filter(h => h.mealDate === dateStr);
        const members = DB.getMembers();

        const results = histories.map(h => {
            const member = members.find(m => m.id === h.memberId);
            return {
                ...h,
                memberName: member ? member.fullName : `Thành viên #${h.memberId}`,
                memberRole: member ? normalizeMemberRole(member.role) : null,
                mealInfo: getMealTypeInfo(h.mealType),
                oldStatusInfo: h.oldStatus !== null && h.oldStatus !== undefined ? getMealStatusInfo(h.oldStatus) : null,
                newStatusInfo: getMealStatusInfo(h.newStatus)
            };
        });

        // Sắp xếp thời điểm thao tác mới nhất lên đầu
        results.sort((a, b) => new Date(b.actionAt) - new Date(a.actionAt));
        return results;
    },

    // Thống kê số lượng suất ăn theo ngày (có thể lọc riêng theo vai trò "Cha" hoặc "Dự tu")
    getStatistics(dateStr, roleFilter = null) {
        let activeMembers = DB.getMembers().filter(m => m.isActive);
        if (roleFilter) {
            const targetRole = normalizeMemberRole(roleFilter);
            activeMembers = activeMembers.filter(m => normalizeMemberRole(m.role) === targetRole);
        }
        const totalMembers = activeMembers.length;
        const registrations = DB.getRegistrations().filter(r => r.mealDate === dateStr);

        const mealTypes = [
            CONFIG.MEAL_TYPES.BREAKFAST,
            CONFIG.MEAL_TYPES.LUNCH,
            CONFIG.MEAL_TYPES.DINNER
        ];

        return mealTypes.map(meal => {
            const mealRegistrations = registrations.filter(r => Number(r.mealType) === Number(meal.id));

            let onTimeCount = 0;
            let earlyMealCount = 0;
            let afterMealCount = 0;
            let noMealCount = 0;

            activeMembers.forEach(m => {
                const defaultStatusId = getDefaultMealStatusId(dateStr, meal.id, m);
                const reg = mealRegistrations.find(r => Number(r.memberId) === Number(m.id));
                const effectiveStatus = (reg && reg.status !== null && reg.status !== undefined && Number(reg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
                    ? Number(reg.status)
                    : defaultStatusId;

                if (effectiveStatus === CONFIG.MEAL_STATUS.ON_TIME.id) {
                    onTimeCount++;
                } else if (effectiveStatus === CONFIG.MEAL_STATUS.EARLY_MEAL.id) {
                    earlyMealCount++;
                } else if (effectiveStatus === CONFIG.MEAL_STATUS.AFTER_MEAL.id) {
                    afterMealCount++;
                } else {
                    noMealCount++;
                }
            });

            // Tổng số người dự kiến ăn = Ăn đúng giờ + Ăn sớm + Ăn sau
            const totalEatingCount = onTimeCount + earlyMealCount + afterMealCount;

            return {
                mealDate: dateStr,
                mealType: meal.id,
                mealInfo: meal,
                role: roleFilter ? normalizeMemberRole(roleFilter) : null,
                totalMembers,
                onTimeCount,
                earlyMealCount,
                afterMealCount,
                noMealCount,
                notRegisteredCount: 0,
                totalEatingCount
            };
        });
    },

    // Lấy thống kê tách riêng hoàn toàn giữa vai trò "Cha" và "Dự tu" (không gộp tổng suất)
    getRoleStatisticsBundle(dateStr) {
        return {
            priestStats: this.getStatistics(dateStr, CONFIG.ROLES.PRIEST),
            memberStats: this.getStatistics(dateStr, CONFIG.ROLES.MEMBER)
        };
    },

    // ==========================================
    // BÁO CÁO & XỬ LÝ DANH SÁCH BÁO NGHỈ / ĂN SAU
    // ==========================================

    // Lấy danh sách thành viên báo khác mặc định (Cha/Thầy luôn mặc định Ăn đúng giờ; Dự tu ngày thường: Ăn đúng giờ, trưa Chủ Nhật: Không ăn)
    getSpecialMealMembers(dateStr, mealTypeId) {
        const activeMembers = DB.getMembers().filter(m => m.isActive);
        const registrations = DB.getRegistrations().filter(r => 
            r.mealDate === dateStr && 
            Number(r.mealType) === Number(mealTypeId)
        );

        return activeMembers.filter(m => {
            const defaultStatusId = getDefaultMealStatusId(dateStr, mealTypeId, m);
            const reg = registrations.find(r => Number(r.memberId) === Number(m.id));
            return reg &&
                reg.status !== null &&
                reg.status !== undefined &&
                Number(reg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id &&
                Number(reg.status) !== defaultStatusId;
        }).map(m => {
            const defaultStatusId = getDefaultMealStatusId(dateStr, mealTypeId, m);
            const reg = registrations.find(r => Number(r.memberId) === Number(m.id));
            const st = reg ? Number(reg.status) : defaultStatusId;
            return {
                ...m,
                mealStatus: st,
                afterMealConfirmed: st === CONFIG.MEAL_STATUS.AFTER_MEAL.id ? Boolean(reg && reg.afterMealConfirmed) : false,
                afterMealConfirmedAt: st === CONFIG.MEAL_STATUS.AFTER_MEAL.id && reg ? (reg.afterMealConfirmedAt || null) : null,
                afterMealConfirmedBy: st === CONFIG.MEAL_STATUS.AFTER_MEAL.id && reg ? (reg.afterMealConfirmedBy || null) : null,
                afterMealConfirmedByAdmin: st === CONFIG.MEAL_STATUS.AFTER_MEAL.id && reg ? Boolean(reg.afterMealConfirmedByAdmin) : false,
                statusInfo: getMealStatusInfo(st)
            };
        });
    },

    // Giữ hàm getUnregisteredMembers để tương thích nhưng trả về danh sách báo khác mặc định
    getUnregisteredMembers(dateStr, mealTypeId) {
        return this.getSpecialMealMembers(dateStr, mealTypeId);
    },

    // Tạo mẫu tin nhắn báo cơm đẹp mắt để copy gửi Zalo (tách riêng Cha và Dự tu)
    generateReminderMessage(dateStr, mealTypeId) {
        const mealInfo = getMealTypeInfo(Number(mealTypeId));
        const isSundayLunch = isSundayDateString(dateStr) && Number(mealTypeId) === CONFIG.MEAL_TYPES.LUNCH.id;
        const activeMembers = DB.getMembers().filter(m => m.isActive);
        const dateFormatted = TimeSimulator.formatDateTimeDisplay(new Date(dateStr + "T00:00:00")).split(" ")[0];
        const registrations = DB.getRegistrations().filter(r => r.mealDate === dateStr && Number(r.mealType) === Number(mealTypeId));

        const buildRoleSection = (roleLabel, icon, list, roleConst) => {
            const roleDefaultId = getDefaultMealStatusId(dateStr, mealTypeId, roleConst);
            const isRoleDefaultNoMeal = roleDefaultId === CONFIG.MEAL_STATUS.NO_MEAL.id;
            const getEffectiveStatus = (m) => {
                const reg = registrations.find(r => Number(r.memberId) === Number(m.id));
                return (reg && reg.status !== null && reg.status !== undefined && Number(reg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
                    ? Number(reg.status)
                    : roleDefaultId;
            };

            const onTimeList = list.filter(m => getEffectiveStatus(m) === CONFIG.MEAL_STATUS.ON_TIME.id);
            const earlyList = list.filter(m => getEffectiveStatus(m) === CONFIG.MEAL_STATUS.EARLY_MEAL.id);
            const afterList = list.filter(m => getEffectiveStatus(m) === CONFIG.MEAL_STATUS.AFTER_MEAL.id);
            const noList = list.filter(m => getEffectiveStatus(m) === CONFIG.MEAL_STATUS.NO_MEAL.id);
            const eating = onTimeList.length + earlyList.length + afterList.length;

            const formatWithTime = (m) => {
                const reg = registrations.find(r => Number(r.memberId) === Number(m.id));
                const note = reg && reg.lateReason ? ` (${reg.lateReason})` : "";
                return `${m.fullName}${note}`;
            };

            let sec = `${icon} VAI TRÒ ${roleLabel.toUpperCase()}: ${eating}/${list.length} suất\n`;
            if (isRoleDefaultNoMeal) {
                sec += `   • ✅ Ăn đúng giờ (${onTimeList.length})${onTimeList.length > 0 ? `: ${onTimeList.map(m => m.fullName).join(", ")}` : ""}\n`;
                if (earlyList.length > 0) {
                    sec += `   • ⚡ Ăn sớm (${earlyList.length}): ${earlyList.map(formatWithTime).join(", ")}\n`;
                }
                if (afterList.length > 0) {
                    sec += `   • ⏳ Ăn sau (${afterList.length}): ${afterList.map(formatWithTime).join(", ")}\n`;
                }
                sec += `   • ❌ Không ăn: ${noList.length} (Mặc định trưa CN)\n`;
            } else {
                sec += `   • Ăn đúng giờ: ${onTimeList.length} (Mặc định)\n`;
                if (earlyList.length > 0) {
                    sec += `   • ⚡ Ăn sớm (${earlyList.length}): ${earlyList.map(formatWithTime).join(", ")}\n`;
                }
                if (afterList.length > 0) {
                    sec += `   • ⏳ Ăn sau (${afterList.length}): ${afterList.map(formatWithTime).join(", ")}\n`;
                }
                if (noList.length > 0) {
                    sec += `   • ❌ Báo nghỉ (${noList.length}): ${noList.map(m => m.fullName).join(", ")}\n`;
                }
            }
            return sec;
        };

        const priestList = activeMembers.filter(m => normalizeMemberRole(m.role) === CONFIG.ROLES.PRIEST);
        const memberList = activeMembers.filter(m => normalizeMemberRole(m.role) === CONFIG.ROLES.MEMBER);

        let msg = `🍚 [NHẮC NHỞ ĐĂNG KÝ CƠM] 🍚\n`;
        msg += `📅 Ngày: ${dateFormatted}\n`;
        msg += `🍽️ Bữa ăn: ${mealInfo.name.toUpperCase()} (Giờ ăn: ${mealInfo.mealTime})\n`;
        msg += `⏰ Hạn chốt đổi trạng thái: ${mealInfo.deadline}\n`;
        msg += `------------------------------------\n`;
        if (priestList.length > 0) {
            msg += buildRoleSection("Cha/Thầy", "⛪", priestList, CONFIG.ROLES.PRIEST);
            msg += `------------------------------------\n`;
        }
        msg += buildRoleSection("Dự tu", "👤", memberList, CONFIG.ROLES.MEMBER);

        if (isSundayLunch) {
            msg += `\n👉 Bữa trưa Chủ Nhật: Cha/Thầy mặc định Ăn đúng giờ; Dự tu mặc định KHÔNG ĂN (anh em Dự tu nào ăn Đúng giờ hoặc Ăn sau vui lòng tự đăng ký trên web trước ${mealInfo.deadline}):\n`;
        } else {
            msg += `\n👉 Anh em nào bận cần Ăn sau hoặc Không ăn, vui lòng cập nhật trên web trước ${mealInfo.deadline}:\n`;
        }
        msg += window.location.href.split("#")[0];

        return msg;
    },

    // Xuất báo cáo thống kê suất ăn dạng CSV (tách riêng bảng Cha phía trên bảng Dự tu)
    exportStatisticsCsv(dateStr) {
        const { priestStats, memberStats } = this.getRoleStatisticsBundle(dateStr);
        const BOM = "\uFEFF";
        let csv = BOM + `BÁO CÁO THỐNG KÊ SUẤT ĂN NGÀY ${dateStr}\n\n`;

        csv += `BẢNG 1: VAI TRÒ CHA/THẦY\n`;
        csv += "Bữa ăn,Giờ ăn,Ăn đúng giờ,Ăn sớm,Ăn sau,Không ăn,Tổng suất ăn,Tổng số Cha/Thầy\n";
        priestStats.forEach(s => {
            csv += `"${s.mealInfo.name}","${s.mealInfo.mealTime}",${s.onTimeCount},${s.earlyMealCount || 0},${s.afterMealCount},${s.noMealCount},${s.totalEatingCount},${s.totalMembers}\n`;
        });

        csv += `\nBẢNG 2: VAI TRÒ DỰ TU\n`;
        csv += "Bữa ăn,Giờ ăn,Ăn đúng giờ,Ăn sớm,Ăn sau,Không ăn,Tổng suất ăn,Tổng số Dự tu\n";
        memberStats.forEach(s => {
            csv += `"${s.mealInfo.name}","${s.mealInfo.mealTime}",${s.onTimeCount},${s.earlyMealCount || 0},${s.afterMealCount},${s.noMealCount},${s.totalEatingCount},${s.totalMembers}\n`;
        });

        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `Thong_Ke_Suat_An_${dateStr}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    },

    getPendingSkipReports() {
        if (typeof MealService === "undefined" || typeof MealService.getSkipReports !== "function") return [];
        return MealService.getSkipReports().filter(r => r && r.status === "pending");
    },

    async reviewSkipReport(reportId, approve, reviewNote = "") {
        if (typeof AuthService !== "undefined" && typeof AuthService.isAdmin === "function" && !AuthService.isAdmin()) {
            return {
                success: false,
                message: "Chỉ tài khoản Admin mới có quyền duyệt báo cáo bỏ cơm!"
            };
        }

        const reports = (typeof DB !== "undefined" && typeof DB.getSkipReports === "function")
            ? DB.getSkipReports()
            : [];
        const targetIndex = reports.findIndex(r => r && r.id === reportId);
        if (targetIndex < 0) {
            return { success: false, message: "Không tìm thấy báo cáo bỏ cơm này!" };
        }

        const report = reports[targetIndex];
        if (report.status !== "pending") {
            return { success: false, message: "Báo cáo này đã được xử lý trước đó!" };
        }

        if (typeof DB !== "undefined" && typeof DB.isPublicCloudMode === "function" && DB.isPublicCloudMode() && (!DB.isCloudReady || !DB.isBrowserOnline())) {
            return {
                success: false,
                message: "Chưa kết nối được máy chủ Cloud Firestore. Vui lòng kiểm tra mạng trước khi duyệt!"
            };
        }

        const currentUser = (typeof AuthService !== "undefined" && typeof AuthService.getCurrentUser === "function")
            ? AuthService.getCurrentUser()
            : null;
        const adminName = (currentUser && currentUser.fullName) ? currentUser.fullName : "Quản Trị Viên Hệ Thống";
        const adminUserId = (currentUser && currentUser.userName) ? currentUser.userName : "admin";
        const cleanReviewNote = String(reviewNote || "").trim().slice(0, 300);
        const nowMs = TimeSimulator.now().getTime();
        const nowIso = TimeSimulator.now().toISOString();
        const nextStatus = approve ? "approved" : "rejected";

        let nextAllRegistrations = null;
        let updatedRegRecord = null;
        let nextAllHistories = null;
        let newHistoryRecord = null;

        if (approve) {
            const allRegistrations = DB.getRegistrations().map(r => ({ ...r }));
            const existingIdx = allRegistrations.findIndex(r =>
                Number(r.memberId) === Number(report.memberId) &&
                r.mealDate === report.mealDate &&
                Number(r.mealType) === Number(report.mealType)
            );
            const existingReg = existingIdx >= 0 ? allRegistrations[existingIdx] : null;
            const keptStatus = (existingReg && existingReg.status !== null && existingReg.status !== undefined && Number(existingReg.status) !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
                ? Number(existingReg.status)
                : Number(report.reportedStatus);
            const noteSuffix = report.note ? ` - ${report.note}` : "";
            const reviewSuffix = cleanReviewNote ? ` | Duyệt: ${cleanReviewNote}` : "";
            const reasonText = `Bỏ cơm (Báo: ${report.reporterName}${noteSuffix}${reviewSuffix})`;

            if (existingIdx >= 0) {
                const ex = allRegistrations[existingIdx];
                ex.memberId = Number(report.memberId);
                ex.mealDate = report.mealDate;
                ex.mealType = Number(report.mealType);
                // Giữ nguyên trạng thái Ăn đúng giờ hoặc Ăn sau, chỉ đánh dấu bỏ cơm và ghi chú
                ex.status = keptStatus;
                ex.isSkippedMeal = true;
                ex.skipApprovedAt = nowIso;
                ex.skipApprovedBy = adminName;
                ex.skipReportNote = reasonText;
                updatedRegRecord = ex;
            } else {
                const newRegId = allRegistrations.length > 0
                    ? Math.max(...allRegistrations.map(r => Number(r.id) || 0)) + 1
                    : 1;
                updatedRegRecord = {
                    id: newRegId,
                    memberId: Number(report.memberId),
                    mealDate: report.mealDate,
                    mealType: Number(report.mealType),
                    status: keptStatus,
                    registeredAt: null,
                    registeredBy: null,
                    isOverride: false,
                    isSkippedMeal: true,
                    skipApprovedAt: nowIso,
                    skipApprovedBy: adminName,
                    skipReportNote: reasonText,
                    afterMealConfirmed: false,
                    afterMealConfirmedAt: null,
                    lateReason: ""
                };
                allRegistrations.push(updatedRegRecord);
            }
            nextAllRegistrations = allRegistrations;

            const allHistories = DB.getHistories().map(h => ({ ...h }));
            const newHistoryId = allHistories.length > 0
                ? Math.max(...allHistories.map(h => Number(h.id) || 0)) + 1
                : 1;
            newHistoryRecord = {
                id: newHistoryId,
                memberId: Number(report.memberId),
                mealDate: report.mealDate,
                mealType: Number(report.mealType),
                oldStatus: keptStatus,
                newStatus: keptStatus,
                actorName: adminName,
                actorUserId: adminUserId,
                actionAt: nowIso,
                actionType: "SKIP_APPROVED",
                reason: reasonText
            };
            allHistories.push(newHistoryRecord);
            nextAllHistories = allHistories;

            if (typeof DB !== "undefined" && DB.isCloudReady) {
                const regCloudRes = await DB.saveRegistrationItemsToCloud([updatedRegRecord], { queueOnFailure: false });
                if (!regCloudRes || !regCloudRes.synced) {
                    return {
                        success: false,
                        message: "Không thể cập nhật đánh dấu Bỏ cơm lên máy chủ Cloud lúc này. Vui lòng thử lại!"
                    };
                }
            }
        }

        const patch = {
            status: nextStatus,
            reviewedAt: nowMs,
            reviewedBy: adminName,
            reviewNote: cleanReviewNote
        };

        if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.updateSkipReportOnCloud === "function") {
            const cloudRes = await DB.updateSkipReportOnCloud(reportId, patch);
            if (!cloudRes.ok) {
                return {
                    success: false,
                    message: cloudRes.message || "Không thể đồng bộ kết quả duyệt báo cáo lên Cloud!"
                };
            }
        }

        if (approve && nextAllRegistrations && nextAllHistories) {
            DB.set(CONFIG.STORAGE_KEYS.REGISTRATIONS, nextAllRegistrations);
            DB.set(CONFIG.STORAGE_KEYS.HISTORIES, nextAllHistories);
            if (typeof DB !== "undefined" && DB.isCloudReady && newHistoryRecord) {
                DB.saveSingleDocToCloud("histories", String(newHistoryRecord.id), newHistoryRecord);
            }
        }

        const updatedReports = reports.map(r => (r && r.id === reportId) ? { ...r, ...patch } : r);
        DB.saveSkipReportsLocal(updatedReports);

        const keptStatusName = getMealStatusInfo(report.reportedStatus).name;
        return {
            success: true,
            approved: Boolean(approve),
            message: approve
                ? `✅ Đã duyệt đánh dấu "Bỏ cơm" cho ${report.memberName} (vẫn giữ nguyên trạng thái ${keptStatusName})!`
                : `❌ Đã từ chối báo cáo bỏ cơm của ${report.memberName}.`
        };
    },

    async deleteSkipReport(reportId) {
        if (typeof AuthService !== "undefined" && typeof AuthService.isAdmin === "function" && !AuthService.isAdmin()) {
            return { success: false, message: "Chỉ Admin mới có quyền xóa báo cáo!" };
        }
        if (typeof DB !== "undefined" && DB.isCloudReady && typeof DB.deleteSkipReportOnCloud === "function") {
            await DB.deleteSkipReportOnCloud(reportId);
        }
        const nextList = DB.getSkipReports().filter(r => r && r.id !== reportId);
        DB.saveSkipReportsLocal(nextList);
        return { success: true, message: "Đã xóa bản ghi báo cáo bỏ cơm." };
    }
};
