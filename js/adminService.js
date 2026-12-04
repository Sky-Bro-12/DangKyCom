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
                const reg = registrations.find(r => r.mealType === meal.id && r.memberId === member.id);
                const status = (reg && reg.status !== null && reg.status !== undefined && reg.status !== CONFIG.MEAL_STATUS.NOT_REGISTERED.id)
                    ? reg.status
                    : CONFIG.MEAL_STATUS.ON_TIME.id;

                results.push({
                    id: reg ? reg.id : `default_${dateStr}_${member.id}_${meal.id}`,
                    memberId: member.id,
                    mealDate: dateStr,
                    mealType: meal.id,
                    status: status,
                    registeredAt: reg ? reg.registeredAt : null,
                    lateReason: reg ? reg.lateReason : null,
                    memberName: member.fullName,
                    memberIsActive: member.isActive,
                    mealInfo: meal,
                    statusInfo: getMealStatusInfo(status),
                    isDefault: !reg
                });
            });
        });

        // Sắp xếp theo bữa ăn, sau đó theo tên thành viên
        results.sort((a, b) => {
            if (a.mealType !== b.mealType) {
                return a.mealType - b.mealType;
            }
            return a.memberName.localeCompare(b.memberName, "vi");
        });

        return results;
    },

    // Kiểm tra điều kiện cho phép đăng ký thay (Chỉ khi đã quá hạn)
    canOverride(dateStr, mealTypeId) {
        const mealInfo = getMealTypeInfo(mealTypeId);
        const now = TimeSimulator.now();

        const selectedDate = new Date(dateStr + "T00:00:00");
        const todayStr = TimeSimulator.getTodayString();
        const todayDate = new Date(todayStr + "T00:00:00");

        // Ngày trong quá khứ -> Đã qua hạn chắc chắn
        if (selectedDate < todayDate) {
            return { allowed: true };
        }

        // Ngày trong tương lai -> Chưa tới hạn chốt, không cho đăng ký thay
        if (selectedDate > todayDate) {
            return {
                allowed: false,
                message: `Chưa đến thời hạn đăng ký thay bữa ${mealInfo.name}. Vui lòng thực hiện sau ${mealInfo.deadline}.`
            };
        }

        // Ngày hôm nay: Kiểm tra thời điểm hiện tại đã vượt qua deadline chưa
        const deadlineDate = new Date(todayDate);
        deadlineDate.setHours(mealInfo.deadlineHour, mealInfo.deadlineMinute, 0, 0);

        if (now < deadlineDate) {
            return {
                allowed: false,
                message: `Chưa đến thời hạn đăng ký thay. Bữa ${mealInfo.name} sẽ mở đăng ký thay sau ${mealInfo.deadline}.`
            };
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
            r.memberId === Number(memberId) &&
            r.mealDate === dateStr &&
            r.mealType === Number(mealType)
        );

        let oldStatus = null;

        if (existingIndex >= 0) {
            oldStatus = allRegistrations[existingIndex].status;
            allRegistrations[existingIndex].status = Number(newStatus);
            allRegistrations[existingIndex].registeredAt = nowIso;
            allRegistrations[existingIndex].lateReason = cleanReason;
        } else {
            const newRegId = allRegistrations.length > 0 ?
                Math.max(...allRegistrations.map(r => r.id || 0)) + 1 : 1;

            allRegistrations.push({
                id: newRegId,
                memberId: Number(memberId),
                mealDate: dateStr,
                mealType: Number(mealType),
                status: Number(newStatus),
                registeredAt: nowIso,
                lateReason: cleanReason
            });
        }

        // Ghi nhận Lịch sử thay đổi (Audit Log)
        const newHistoryId = allHistories.length > 0 ?
            Math.max(...allHistories.map(h => h.id || 0)) + 1 : 1;

        allHistories.push({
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
        });

        // Lưu vào LocalStorage
        DB.saveRegistrations(allRegistrations);
        DB.saveHistories(allHistories);

        return {
            success: true,
            message: `Đã lưu đăng ký cơm thay cho ${member.fullName} thành công!`
        };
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
                mealInfo: getMealTypeInfo(h.mealType),
                oldStatusInfo: h.oldStatus !== null && h.oldStatus !== undefined ? getMealStatusInfo(h.oldStatus) : null,
                newStatusInfo: getMealStatusInfo(h.newStatus)
            };
        });

        // Sắp xếp thời điểm thao tác mới nhất lên đầu
        results.sort((a, b) => new Date(b.actionAt) - new Date(a.actionAt));
        return results;
    },

    // Thống kê số lượng suất ăn (Mặc định tất cả mọi người là Ăn đúng giờ, bỏ Chưa đăng ký)
    getStatistics(dateStr) {
        const activeMembers = DB.getMembers().filter(m => m.isActive);
        const totalMembers = activeMembers.length;
        const registrations = DB.getRegistrations().filter(r => r.mealDate === dateStr);

        const mealTypes = [
            CONFIG.MEAL_TYPES.BREAKFAST,
            CONFIG.MEAL_TYPES.LUNCH,
            CONFIG.MEAL_TYPES.DINNER
        ];

        return mealTypes.map(meal => {
            const mealRegistrations = registrations.filter(r => r.mealType === meal.id);

            // Số người chủ động báo Ăn sau và Không ăn
            const afterMealCount = activeMembers.filter(m => {
                const reg = mealRegistrations.find(r => r.memberId === m.id);
                return reg && reg.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id;
            }).length;

            const noMealCount = activeMembers.filter(m => {
                const reg = mealRegistrations.find(r => r.memberId === m.id);
                return reg && reg.status === CONFIG.MEAL_STATUS.NO_MEAL.id;
            }).length;

            // Tất cả thành viên còn lại mặc định là Ăn đúng giờ
            const onTimeCount = Math.max(0, totalMembers - afterMealCount - noMealCount);

            // Tổng số người dự kiến ăn = Ăn đúng giờ + Ăn sau = totalMembers - noMealCount
            const totalEatingCount = onTimeCount + afterMealCount;

            return {
                mealDate: dateStr,
                mealType: meal.id,
                mealInfo: meal,
                totalMembers,
                onTimeCount,
                afterMealCount,
                noMealCount,
                notRegisteredCount: 0,
                totalEatingCount
            };
        });
    },

    // ==========================================
    // BÁO CÁO & XỬ LÝ DANH SÁCH BÁO NGHỈ / ĂN SAU
    // ==========================================

    // Lấy danh sách thành viên báo Không ăn hoặc Ăn sau cho bữa ăn cụ thể trong ngày
    getSpecialMealMembers(dateStr, mealTypeId) {
        const activeMembers = DB.getMembers().filter(m => m.isActive);
        const registrations = DB.getRegistrations().filter(r => 
            r.mealDate === dateStr && 
            r.mealType === Number(mealTypeId)
        );

        return activeMembers.filter(m => {
            const reg = registrations.find(r => r.memberId === m.id);
            return reg && (reg.status === CONFIG.MEAL_STATUS.NO_MEAL.id || reg.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id);
        }).map(m => {
            const reg = registrations.find(r => r.memberId === m.id);
            return {
                ...m,
                mealStatus: reg ? reg.status : CONFIG.MEAL_STATUS.ON_TIME.id,
                statusInfo: reg ? getMealStatusInfo(reg.status) : CONFIG.MEAL_STATUS.ON_TIME
            };
        });
    },

    // Giữ hàm getUnregisteredMembers để tương thích nhưng trả về danh sách báo Không ăn / Ăn sau
    getUnregisteredMembers(dateStr, mealTypeId) {
        return this.getSpecialMealMembers(dateStr, mealTypeId);
    },

    // Tạo mẫu tin nhắn báo cơm đẹp mắt để copy gửi Zalo
    generateReminderMessage(dateStr, mealTypeId) {
        const mealInfo = getMealTypeInfo(Number(mealTypeId));
        const activeMembers = DB.getMembers().filter(m => m.isActive);
        const dateFormatted = TimeSimulator.formatDateTimeDisplay(new Date(dateStr + "T00:00:00")).split(" ")[0];

        const registrations = DB.getRegistrations().filter(r => r.mealDate === dateStr && r.mealType === Number(mealTypeId));
        const afterMealList = activeMembers.filter(m => registrations.some(r => r.memberId === m.id && r.status === CONFIG.MEAL_STATUS.AFTER_MEAL.id));
        const noMealList = activeMembers.filter(m => registrations.some(r => r.memberId === m.id && r.status === CONFIG.MEAL_STATUS.NO_MEAL.id));
        const onTimeCount = Math.max(0, activeMembers.length - afterMealList.length - noMealList.length);
        const totalEating = onTimeCount + afterMealList.length;

        let msg = `🍚 [THÔNG BÁO BÁO CƠM] 🍚\n`;
        msg += `📅 Ngày: ${dateFormatted}\n`;
        msg += `🍽️ Bữa ăn: ${mealInfo.name.toUpperCase()} (Giờ ăn: ${mealInfo.mealTime})\n`;
        msg += `⏰ Hạn chốt đổi trạng thái: ${mealInfo.deadline}\n`;
        msg += `------------------------------------\n`;
        msg += `📌 QUÂN SỐ NẤU: ${totalEating}/${activeMembers.length} người\n`;
        msg += `   • Ăn đúng giờ: ${onTimeCount} người (Mặc định)\n`;

        if (afterMealList.length > 0) {
            msg += `   • ⏳ Ăn sau (${afterMealList.length} người): ${afterMealList.map(m => m.fullName).join(", ")}\n`;
        }
        if (noMealList.length > 0) {
            msg += `   • ❌ Báo nghỉ (${noMealList.length} người): ${noMealList.map(m => m.fullName).join(", ")}\n`;
        }
        if (afterMealList.length === 0 && noMealList.length === 0) {
            msg += `   ✨ Tất cả ${activeMembers.length} anh em đều ăn đúng giờ!\n`;
        }

        msg += `\n👉 Anh em nào bận cần Ăn sau hoặc Không ăn, vui lòng cập nhật trên web trước ${mealInfo.deadline}:\n`;
        msg += window.location.href.split("#")[0];

        return msg;
    },

    // Xuất báo cáo thống kê suất ăn dạng CSV (Excel mở trực tiếp không lỗi font UTF-8 BOM)
    exportStatisticsCsv(dateStr) {
        const stats = this.getStatistics(dateStr);
        const BOM = "\uFEFF";
        let csv = BOM + `BÁO CÁO THỐNG KÊ SUẤT ĂN NGÀY ${dateStr}\n\n`;
        csv += "Bữa ăn,Giờ ăn,Ăn đúng giờ,Ăn sau,Không ăn,Tổng suất ăn,Tổng quân số\n";

        stats.forEach(s => {
            csv += `"${s.mealInfo.name}","${s.mealInfo.mealTime}",${s.onTimeCount},${s.afterMealCount},${s.noMealCount},${s.totalEatingCount},${s.totalMembers}\n`;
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
    }
};
