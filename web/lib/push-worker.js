// Keep conversation content on the server; only system notifications are managed here.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function localUrl(value) {
  try {
    const url = new URL(value, self.location.origin);
    if ("Origin" in globalThis) return Origin.from(url).isSameOrigin(Origin.from(self.location.origin)) ? url : null;
    return url.origin !== "null" && url.origin === self.location.origin ? url : null;
  } catch { return null; }
}

// An acknowledgement and a push may arrive together. Update the native badge
// after the matching notification changes, in the same order as the events.
let previous = Promise.resolve();
function update(event, action) {
  const work = previous.then(action);
  previous = work.catch(() => {});
  event.waitUntil(work);
}
async function syncBadge() {
  if (!self.navigator.setAppBadge) return;
  const pending = await self.registration.getNotifications();
  const count = pending.length;
  if (count) await self.navigator.setAppBadge(count).catch(() => {});
  else await self.navigator.clearAppBadge?.().catch(() => {});
}

self.addEventListener("push", event => {
  let data = {};
  try { data = event.data?.json() ?? {}; }
  catch { data = { body: event.data?.text() || "" }; }
  const url = localUrl(data.url || "/");
  update(event, async () => {
    // An obsolete endpoint can still have a payload in flight during migration.
    // Never show the other app's title or preview in this registration.
    const matched = url && data.purpose !== "bot" && url.pathname === "/";
    await self.registration.showNotification(matched && data.title || "Agent Loft", {
      body: matched ? data.body || "" : "打开应用查看通知",
      tag: matched ? data.tag : "subscription-updated",
      renotify: Boolean(matched && data.tag),
      icon: "/apple-touch-icon.png",
      badge: "/apple-touch-icon.png",
      data: { url: matched ? url.href : "/" },
    });
    await syncBadge();
  });
});

self.addEventListener("message", event => {
  const source = event.source?.url && localUrl(event.source.url);
  const data = event.data;
  if (!source || !data) return;
  if (data.type === "session-ended") {
    update(event, async () => {
      const notices = await self.registration.getNotifications();
      for (const notice of notices) notice.close();
      await syncBadge();
    });
    return;
  }
  if (data.type === "clear-notice-tag" && typeof data.tag === "string" && data.tag) {
    update(event, async () => {
      const notices = await self.registration.getNotifications({ tag: data.tag });
      for (const notice of notices) notice.close();
      await syncBadge();
    });
    return;
  }
  const disabled = data.type === "notifications-disabled";
  if (!disabled && data.type !== "workbench-notices-read") return;
  update(event, async () => {
    const notices = await self.registration.getNotifications();
    for (const notice of notices) {
      const url = localUrl(notice.data?.url || "/");
      if (!url) continue;
      notice.close();
    }
    await syncBadge();
  });
});
self.addEventListener("notificationclose", event => update(event, syncBadge));

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = localUrl(event.notification.data?.url || "/");
  if (!target) return;
  update(event, async () => {
    await syncBadge();
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find(w => {
      const page = localUrl(w.url);
      // 同一台既可能独立打开，也可能正作为另一台的 iframe 或在后台同步订阅。
      // 嵌入页不监听通知，激活它会吞掉这次跳转。
      return w.frameType !== "nested" && page?.pathname === "/" &&
        !page.searchParams.has("loft-relay") && !page.searchParams.has("allow-embed");
    });
    if (existing) {
      await existing.focus().catch(() => {});
      existing.postMessage({ type: "open", url: target.href });
    } else await self.clients.openWindow(target.href);
  });
});
