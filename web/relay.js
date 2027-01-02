// 仅在经 frame-ancestors 允许的上级页面内运行。使用本机登录态，服务端再次校验嵌入来源。
// 承担两类轻量跨域通道（无需加载完整工作台）：
//   1. 通知订阅同步（hello / push-off）；
//   2. 「全部」多服务器融合模式的轻量数据查询（fed-req：bootstrap 摘要 / 目录分页 / 搜索 / 审批）。
if (window.parent !== window) {
  const ns = "agent-loft";
  let hostOrigin = null;

  async function readJson(url, options) {
    const res = await fetch(url, { credentials: "same-origin", redirect: "error", ...options });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  }

  async function handleFedRequest(m, origin) {
    const reqId = m.reqId;
    const reply = (payload) => window.parent.postMessage({ ns, t: "fed-res", reqId, ...payload }, origin);
    try {
      if (m.action === "bootstrap") {
        const recent = Math.max(5, Math.min(50, Number(m.recent) || 15));
        const open = Array.isArray(m.open) ? JSON.stringify(m.open.slice(0, 30)) : "[]";
        const q = new URLSearchParams({ recent: String(recent), open });
        // 直接拉取 bootstrap，未登录时服务端直接返回 401，省去一次多余的 /api/me 跨网 RTT
        const boot = await readJson(`/api/bootstrap?${q}`);
        if (!boot.ok || !boot.data) return reply({ ok: false, status: boot.status, authRequired: boot.status === 401 });
        return reply({ ok: true, status: 200, data: boot.data });
      }
      if (m.action === "page") {
        const q = new URLSearchParams();
        if (m.scope) q.set("scope", String(m.scope));
        if (m.dir != null) q.set("dir", String(m.dir));
        if (m.bot != null) q.set("bot", String(m.bot));
        if (m.user != null) q.set("user", String(m.user));
        if (m.limit) q.set("limit", String(m.limit));
        if (m.at != null) q.set("at", String(m.at));
        if (m.key != null) q.set("key", String(m.key));
        const r = await readJson(`/api/conversations/page?${q}`);
        return reply({ ok: r.ok, status: r.status, authRequired: r.status === 401, data: r.data });
      }
      if (m.action === "search") {
        const q = new URLSearchParams({ q: String(m.q ?? "") });
        if (m.expert) q.set("expert", String(m.expert));
        const r = await readJson(`/api/conversations/search?${q}`);
        return reply({ ok: r.ok, status: r.status, authRequired: r.status === 401, data: r.data });
      }
      if (m.action === "ix-op") {
        const id = encodeURIComponent(String(m.id ?? ""));
        const r = await readJson(`/api/interactions/${id}/op`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(m.body ?? {}),
        });
        return reply({ ok: r.ok, status: r.status, authRequired: r.status === 401, data: r.data, error: r.data?.error });
      }
      if (m.action === "ix-batch") {
        const r = await readJson("/api/interactions/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(m.body ?? {}),
        });
        return reply({ ok: r.ok, status: r.status, authRequired: r.status === 401, data: r.data, error: r.data?.error });
      }
      if (m.action === "quota") {
        const r = await readJson(m.force ? "/api/quota?refresh=1" : "/api/quota");
        return reply({ ok: r.ok, status: r.status, authRequired: r.status === 401, data: r.data, error: r.data?.error });
      }
      if (m.action === "metrics") {
        const r = await readJson("/api/system/metrics");
        return reply({ ok: r.ok, status: r.status, authRequired: r.status === 401, data: r.data, error: r.data?.error });
      }
      return reply({ ok: false, status: 400, error: "unsupported action" });
    } catch (err) {
      return reply({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const receive = async (event) => {
    const m = event.data;
    if (event.source !== window.parent || m?.ns !== ns) return;
    if (hostOrigin && event.origin !== hostOrigin) return;

    if (m.t === "fed-req") {
      hostOrigin = event.origin;
      void handleFedRequest(m, event.origin);
      return;
    }

    if (!["hello", "push-off"].includes(m.t)) return;
    window.removeEventListener("message", receive);
    const off = m.t === "push-off";
    const me = m.servers?.find((s) => s.id === m.self);
    let ok = false;
    try {
      const body = off
        ? { endpoint: m.endpoint }
        : {
            subscription: m.push.subscription,
            vapid: m.push.vapid,
            via: { origin: event.origin, server: me.id, name: me.name, label: `${me.icon} ${me.name}`.trim() },
          };
      const res = await fetch(off ? "/api/push/unsubscribe" : "/api/push/relay", {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      ok = res.ok && (await res.json()).ok;
    } catch {
      // 远端离线或登录失效时留待下次同步。
    }
    window.parent.postMessage({ ns, t: "relay-done", ok }, event.origin);
  };

  window.addEventListener("message", receive);
  window.parent.postMessage({ ns, t: "ready", relay: true, fed: true }, "*");
}
