// 浏览器回归：node --test test/web-shell.browser.mjs。
// 需要 playwright-core 和 Chromium；可用 AGENT_LOFT_PLAYWRIGHT 指定模块路径，
// 用 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 指定已有的浏览器。所有请求都在本地模拟。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");
const root = new URL("../", import.meta.url);
const host = "https://host.example.test";
const guest = "https://guest.example.test";
const serverId = "a1b2c3d4";
const endpoint = "https://web.push.apple.com/example";
const info = { self: { id: "home", name: "Host", icon: "" }, list: [{ id: serverId, name: "Guest", icon: "", url: guest }] };
const conv = { key: "web:1", channel: "web", channelId: "1", agent: "claude", title: "Test", cwd: "/tmp", activeAt: 1, busy: false };
const vendor = {
  "/vendor/marked.js": "node_modules/marked/lib/marked.esm.js",
  "/vendor/purify.js": "node_modules/dompurify/dist/purify.es.mjs",
  "/vendor/hljs.js": "node_modules/@highlightjs/cdn-assets/es/highlight.min.js",
  "/vendor/hljs-light.css": "node_modules/@highlightjs/cdn-assets/styles/github.min.css",
  "/vendor/hljs-dark.css": "node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css",
};
const index = await fs.readFile(new URL("web/index.html", root), "utf8");

async function fixture(t, { relayDelay = 0, unsubscribeDelay = 0, guestAuthed = true, guestDown = false } = {}) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const calls = [];
  const subscriptions = new Map();
  await context.addInitScript(({ endpoint }) => {
    window.WebSocket = class { readyState = 0; close() {} send() {} };
    window.mockSub = { endpoint, options: {}, toJSON() { return { endpoint: this.endpoint, keys: { p256dh: "test", auth: "test" } }; } };
    window.opened = [];
    window.stages = [];
    document.addEventListener("aim:shell-active", () => {
      if (window.shell?.SH.role === "host") window.stages.push(window.shell.activeStageServer());
    });
    document.addEventListener("aim:shell-open", (e) => window.opened.push(e.detail));
  }, { endpoint });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      const body = route.request().postDataJSON();
      calls.push({ origin: url.origin, path: url.pathname, body });
      if (url.pathname === "/api/push/relay") {
        if (relayDelay) await new Promise((r) => setTimeout(r, relayDelay));
        subscriptions.set(body.subscription.endpoint, true);
      }
      if (url.pathname === "/api/push/unsubscribe") {
        if (unsubscribeDelay) await new Promise((r) => setTimeout(r, unsubscribeDelay));
        subscriptions.delete(body.endpoint);
      }
      let data = { ok: true };
      if (url.pathname === "/api/me") data = { authed: url.origin !== guest || guestAuthed, user: { id: "u1", role: "admin" } };
      if (url.pathname === "/api/bootstrap" && url.origin === guest && !guestAuthed) return route.fulfill({ status: 401, json: {} });
      if (url.pathname === "/api/bootstrap") data = {
        user: { id: "u1", role: "admin" }, servers: info, agents: [], bots: [], pending: [], conversations: [conv],
        workspaceRoot: "/tmp", quotaEnabled: false, sidebar: { recent: { next: null }, dirs: [] },
      };
      if (url.pathname === "/api/bootstrap" && url.searchParams.get("current") === "web:42") {
        data.conversations.push({ ...conv, key: "web:42", channelId: "42", activeAt: 0 });
      }
      if (url.pathname.endsWith("/history")) data = { info: { ...conv, key: decodeURIComponent(url.pathname.split("/")[3]) }, allowedAgents: [], messages: [], live: [], interactions: [], pending: [], seq: 0 };
      if (url.pathname === "/api/push/relay-key") data = { publicKey: "test", privateJwk: {} };
      return route.fulfill({ json: data });
    }
    if (url.origin === guest && url.pathname === "/" && guestDown) return route.fulfill({ status: 503, body: "Offline" });
    if (url.pathname === "/" && url.searchParams.has("loft-relay")) {
      return route.fulfill({ contentType: "text/html", body: await fs.readFile(new URL("web/relay.html", root)) });
    }
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: index.replace('<script type="module" src="/app.js"></script>', `<script type="module">
        import * as shell from '/lib/shell.js'; import { S } from '/state.js'; window.shell = shell; window.S = S;
        import { boot } from '/views/layout.js'; await boot();
        window.booted = true;
      </script>`) });
    if (url.origin === host && url.pathname === "/lib/push.js") return route.fulfill({
      contentType: "text/javascript",
      body: "export async function currentPushSub() { return window.mockSub; } export async function releaseForeignPushSub() { return true; }",
    });
    try {
      return route.fulfill({ contentType: url.pathname.endsWith(".css") ? "text/css" : "text/javascript", body: await fs.readFile(new URL(vendor[url.pathname] ?? `web${url.pathname}`, root), "utf8") });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  const page = await context.newPage();
  const errors = [];
  context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  const registered = guestAuthed && !guestDown ? page.waitForResponse((r) => r.url() === `${guest}/api/push/relay`) : Promise.resolve();
  // 这组用例测试已打开的机台，先按通知进入，再切回入口。
  await page.goto(`${host}/?srv=${serverId}`);
  await page.waitForFunction((down) => window.booted && (down || window.shell.SH.servers[1]?.state === "ready"), guestDown);
  const frame = page.frames().find((f) => f.url().startsWith(guest));
  if (!guestDown) await frame.waitForFunction(() => window.booted && window.shell.SH.push, null, { polling: 50 });
  await page.evaluate(() => window.shell.switchServer("home"));
  return { page, frame, context, calls, subscriptions, registered };
}

test("嵌入页退出先等注册完成，再退订，不影响外壳的浏览器订阅", async (t) => {
  const { page, frame, calls, subscriptions } = await fixture(t, { relayDelay: 400 });
  await frame.evaluate(async () => {
    const { dropPushSub } = await import("/lib/push.js");
    const { api } = await import("/lib/api.js");
    await dropPushSub();
    await api("/api/logout", { method: "POST" });
  });
  const paths = calls.filter((c) => c.origin === guest && (c.path.startsWith("/api/push/") || c.path === "/api/logout")).map((c) => c.path);
  assert.deepEqual(paths, ["/api/push/relay", "/api/push/unsubscribe", "/api/logout"]);
  assert.equal(subscriptions.has(endpoint), false);
  assert.equal(await page.evaluate(() => !!window.mockSub), true);
  // 外壳再次发来订阅，也不能在退出过程中把旧账号重新注册回去。
  await page.evaluate(() => document.querySelector("iframe").contentWindow.postMessage({ ns: "agent-loft", t: "push", push: window.shell.SH.push }, "https://guest.example.test"));
  await frame.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  assert.equal(calls.filter((c) => c.path === "/api/push/relay").length, 1);
});

test("通过切换菜单往返，角标同步，隐藏页面不被视为正在查看", async (t) => {
  const { page, frame } = await fixture(t);
  // 同步更新数据源，避免侧栏重绘时把刚上报的角标重置。
  const report = (busy) => frame.evaluate(async busy => {
    window.S.convs.get("web:1").busy = busy;
    window.S.pending.clear();
    if (busy) for (const id of ["a", "b"]) window.S.pending.set(id, { id, convKey: "web:1", spec: { kind: "approval" } });
    (await import("/views/sidebar.js")).reportDesktop();
  }, busy);
  await report(true);
  await page.waitForFunction(() => window.shell.SH.servers[1].pending === 2);
  await page.locator(".side-switch .server-switch").click();
  const current = page.locator('.srv-item[aria-current="true"]');
  assert.equal(await current.innerText(), "Host");
  const guestRow = page.locator(".menu .srv-item").filter({ hasText: "Guest" });
  const name = guestRow.locator(".srv-item-name");
  assert.equal(await guestRow.locator(".srv-badge").innerText(), "2");
  assert.equal(await name.evaluate((el) => getComputedStyle(el).animationName), "shimmer");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await name.evaluate((el) => getComputedStyle(el).animationName), "none");
  await report(false);
  await page.waitForFunction(() => !document.querySelector(".menu .shimmer"), null, { polling: 50 });
  assert.equal(await guestRow.innerText(), "Guest");
  await guestRow.click();
  assert.equal(await page.evaluate(() => window.shell.shownHere()), false);
  await frame.waitForFunction(() => window.shell.shownHere());
  await frame.locator(".side-switch .server-switch").click();
  await frame.locator(".menu .srv-item").filter({ hasText: "Host" }).click();
  await page.waitForFunction(() => window.shell.SH.current === "home");
  await frame.waitForFunction(() => !window.shell.shownHere(), null, { polling: 50 });
  assert.equal(await page.locator("#app").evaluate((el) => el.inert), false);
});

test("手机窄屏展开侧栏切换，切回时侧栏已关闭", async (t) => {
  const { page, frame } = await fixture(t);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".topbar .menu-btn").click();
  await page.locator(".side-switch .server-switch").click();
  await page.locator(".menu .srv-item").filter({ hasText: "Guest" }).click();
  await frame.locator(".topbar .menu-btn").click();
  await frame.locator(".side-switch .server-switch").click();
  await frame.locator(".menu .srv-item").filter({ hasText: "Host" }).click();
  await page.waitForFunction(() => window.shell.SH.current === "home");
  assert.equal(await page.locator(".layout").evaluate((el) => el.classList.contains("side-open")), false);
  assert.equal(await frame.locator(".layout").evaluate((el) => el.classList.contains("side-open")), false);
});

test("修改尚未保存的服务器地址后禁止授权，恢复原地址后可授权", async (t) => {
  const { page } = await fixture(t);
  await page.evaluate(async (info) => {
    const { serversTab } = await import("/settings/servers.js");
    const panel = document.createElement("div");
    panel.id = "test-servers";
    panel.style.cssText = "position:fixed;inset:0;z-index:100;background:white;overflow:auto";
    document.body.append(panel);
    serversTab({ servers: { selfName: "Host", selfIcon: "", list: info.list, embedders: [] } }, panel);
  }, info);
  await page.locator("#test-servers .srv-edit > summary").click();
  const authorize = page.locator("#test-servers .srv-edit-actions button").filter({ hasText: "授权" });
  assert.equal(await authorize.isDisabled(), false);
  const url = page.locator("#test-servers .srv-edit-fields input:nth-child(3)");
  await url.fill("https://changed.example.test");
  assert.equal(await authorize.isDisabled(), true);
  await url.fill(guest);
  assert.equal(await authorize.isDisabled(), false);
});

test("远端未登录时显示登录页，仍能通过切换菜单返回本机", async (t) => {
  const { page, frame, calls } = await fixture(t, { guestAuthed: false });
  await page.evaluate((id) => window.shell.switchServer(id), serverId);
  await frame.locator(".auth-card").waitFor();
  await frame.locator(".auth-switch .server-switch").click();
  await frame.locator(".menu .srv-item").filter({ hasText: "Host" }).click();
  await page.waitForFunction(() => window.shell.SH.current === "home");
  assert.equal(calls.some((c) => c.path === "/api/push/relay"), false);
});

test("远端离线时显示重试提示，浮动切换菜单可返回本机", async (t) => {
  const { page } = await fixture(t, { guestDown: true });
  await page.evaluate((id) => window.shell.switchServer(id), serverId);
  await page.locator(".srv-card h3").waitFor();
  assert.match(await page.locator(".srv-card").innerText(), /没有响应/);
  await page.locator(".srv-pill .server-switch").click();
  await page.locator(".menu .srv-item").filter({ hasText: "Host" }).click();
  assert.equal(await page.evaluate(() => window.shell.SH.current), "home");
});

test("外壳开关通知后远端订阅跟着撤销和恢复，服务器改名同步到通知标签", async (t) => {
  const { page, frame, calls, registered } = await fixture(t);
  await registered;
  await page.evaluate(async () => {
    window.savedSub = window.mockSub;
    window.mockSub = null;
    await window.shell.refreshShellPush();
  });
  await frame.waitForFunction(() => !window.shell.SH.push, null, { polling: 50 });
  await page.evaluate(async () => { window.mockSub = window.savedSub; await window.shell.refreshShellPush(); });
  await frame.waitForFunction(() => !!window.shell.SH.push, null, { polling: 50 });
  await page.evaluate((info) => window.shell.applyShellInfo({ ...info, list: info.list.map((s) => ({ ...s, name: "Renamed" })) }), info);
  await frame.waitForFunction(() => window.shell.SH.servers[1].name === "Renamed", null, { polling: 50 });
  await frame.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  const registrations = calls.filter((c) => c.path === "/api/push/relay");
  assert.equal(registrations.at(-1).body.via.label, "Renamed");
  assert.equal(registrations.at(-1).body.via.name, "Renamed");
  assert.equal(calls.filter((c) => c.path === "/api/push/unsubscribe").length, 1);
});

test("删除最后一台时保留 iframe，等慢退订完成并确认后再移除", async (t) => {
  const { page, calls, subscriptions, registered } = await fixture(t, { unsubscribeDelay: 700 });
  await registered;
  assert.equal(subscriptions.has(endpoint), true);
  await page.evaluate(() => window.shell.applyShellInfo(null));
  await page.waitForTimeout(350);
  assert.equal(page.frames().length, 2, "远端退订完成前不能销毁 iframe");
  assert.equal(await page.locator("#app").evaluate((el) => el.inert), false);
  await page.waitForFunction(() => !document.querySelector(".server-frames"));
  assert.equal(subscriptions.has(endpoint), false);
  assert.equal(page.frames().length, 1);
  assert.equal(calls.filter((c) => c.path === "/api/push/unsubscribe").length, 1);
});

test("跨设备通知从开屏到远端首屏沿用同一个 Logo 动画", async (t) => {
  const { context } = await fixture(t);
  const page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  const hostBoot = Promise.withResolvers();
  const guestModule = Promise.withResolvers();
  const guestBoot = Promise.withResolvers();
  for (const [url, gate] of [
    [`${host}/api/bootstrap*`, hostBoot],
    [`${guest}/lib/shell.js`, guestModule],
    [`${guest}/api/bootstrap*`, guestBoot],
  ]) {
    await page.route(url, async (route) => { await gate.promise; await route.fallback(); });
  }
  await page.goto(`${host}/?srv=${serverId}#web%3A2`, { waitUntil: "domcontentloaded" });
  const logo = page.locator(".boot .loft-loader");
  await logo.waitFor();
  const arm = logo.locator(".lc-arm-0");
  const animation = await arm.evaluateHandle((el) => el.getAnimations()[0]);
  const bounds = await logo.boundingBox();
  hostBoot.resolve();
  await page.locator(".server-frame.on.loading").waitFor({ state: "attached" });
  await page.locator(".srv-pill .server-switch").waitFor();
  const checkLogo = async () => {
    assert.deepEqual(await logo.boundingBox(), bounds);
    assert.equal(await arm.evaluate((el, first) => !!first && el.getAnimations()[0] === first, animation), true);
    assert.equal(await logo.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), true);
  };
  await checkLogo();
  guestModule.resolve();
  await page.waitForFunction(() => window.shell.SH.servers[1].state === "ready");
  await checkLogo();
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await arm.evaluate((el) => getComputedStyle(el).animationName), "none");
  assert.deepEqual(await logo.boundingBox(), bounds);
  guestBoot.resolve();
  await logo.waitFor({ state: "hidden" });
  const frame = page.frames().find((f) => f.url().startsWith(guest));
  await frame.waitForFunction(() => window.opened.includes("web:2") && window.S.current === "web:2");
  await frame.locator(".layout").waitFor();
});

test("刷新恢复所选服务器，新开的本机会话链接与通知链接仍优先定位", async (t) => {
  const { page, context } = await fixture(t);
  await page.waitForFunction(() => location.hash === "#web%3A1");
  await page.evaluate((id) => window.shell.switchServer(id), serverId);
  assert.equal(page.url(), host + "/");
  assert.equal(await page.evaluate(() => localStorage.getItem("aim.server.stage")), serverId);
  await page.reload();
  await page.waitForFunction(() => window.booted);
  assert.equal(await page.evaluate(() => window.shell.SH.current), serverId);
  const cold = await mobileLanding(context);
  assert.equal(await cold.evaluate(() => window.shell.SH.current), serverId);
  await cold.close();
  // 同一个浏览器另开一个本机链接，不继承其他标签页的历史记录状态。
  const direct = await context.newPage();
  await direct.goto(`${host}/#web%3A1`);
  await direct.waitForFunction(() => window.booted);
  assert.equal(await direct.evaluate(() => window.shell.SH.current), "home");
  await direct.goto(`${host}/?srv=${serverId}#web%3A2`);
  await direct.waitForFunction(() => window.booted && window.shell.SH.servers[1]?.state === "ready");
  assert.equal(await direct.evaluate(() => window.shell.SH.current), serverId);
  const frame = direct.frames().find((f) => f.url().startsWith(guest));
  await frame.waitForFunction(() => window.opened.includes("web:2"));
  await direct.goto(`${host}/?srv=home#web%3A1`);
  await direct.waitForFunction(() => window.booted);
  assert.equal(await direct.evaluate(() => window.shell.SH.current), "home");
});

async function mobileLanding(context, path = "/") {
  const page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(host + path);
  await page.waitForFunction(() => window.booted);
  return page;
}

async function assertAllStage(page, expected) {
  assert.deepEqual(await page.evaluate(() => ({
    mode: window.shell.SH.current, stage: window.shell.activeStageServer(),
    history: [history.state.loftServer, history.state.loftStage],
    shown: [...new Set(window.stages)], remote: window.S.shellRemote,
  })), { mode: "all", stage: expected, history: ["all", expected], shown: [expected], remote: expected !== "home" });
}

test("手机全部模式切离本机清除旧地址，刷新与无历史冷启动恢复远端，本机直链优先", async t => {
  const { page, context, calls } = await fixture(t);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => location.hash === "#web%3A1");
  await page.evaluate(async id => {
    history.replaceState(history.state, "", "?keep=1" + location.hash);
    window.shell.switchServer("all");
    window.shell.switchStage(id);
    (await import("/state.js")).setContentHash("#late");
  }, serverId);
  assert.equal(page.url(), host + "/?keep=1");
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem("aim.server"), localStorage.getItem("aim.server.stage")]), ["all", serverId]);
  calls.length = 0;
  await page.reload();
  await page.waitForFunction(() => window.booted);
  await assertAllStage(page, serverId);
  await page.close();
  const cold = await mobileLanding(context);
  await assertAllStage(cold, serverId);
  await cold.frameLocator(".server-frame.on iframe").locator(".layout").waitFor();
  assert.equal(calls.some(c => c.origin === host && c.path.endsWith("/history")), false);
  const direct = await mobileLanding(context, "/#web%3A42");
  assert.deepEqual(await direct.evaluate(() => [window.shell.SH.current, window.S.current]), ["home", "web:42"]);
  // 其他标签页改了上次选择，本页刷新仍优先沿用自己的舞台。
  await direct.evaluate(() => window.shell.switchServer("all"));
  await cold.reload();
  await cold.waitForFunction(() => window.booted);
  await assertAllStage(cold, serverId);
});

test("手机全部模式通知一步直达主服或远端，保留模式并更新舞台", async t => {
  const { page, context } = await fixture(t);
  await page.evaluate(id => {
    window.shell.switchServer("all");
    window.shell.switchStage(id);
  }, serverId);
  await page.close();
  const home = await mobileLanding(context, "/?srv=home#web%3A42");
  await assertAllStage(home, "home");
  assert.equal(home.url(), host + "/#web%3A42");
  assert.deepEqual(await home.evaluate(() => [window.S.current, localStorage.getItem("aim.server.stage")]), ["web:42", "home"]);
  const remote = await mobileLanding(context, "/?srv=" + serverId + "#web%3A2");
  await assertAllStage(remote, serverId);
  assert.equal(remote.url(), host + "/");
  assert.equal(await remote.evaluate(() => localStorage.getItem("aim.server.stage")), serverId);
  const frame = await (await remote.waitForSelector(".server-frame.on iframe")).contentFrame();
  await frame.waitForFunction(() => window.S?.current === "web:2");
  assert.equal(await frame.evaluate(() => location.hash), "#web%3A2");
});

test("缓存目录缺失远端时用在线目录重试，缓存期间主动切换则不覆盖", async t => {
  const { page, context } = await fixture(t);
  for (const manual of [false, true]) {
    await page.evaluate(async ({ info, id }) => {
      const { saveDirectory } = await import("/lib/shell-cache.js");
      const saved = new Promise(resolve => document.addEventListener("aim:shell-cache", () => resolve(), { once: true }));
      saveDirectory("u1", { ...info, list: [{ id: "old", name: "Old", url: "https://old.example.test" }] });
      await saved;
      localStorage.setItem("aim.server", "all");
      localStorage.setItem("aim.server.stage", id);
    }, { info, id: serverId });
    const cold = await context.newPage();
    const gate = Promise.withResolvers();
    await cold.route(host + "/api/bootstrap*", async route => { await gate.promise; await route.fallback(); });
    await cold.goto(host, { waitUntil: "domcontentloaded" });
    try {
      await cold.waitForFunction(() => window.shell?.SH.cached);
      assert.equal(await cold.evaluate(() => window.shell.activeStageServer()), "home");
      if (manual) await cold.evaluate(() => window.shell.switchServer("home"));
    } finally {
      gate.resolve();
    }
    await cold.waitForFunction(() => window.booted);
    assert.deepEqual(await cold.evaluate(() => [window.shell.SH.current, window.shell.activeStageServer()]),
      manual ? ["home", "home"] : ["all", serverId]);
    if (!manual) await cold.frameLocator(".server-frame.on iframe").locator(".layout").waitFor();
    await cold.close();
  }
});

test("手机全部模式冷启动按跨服最新活跃时间自动定位到远端最新会话，跳过主服历史拉取", async t => {
  const { page, context, calls } = await fixture(t);
  await page.evaluate(() => {
    window.shell.switchServer("all");
    window.shell.switchStage("home");
  });
  await page.close();
  calls.length = 0;

  const cold = await context.newPage();
  await cold.setViewportSize({ width: 390, height: 844 });
  await cold.route(`${guest}/api/bootstrap*`, async route => {
    await route.fulfill({
      json: {
        user: { id: "u1", role: "admin" },
        servers: info,
        agents: [],
        bots: [],
        pending: [],
        conversations: [{ ...conv, key: "web:99", channelId: "99", title: "Remote Latest", activeAt: 9999 }],
        workspaceRoot: "/tmp",
        quotaEnabled: false,
        sidebar: { recent: { next: null }, dirs: [] },
      },
    });
  });
  await cold.goto(host + "/");
  await cold.waitForFunction(() => window.booted);
  assert.equal(await cold.evaluate(() => window.shell.SH.current), "all");
  assert.equal(await cold.evaluate(() => window.shell.activeStageServer()), serverId);
  assert.equal(await cold.evaluate(() => localStorage.getItem("aim.server.stage")), serverId);
  assert.equal(calls.some(c => c.origin === host && c.path.endsWith("/history")), false);
  const frame = await (await cold.waitForSelector(".server-frame.on iframe")).contentFrame();
  await frame.waitForFunction(() => window.S?.current === "web:99");
  await cold.close();
});

test("macOS 桌面端全部模式切远端舞台时，清除底层主舞台与设置页 drag 并同步 inert", async t => {
  const { page } = await fixture(t);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(async () => {
    document.documentElement.classList.add("in-desktop", "desktop-frameless", "desktop-mac");
    const { openSettings } = await import("/settings/index.js");
    await openSettings();
    window.shell.switchServer("all");
    window.shell.switchStage("a1b2c3d4");
  });
  const desktopState = await page.evaluate(() => {
    const region = el => (el ? getComputedStyle(el).webkitAppRegion || getComputedStyle(el).getPropertyValue("-webkit-app-region") : null);
    return {
      hasClass: document.documentElement.classList.contains("shell-all-remote"),
      hasRemote: document.documentElement.classList.contains("shell-remote"),
      mainInert: document.querySelector(".main")?.inert,
      settingsInert: document.querySelector(".settings-view")?.inert,
      trayInert: document.querySelector(".approval-tray")?.inert,
      mainVisibility: getComputedStyle(document.querySelector(".main")).visibility,
      settingsVisibility: getComputedStyle(document.querySelector(".settings-view")).visibility,
      trayVisibility: getComputedStyle(document.querySelector(".approval-tray")).visibility,
      topbar: region(document.querySelector(".topbar")),
      settingsHeader: region(document.querySelector(".settings-header")),
      serverFrames: region(document.querySelector(".server-frames")),
      sidebar: region(document.querySelector(".sidebar")),
      switchBtn: region(document.querySelector(".side-switch .server-switch")),
    };
  });
  assert.equal(desktopState.hasClass, true);
  assert.equal(desktopState.hasRemote, true);
  assert.equal(desktopState.mainInert, true);
  assert.equal(desktopState.settingsInert, true);
  assert.equal(desktopState.trayInert, false);
  assert.equal(desktopState.mainVisibility, "hidden");
  assert.equal(desktopState.settingsVisibility, "hidden");
  assert.equal(desktopState.trayVisibility, "visible");
  assert.equal(desktopState.topbar, "no-drag");
  assert.equal(desktopState.settingsHeader, "no-drag");
  assert.equal(desktopState.serverFrames, "no-drag");
  assert.equal(desktopState.sidebar, "drag");
  assert.equal(desktopState.switchBtn, "no-drag");

  // 窄屏下远端全屏 iframe 盖住侧栏：侧栏未展开时也必须为 no-drag
  await page.setViewportSize({ width: 390, height: 844 });
  const narrowSidebar = await page.evaluate(() => getComputedStyle(document.querySelector(".sidebar")).webkitAppRegion);
  assert.equal(narrowSidebar, "no-drag");

  // 切回本机舞台后恢复设置页与主舞台可交互，顶部切换条本身为 no-drag
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => window.shell.switchStage("home"));
  const homeState = await page.evaluate(() => ({
    mainInert: document.querySelector(".main")?.inert,
    settingsInert: document.querySelector(".settings-view")?.inert,
    settingsHeader: getComputedStyle(document.querySelector(".settings-header")).webkitAppRegion,
    stageTabs: getComputedStyle(document.querySelector(".settings-header .stage-srv-tabs")).webkitAppRegion,
  }));
  assert.equal(homeState.mainInert, false);
  assert.equal(homeState.settingsInert, false);
  assert.equal(homeState.settingsHeader, "drag");
  assert.equal(homeState.stageTabs, "no-drag");
});
