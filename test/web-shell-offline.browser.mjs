// node --test test/web-shell-offline.browser.mjs。使用本机临时端口，保留真实的 SW、跨域 iframe 和 IndexedDB。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";

const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");
const { webAssets, stampIndex, buildCssBundle } = await tsImport("../src/channels/web/assets.ts", import.meta.url);
const root = new URL("../", import.meta.url);
const webRoot = fileURLToPath(new URL("web/", root));
// 用例需要直接导入同一份 shell.js。即使刚跑过 build:web，也使用源码模式的离线清单。
async function sourceAssets() {
  const dir = await mkdtemp(join(tmpdir(), "loft-shell-"));
  try {
    await cp(webRoot, dir, { recursive: true, filter: path => !["dist", "vendor-built"].includes(basename(path)) });
    return await webAssets("test", dir, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const { token, assets } = await sourceAssets();
const index = await readFile(new URL("web/index.html", root), "utf8");
const css = await buildCssBundle(webRoot, index);
const vendor = {
  "vendor/marked.js": "node_modules/marked/lib/marked.esm.js",
  "vendor/purify.js": "node_modules/dompurify/dist/purify.es.mjs",
  "vendor/hljs.js": "node_modules/@highlightjs/cdn-assets/es/highlight.min.js",
  "vendor/hljs-light.css": "node_modules/@highlightjs/cdn-assets/styles/github.min.css",
  "vendor/hljs-dark.css": "node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css",
};
const conv = { key: "web:1", channel: "web", channelId: "1", agent: "claude", title: "Test", cwd: "/tmp", activeAt: 1, busy: false };

async function server(t, name) {
  const state = { name, calls: [], down: false, user: { id: "u1", role: "admin" }, servers: null, version: token };
  const app = http.createServer(async (req, res) => {
    const url = new URL(req.url, state.origin);
    const path = url.pathname;
    state.calls.push(path + url.search);
    if (state.down) return res.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"offline"}');
    if (url.searchParams.has("loft-relay") && state.relayGate) await state.relayGate;
    if (path.startsWith("/api/")) {
      let data = { ok: true };
      if (path === "/api/push") data = { subscriptions: state.subscriptions ?? [{ endpoint: "https://web.push.apple.com/mock" }] };
      if (path === "/api/me") data = { authed: !!state.user, user: state.user };
      if (path === "/api/bootstrap") {
        if (state.gate) await state.gate;
        if (!state.user) return res.writeHead(401, { "Content-Type": "application/json" }).end("{}");
        data = { user: state.user, servers: state.servers, agents: [], bots: [], pending: [], conversations: [conv],
          workspaceRoot: "/tmp", quotaEnabled: false, sidebar: { recent: { next: null }, dirs: [] } };
      }
      if (path.endsWith("/history")) data = { info: { ...conv, key: decodeURIComponent(path.split("/")[3]) },
        allowedAgents: [], messages: [], live: [], interactions: [], pending: [], seq: 0 };
      return res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(data));
    }
    if (path === "/") {
      const embed = state.servers?.list.map(s => s.url).join(" ") || "'self'";
      const page = !state.legacy && url.searchParams.has("loft-relay") ? await readFile(new URL("web/relay.html", root)) : stampIndex(index, state.version, assets, { bundleCss: true });
      return res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-cache", "Vary": "Accept-Encoding",
        "Content-Security-Policy": `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src ${embed}; frame-ancestors ${state.parent ?? "'none'"}`,
      }).end(page);
    }
    const file = path.replace(/^\/v\/[a-f0-9]{12}\//, "").replace(/^\//, "");
    if (!/^[\w./-]+$/.test(file) || file.includes("..") || file === state.broken) return res.writeHead(404).end();
    try {
      const body = file === "css/bundle.css" ? css : await readFile(new URL(vendor[file] ?? "web/" + file, root));
      const mime = file.endsWith(".css") ? "text/css" : file.endsWith(".js") ? "text/javascript" : "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime, "Cache-Control": path.startsWith("/v/") ? "max-age=31536000, immutable" : "no-cache" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  state.origin = "http://127.0.0.1:" + app.address().port;
  return state;
}

async function fixture(t, { warm = true } = {}) {
  const [host, one, two] = await Promise.all(["Host", "One", "Two"].map(name => server(t, name)));
  one.parent = two.parent = host.origin;
  host.servers = { self: { id: "home", name: "Host", icon: "" },
    list: [one, two].map(s => ({ id: s.name, url: s.origin, name: s.name, icon: "", ignored: "private" })) };
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  context.setDefaultTimeout(25000);
  const errors = [];
  context.on("page", p => p.on("pageerror", err => errors.push(err.message)));
  t.after(() => assert.deepEqual(errors, []));
  await context.addInitScript(() => {
    window.WebSocket = class { readyState = 0; close() {} send() {} };
    window.shellOpened = [];
    document.addEventListener("aim:shell-open", e => window.shellOpened.push(e.detail));
  });
  const page = await context.newPage();
  if (warm) {
    await page.goto(host.origin);
    await page.locator(".layout").waitFor();
    await cachedPage(page);
  }
  return { context, page, host, one, two };
}

async function cachedPage(page, version = token) {
  await page.evaluate(async version => {
    const end = performance.now() + 12000;
    while (performance.now() < end) {
      const response = await caches.match("/");
      if (response && (await response.text()).includes("/v/" + version + "/app.js")) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("未找到完整的缓存入口 " + version);
  }, version);
}

function cachedDirectory(page) {
  return page.evaluate(async () => {
    const module = new URL("lib/shell-cache.js", document.querySelector("script[type=module]").src);
    return (await import(module.href)).readDirectory();
  });
}

test("真实 SW 冷启动：入口离线时按通知直达，切换未加载机台，重连同步并清除已撤销目录", async t => {
  const { context, page, host, one, two } = await fixture(t);
  assert.equal(one.calls.length + two.calls.length, 0);
  assert.equal((await cachedDirectory(page)).list[0].ignored, undefined);
  await page.evaluate(async servers => {
    const panel = document.createElement("div");
    document.body.append(panel);
    const url = new URL("settings/servers.js", document.querySelector("script[type=module]").src);
    (await import(url.href)).serversTab({ servers: { ...servers, embedders: [] } }, panel);
  }, host.servers);
  await page.getByText(/本设备已缓存启动页面/).waitFor();
  const keys = await page.evaluate(async () => (await (await caches.open("loft-shell-v1")).keys()).map(r => new URL(r.url).pathname));
  assert.deepEqual(keys.sort(), ["/", ...assets.map(a => "/v/" + token + "/" + a)].sort());
  await page.close();
  host.down = true;
  const cold = await context.newPage();
  await cold.goto(host.origin + "/?srv=Two#web%3A2");
  const selected = cold.frameLocator(".server-frame.on iframe");
  await selected.locator(".layout").waitFor();
  const frame = cold.frames().find(f => f.url().startsWith(two.origin));
  await frame.waitForFunction(() => window.shellOpened.includes("web:2"));
  assert.equal(one.calls.length, 0);
  assert.ok(two.calls.some(p => p.includes("web%3A2/history")));
  await cold.evaluate(() => {
    const url = location.origin + "/?srv=One#web%3A3";
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", url } }));
  });
  await selected.locator(".layout").waitFor();
  const first = cold.frames().find(f => f.url().startsWith(one.origin));
  await first.waitForFunction(() => window.shellOpened.includes("web:3"));
  await first.locator(".topbar .menu-btn").click();
  await first.locator(".side-switch .server-switch").click();
  await first.locator(".menu .srv-item").filter({ hasText: "Host" }).click();
  await cold.getByText("暂时连不上 Host").waitFor();
  await cold.getByRole("button", { name: "Two" }).click();
  await cold.close();
  const restored = await context.newPage();
  await restored.goto(host.origin);
  await restored.locator('.server-frame.on iframe[title="Two"]').waitFor();
  host.down = false;
  host.servers.list = [{ ...host.servers.list[0], name: "Updated" }];
  await restored.evaluate(() => window.dispatchEvent(new Event("online")));
  await restored.locator(".layout").waitFor();
  assert.equal(await restored.locator(".server-frame").count(), 0);
  assert.deepEqual((await cachedDirectory(restored)).list.map(s => s.name), ["Updated"]);
  host.user = null;
  await restored.reload();
  await restored.locator(".auth-card input").first().waitFor();
  assert.equal(await cachedDirectory(restored), null);
  assert.equal(await restored.locator(".server-frame").count(), 0);
});

test("缓存缺失时在线重建，入口 bootstrap 阻塞时可用缓存，失败的升级保留完整旧版本", async t => {
  const { page, host, one } = await fixture(t);
  await page.evaluate(async () => {
    await caches.delete("loft-shell-v1");
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase("agent-loft-shell");
      request.onsuccess = resolve;
      request.onerror = reject;
    });
  });
  await page.reload();
  await cachedPage(page);
  assert.equal((await cachedDirectory(page)).list.length, 2);
  const gate = Promise.withResolvers();
  host.gate = gate.promise;
  await page.goto(host.origin + "/?srv=One#web%3A2", { waitUntil: "domcontentloaded" });
  await page.frameLocator(".server-frame.on iframe").locator(".layout").waitFor();
  assert.equal(await page.locator("#app .layout").count(), 0);
  host.version = "abcdef012345";
  host.broken = "app.js";
  const broken = page.context().waitForEvent("response", r => r.url().endsWith(host.version + "/app.js") && r.status() === 404);
  gate.resolve();
  await broken;
  assert.ok(one.calls.includes("/"));
  assert.ok((await page.evaluate(async () => (await caches.match("/")).text())).includes("/v/" + token + "/app.js"));
  host.broken = null;
  await page.evaluate(() => navigator.serviceWorker.controller.postMessage({ type: "cache-shell" }));
  await cachedPage(page, host.version);
  host.servers = null;
  await page.reload();
  await page.locator(".layout").waitFor();
  assert.equal(await cachedDirectory(page), null);
  assert.equal(await page.locator("iframe").count(), 0);
});

test("未打开的机台仅同步订阅，重复启动不重复注册，删除和关闭时撤销", async t => {
  const { page, host, one, two } = await fixture(t);
  await enableMockPush(page);
  await page.waitForFunction(() => localStorage.getItem("aim.relay.One") && localStorage.getItem("aim.relay.Two"));
  await page.evaluate(async () => {
    await window.shell.refreshShellPush();
    window.shell.applyShellInfo({ self: window.shell.SH.servers[0], list: [window.shell.SH.servers[1]] });
  });
  await page.waitForFunction(() => !localStorage.getItem("aim.relay.Two") && !document.querySelector("iframe"));
  await page.evaluate(async () => { window.sub = null; await window.shell.refreshShellPush(); });
  await page.waitForFunction(() => !localStorage.getItem("aim.relay.One") && !document.querySelector("iframe"));
  for (const guest of [one, two]) {
    assert.deepEqual(guest.calls.filter(p => p.startsWith("/api/")), ["/api/push/relay", "/api/push/unsubscribe"]);
    assert.equal(guest.calls.includes("/"), false);
  }
  assert.ok(host.calls.includes("/api/push/relay-key"));
});

async function enableMockPush(page) {
  await page.evaluate(async () => {
    const module = new URL("lib/shell.js", document.querySelector("script[type=module]").src);
    window.shell = await import(module.href);
    Object.defineProperty(Notification, "permission", { get: () => "granted" });
    window.sub = { endpoint: "https://web.push.apple.com/mock", unsubscribe: async () => { window.unsubscribed = true; }, options: {}, toJSON() { return { endpoint: this.endpoint }; } };
    PushManager.prototype.getSubscription = async () => window.sub;
    await window.shell.refreshShellPush();
  });
}

test("旧版机台忽略同步参数，登录后仍能收到订阅", async t => {
  const { page, one } = await fixture(t);
  one.legacy = true;
  const registration = page.waitForResponse(r => r.url() === one.origin + "/api/push/relay");
  await enableMockPush(page);
  assert.equal((await registration).status(), 200);
  assert.ok(one.calls.some(path => path.startsWith("/api/bootstrap")));
  assert.equal(await page.locator(".server-frame").count(), 0);
});

test("缓存完整性：单个模块丢失时不误报就绪，联网补全后恢复", async t => {
  const { page } = await fixture(t);
  const ready = await page.evaluate(async token => {
    const url = new URL("lib/shell-cache.js", document.querySelector("script[type=module]").src);
    const { offlineReady } = await import(url.href);
    const cache = await caches.open("loft-shell-v1");
    await cache.delete("/v/" + token + "/lib/shell.js");
    const before = await offlineReady();
    await new Promise(resolve => {
      navigator.serviceWorker.addEventListener("message", function check(e) {
        if (e.data?.type !== "shell-cache-checked") return;
        navigator.serviceWorker.removeEventListener("message", check);
        resolve();
      });
      navigator.serviceWorker.controller.postMessage({ type: "cache-shell" });
    });
    return [before, await offlineReady()];
  }, token);
  assert.deepEqual(ready, [false, true]);
});

test("通知冷启动直接请求目标会话，不抢先打开默认对话，并记住目标机台", async t => {
  const { page, host, one } = await fixture(t);
  host.down = true;
  const history = page.waitForRequest(r => r.url().startsWith(one.origin) && new URL(r.url()).pathname.endsWith("/history"));
  await page.goto(host.origin + "/?srv=One#web%3A88");
  assert.equal(new URL((await history).url()).pathname, "/api/conversations/web%3A88/history");
  assert.equal(await page.evaluate(() => localStorage.getItem("aim.server")), "One");
});

test("本机推送属于旧账号时，在取得签名密钥和转交给其他机台前停止", async t => {
  const { page, host, one, two } = await fixture(t);
  host.subscriptions = [];
  await enableMockPush(page);
  assert.equal(host.calls.includes("/api/push/relay-key"), false);
  assert.equal(await page.evaluate(() => window.unsubscribed), true);
  assert.equal(one.calls.length + two.calls.length, 0);
});

test("断开 WebSocket 时，入口返回 JSON 503 不会清空机台和缓存", async t => {
  const { page, host } = await fixture(t);
  host.down = true;
  const preserved = await page.evaluate(async () => {
    const url = new URL("lib/ws.js", document.querySelector("script[type=module]").src);
    const { WS } = await import(url.href);
    await WS.sock.onclose({ code: 1006 });
    return !WS.stopped && !!localStorage.getItem("aim.shell.owner");
  });
  assert.equal(preserved, true);
  assert.equal((await cachedDirectory(page)).list.length, 2);
});

test("首次通知跳转不把远端会话发给入口，切回本机才加载本机历史", async t => {
  const { page, host } = await fixture(t, { warm: false });
  await page.goto(host.origin + "/?srv=One#web%3A22");
  const frame = page.frameLocator(".server-frame.on iframe");
  await frame.locator(".layout").waitFor();
  assert.equal(host.calls.some(p => p.includes("web%3A22") || p.includes("/history?")), false);
  const history = page.waitForRequest(r => r.url().startsWith(host.origin + "/api/conversations/web%3A1/history"));
  await frame.locator(".topbar .menu-btn").click();
  await frame.locator(".side-switch .server-switch").click();
  await frame.locator(".menu .srv-item").filter({ hasText: "Host" }).click();
  await history;
});

test("退出账号时销毁尚未握手的订阅同步页", async t => {
  const { page, one } = await fixture(t);
  const gate = Promise.withResolvers();
  one.relayGate = gate.promise;
  const pending = page.waitForRequest(r => r.url() === one.origin + "/?loft-relay=1");
  await enableMockPush(page);
  await pending;
  await page.evaluate(() => window.shell.resetShell());
  const frames = await page.locator('iframe[title="同步通知"]').count();
  gate.resolve();
  assert.equal(frames, 0);
  assert.equal(await cachedDirectory(page), null);
  assert.equal(one.calls.includes("/api/push/relay"), false);
});

test("入口 bootstrap 确认换账号后撤掉旧机台、舞台选择和缓存", async t => {
  const { page, host } = await fixture(t);
  host.user = { id: "u2", role: "member" };
  host.servers = null;
  await page.evaluate(async () => {
    const url = new URL("lib/shell.js", document.querySelector("script[type=module]").src);
    const shell = await import(url.href);
    shell.switchServer("all");
    shell.switchStage("One");
  });
  assert.equal(await page.evaluate(() => localStorage.getItem("aim.server.stage")), "One");
  await page.reload();
  await page.locator(".layout").waitFor();
  await page.locator(".server-frame").waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => ["aim.server", "aim.server.stage"].map(k => localStorage.getItem(k))), [null, null]);
  assert.equal(await cachedDirectory(page), null);
  assert.equal(await page.locator(".server-switch").count(), 0);
});
