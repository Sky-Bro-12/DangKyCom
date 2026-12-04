/**
 * scheduler.js - Tiến trình tự động quét và chốt sổ thành viên quá hạn
 * (Tương đương NotRegisteredBackgroundService trong ASP.NET Core)
 */

const Scheduler = {
    timerId: null,

    // Khởi chạy tiến trình
    start(intervalSeconds = 30) {
        if (this.timerId) {
            clearInterval(this.timerId);
        }

        // Chạy lần đầu ngay lập tức
        this.checkUnregisteredMembers();

        // Lặp lại định kỳ
        this.timerId = setInterval(() => {
            this.checkUnregisteredMembers();
        }, intervalSeconds * 1000);

        // Lắng nghe khi người dùng đổi giờ giả lập thì kích hoạt quét ngay
        window.addEventListener("meal_time_changed", () => {
            this.checkUnregisteredMembers();
        });

        console.log("Scheduler kiểm tra đăng ký quá hạn đã được kích hoạt.");
    },

    stop() {
        if (this.timerId) {
            clearInterval(this.timerId);
            this.timerId = null;
        }
    },

    // Hệ thống mặc định tất cả mọi người luôn là Ăn đúng giờ, không tự động gán Chưa đăng ký
    checkUnregisteredMembers() {
        return;
    }
};

// Tự động kích hoạt khi tải trang
Scheduler.start();
