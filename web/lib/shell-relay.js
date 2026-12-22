// 尚未打开工作台的机台，只在订阅、名称或地址变化时加载一次通知同步页。
// 本地只记录已同步的摘要，不保存 endpoint、订阅或签名密钥。
const jobs = new Map();
let session = new AbortController();

// 取消排队的摘要计算和正在等待对方握手的页面，避免登录失效后继续传递旧订阅。
export function cancelRelays() {
  session.abort();
  session = new AbortController();
  jobs.clear();
}

const key = server => "aim.relay." + server.id;

export function forgetRelay(server) {
  localStorage.removeItem(key(server));
}

async function fingerprint(server, endpoint, owner) {
  const text = JSON.stringify([owner, server.id, server.url, server.name, server.icon, endpoint]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

const RELAY_TTL_MS = 24 * 60 * 60 * 1000;

export function syncRelay(server, push, owner, remove = false) {
  const { signal } = session;
  const previous = jobs.get(server.url) ?? Promise.resolve();
  const work = previous.then(async () => {
    const endpoint = push.subscription.endpoint;
    const mark = await fingerprint(server, endpoint, owner);
    // 计算摘要期间该机台可能已删除，或收到了更新的订阅。
    if (signal.aborted || (!remove && jobs.get(server.url) !== work)) return;
    if (remove) forgetRelay(server);
    else {
      const cached = localStorage.getItem(key(server));
      // 同步记录保留 24h 有效期：防止远端重装/清过 push.json 或 APNs 410 后永久失联，到期自动静默补注册。
      const [savedMark, until] = (cached ?? "").split(":");
      if (savedMark === mark && Number(until) > Date.now()) return;
    }
    const ok = await contact(server, signal, remove ? { t: "push-off", endpoint } : {
      t: "hello", self: server.id, servers: [server], current: "home", push,
    });
    if (ok && !remove && !signal.aborted) localStorage.setItem(key(server), `${mark}:${Date.now() + RELAY_TTL_MS}`);
  }).catch(() => {}).finally(() => {
    if (jobs.get(server.url) === work) jobs.delete(server.url);
  });
  jobs.set(server.url, work);
}

function contact(server, signal, message) {
  return new Promise(resolve => {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.title = "同步通知";
    frame.src = server.url + "/?loft-relay=1";
    const finish = ok => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      window.removeEventListener("message", receive);
      frame.remove();
      resolve(ok);
    };
    let sent = false;
    let legacy = false;
    let deferredOff = false;
    const receive = event => {
      const m = event.data;
      if (event.source !== frame.contentWindow || event.origin !== server.url || m?.ns !== "agent-loft") return;
      if (!sent && m.t === "ready") {
        sent = true;
        legacy = !m.relay;
        if (!m.relay && message.t === "push-off") {
          // 旧版工作台先接收 hello，等登录初始化完毕、收到 state 后再退订。
          deferredOff = true;
          frame.contentWindow.postMessage({ ns: "agent-loft", t: "hello", self: server.id, servers: [server] }, server.url);
          return;
        }
        frame.contentWindow.postMessage({ ns: "agent-loft", ...message }, server.url);
      } else if (deferredOff && m.t === "state") {
        deferredOff = false;
        frame.contentWindow.postMessage({ ns: "agent-loft", ...message }, server.url);
      } else if (legacy && m.t === "state" && message.t === "hello") {
        // 给旧版工作台留出提交订阅的时间，不能刚报到就销毁 iframe。
        legacy = false;
        clearTimeout(timer);
        timer = setTimeout(() => finish("legacy"), 8000);
      } else if (sent && m.t === "relay-done") finish(m.ok);
      else if (sent && m.t === "push-off-done") finish(true);
    };
    const cancel = () => finish(false);
    let timer = setTimeout(cancel, 15000);
    signal.addEventListener("abort", cancel);
    window.addEventListener("message", receive);
    document.body.append(frame);
  });
}
