// 仅在经 frame-ancestors 允许的上级页面内运行。使用本机登录态，服务端再次校验嵌入来源。
if (window.parent !== window) {
  const ns = "agent-loft";
  const receive = async event => {
    const m = event.data;
    if (event.source !== window.parent || m?.ns !== ns || !["hello", "push-off"].includes(m.t)) return;
    window.removeEventListener("message", receive);
    const off = m.t === "push-off";
    const me = m.servers?.find(s => s.id === m.self);
    let ok = false;
    try {
      const body = off ? { endpoint: m.endpoint } : {
        subscription: m.push.subscription, vapid: m.push.vapid,
        via: { origin: event.origin, server: me.id, name: me.name, label: `${me.icon} ${me.name}`.trim() },
      };
      const res = await fetch(off ? "/api/push/unsubscribe" : "/api/push/relay", {
        method: "POST", credentials: "same-origin", redirect: "error", keepalive: true,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      ok = res.ok && (await res.json()).ok;
    } catch {
      // 远端离线或登录失效时留待下次同步。
    }
    window.parent.postMessage({ ns, t: "relay-done", ok }, event.origin);
  };
  window.addEventListener("message", receive);
  window.parent.postMessage({ ns, t: "ready", relay: true }, "*");
}
