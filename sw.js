/**
 * sw.js - Service Worker nhận thông báo đẩy Web Push (kể cả khi đóng trang web)
 */

self.addEventListener("install", () => {
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
    let payload = {};
    try {
        payload = event.data ? event.data.json() : {};
    } catch (e) {
        payload = {
            title: "💬 Tin nhắn mới",
            body: event.data ? event.data.text() : "Bạn có tin nhắn mới trên Hệ thống Đăng Ký Cơm."
        };
    }

    const roomId = payload.roomId || "general";
    const title = payload.title || "💬 Tin nhắn mới";
    const body = payload.body || "Bạn có tin nhắn mới.";
    const tag = payload.tag || `chat_room_${roomId}`;
    const targetUrl = `./?chatRoom=${encodeURIComponent(roomId)}#chat`;

    event.waitUntil((async () => {
        const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const hasFocusedChatTab = clientList.some(c =>
            c.focused && c.visibilityState === "visible" && String(c.url || "").includes("#chat")
        );
        if (hasFocusedChatTab) {
            return;
        }

        await self.registration.showNotification(title, {
            body,
            icon: "./assets/icon-192.png",
            badge: "./assets/favicon-32x32.png",
            tag,
            renotify: true,
            vibrate: [200, 100, 200],
            data: { roomId, url: targetUrl }
        });
    })());
});

self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const data = (event.notification && event.notification.data) || {};
    const roomId = data.roomId || "general";
    const fallbackUrl = data.url || `./?chatRoom=${encodeURIComponent(roomId)}#chat`;

    event.waitUntil((async () => {
        const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const scopeBase = self.registration ? self.registration.scope : "";
        const matchingClient = clientList.find(c => !scopeBase || String(c.url || "").startsWith(scopeBase));

        if (matchingClient) {
            await matchingClient.focus();
            matchingClient.postMessage({ type: "OPEN_CHAT_ROOM", roomId });
            return;
        }
        if (self.clients.openWindow) {
            await self.clients.openWindow(fallbackUrl);
        }
    })());
});
