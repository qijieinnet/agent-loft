// 浏览器回归：通过 AGENT_LOFT_PLAYWRIGHT、PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 指定本地浏览器。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");
const root = new URL("../", import.meta.url);
const styles = (await fs.readFile(new URL("web/index.html", root), "utf8")).match(/<link[^>]+rel="stylesheet"[^>]*>/g).join("\n");
const vendor = {
  "/vendor/marked.js": "node_modules/marked/lib/marked.esm.js",
  "/vendor/purify.js": "node_modules/dompurify/dist/purify.es.mjs",
  "/vendor/hljs.js": "node_modules/@highlightjs/cdn-assets/es/highlight.min.js",
  "/vendor/hljs-light.css": "node_modules/@highlightjs/cdn-assets/styles/github.min.css",
  "/vendor/hljs-dark.css": "node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css",
  "/vendor/xterm.js": "node_modules/@xterm/xterm/lib/xterm.mjs",
  "/vendor/xterm-fit.js": "node_modules/@xterm/addon-fit/lib/addon-fit.mjs",
  "/vendor/xterm.css": "node_modules/@xterm/xterm/css/xterm.css",
};
const defaults = ["new", "search", "tasks", "library", "memos", "remote", "settings"].map((id) => ({ id, visible: true }));

async function fixture(t, { mobile = false, colorScheme = "light", feishu = false, projects = false, order = null, recentConvs = null, quotas = [], metrics = null, bootstrap = {} } = {}) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
    // 验证页面手势时关闭 Chromium 自身的横滑历史导航。
    args: ["--no-sandbox", "--disable-features=TouchpadOverscrollHistoryNavigation,OverscrollHistoryNavigation", "--overscroll-history-navigation=0"],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: mobile ? 390 : 1280, height: 850 },
    isMobile: mobile, hasTouch: mobile, colorScheme, serviceWorkers: "block",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(() => {
    window.termConnections = [];
    window.WebSocket = class {
      readyState = 0;
      constructor(url) { if (url.includes("/ws/term?")) window.termConnections.push(url); }
      close() {}
      send() {}
    };
  });
  let saved = structuredClone(defaults);
  let saves = 0;
  let failSave = false;
  const conv = { key: "web:1", channel: "web", channelId: "web", agent: "claude", title: "Test", cwd: "/workspace", activeAt: 1, busy: false };
  const botConvs = Array.from({ length: 17 }, (_, i) => ({ ...conv, key: `feishu:bot:${i}`, channel: "feishu", channelId: "bot", title: `飞书聊天 ${i}`, activeAt: 100 - i, cwd: "/workspace/feishu", agent: "codex", expert: { id: "e_helper", name: "助手", engine: "codex" } }));
  let botLoads = 0;
  let failBotLoad = false;
  let dirOrder = order;
  let botItemOrder = [];
  const projectConvs = projects ? ["a", "b"].map((id, i) => ({ ...conv, key: `web:${id}`, title: `项目 ${id}`, cwd: `/workspace/project-${id}`, activeAt: i + 2 })) : [];
  const deletedProjects = [];
  let deletes = 0;
  let failDelete = false;
  const inProject = (cwd, dir) => cwd === dir || cwd.startsWith(`${dir}/`);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      let data = { ok: true };
      if (url.pathname === "/api/quota") data = { quotas };
      if (url.pathname === "/api/system/metrics" && metrics) data = metrics;
      if (url.pathname === "/api/account/feishu") data = { bots: [], links: [] };
      if (url.pathname === "/api/web-sessions") data = [];
      if (url.pathname === "/api/me") data = { authed: true, user: { id: "u1", role: "admin" } };
      if (url.pathname === "/api/bootstrap") data = {
        user: { id: "u1", role: "admin" }, agents: feishu ? [{ id: "claude", enabled: true, available: true }, { id: "codex", enabled: true, available: true }] : [],
        experts: feishu ? [botConvs[0].expert] : [],
        bots: feishu ? [{ id: "bot", name: "阿奇", agents: ["codex"] }, { id: "empty", name: "空机器人", agents: ["claude"] }] : [], pending: [],
        conversations: [...projectConvs, ...(feishu ? [...new Map([conv, botConvs[0], botConvs.find((c) => c.key === url.searchParams.get("current"))].filter(Boolean).map((c) => [c.key, c])).values()] : [conv])],
        workspaceRoot: "/workspace", quotaEnabled: false, sidebarNav: saved,
        remote: { allowed: true, terminal: { allowed: true, available: true } },
        dirOrder, botItemOrder,
        sidebar: { recent: { next: null }, dirs: [conv, ...projectConvs].map((c) => ({ dir: c.cwd, at: c.activeAt, next: null })) },
        ...bootstrap,
      };
      if (url.pathname === "/api/bootstrap") {
        if (recentConvs) {
          const list = recentConvs.filter((c) => c.channel === "web" && !c.hidden).sort((a, b) => b.activeAt - a.activeAt || (a.key < b.key ? 1 : -1));
          const items = list.slice(0, Number(url.searchParams.get("recent") || 5));
          const last = items.at(-1);
          data.conversations = [...items, ...recentConvs.filter((c) => c.key === url.searchParams.get("current") || c.busy || c.hidden)];
          data.sidebar = { recent: { next: last && list.length > items.length ? { at: last.activeAt, key: last.key } : null }, dirs: [...new Set(list.map((c) => c.cwd))].map((dir) => ({ dir, at: list.find((c) => c.cwd === dir).activeAt })) };
        }
        data.conversations = data.conversations.filter((c) => !deletedProjects.some((dir) => inProject(c.cwd, dir)));
        data.sidebar.dirs = data.sidebar.dirs.filter((d) => !deletedProjects.some((dir) => inProject(d.dir, dir)));
      }
      if (url.pathname === "/api/dirs") {
        const input = url.searchParams.get("path") || "/workspace";
        const dir = input.startsWith("/") ? input : `/workspace/${input}`;
        data = { root: "/workspace", path: dir, rel: dir === "/workspace" ? "" : dir.slice(11), dirs: dir === "/workspace" && !deletedProjects.includes("/workspace/empty") ? [{ name: "empty", hidden: false }] : [] };
        if (route.request().method() === "DELETE") {
          deletes++;
          if (failDelete) return route.fulfill({ status: 403, json: { error: "测试删除失败" } });
          const dir = route.request().postDataJSON().path;
          deletedProjects.push(dir);
          data = { path: dir, keys: [conv, ...projectConvs, ...botConvs, ...(bootstrap.conversations ?? [])].filter((c) => inProject(c.cwd, dir)).map((c) => c.key) };
          dirOrder = (dirOrder ?? []).filter((d) => !inProject(d, dir));
        }
      }
      if (url.pathname.endsWith("/history")) {
        const key = decodeURIComponent(url.pathname.split("/")[3]);
        data = { info: [...(recentConvs ?? []), ...(bootstrap.conversations ?? []), conv, ...projectConvs, ...botConvs].find((c) => c.key === key), allowedAgents: [], messages: [], live: [], pending: [], seq: 0 };
      }
      if (url.pathname.startsWith("/api/agents/")) data = { models: [] };
      if (url.pathname === "/api/conversations/page" && url.searchParams.get("scope") === "bot") {
        botLoads++;
        if (failBotLoad) return route.fulfill({ status: 500, json: { error: "测试加载失败" } });
        const list = url.searchParams.get("bot") === "bot" ? botConvs : [];
        const start = url.searchParams.has("key") ? list.findIndex((c) => c.key === url.searchParams.get("key")) + 1 : 0;
        const items = list.slice(start, start + Number(url.searchParams.get("limit") || 200));
        const last = items.at(-1);
        data = { conversations: items, next: last && start + items.length < list.length ? { at: last.activeAt, key: last.key } : null };
      }
      if (url.pathname === "/api/conversations/page" && url.searchParams.get("scope") === "weixin") {
        const list = (bootstrap.conversations ?? []).filter((c) => c.channel === "weixin" && c.channelId === url.searchParams.get("user")).sort((a, b) => b.activeAt - a.activeAt);
        const start = url.searchParams.has("key") ? list.findIndex((c) => c.key === url.searchParams.get("key")) + 1 : 0;
        const items = list.slice(start, start + Number(url.searchParams.get("limit") || 5));
        const last = items.at(-1);
        data = { conversations: items, next: last && start + items.length < list.length ? { at: last.activeAt, key: last.key } : null };
      }
      if (url.pathname === "/api/conversations/page" && url.searchParams.get("scope") === "recent") {
        const list = (recentConvs ?? []).filter((c) => c.channel === "web" && !c.hidden).sort((a, b) => b.activeAt - a.activeAt || (a.key < b.key ? 1 : -1));
        const remaining = url.searchParams.has("key") ? list.filter((c) => c.activeAt < Number(url.searchParams.get("at")) || (c.activeAt === Number(url.searchParams.get("at")) && c.key < url.searchParams.get("key"))) : list;
        const items = remaining.slice(0, Number(url.searchParams.get("limit") || 5));
        const last = items.at(-1);
        data = { conversations: items, next: last && remaining.length > items.length ? { at: last.activeAt, key: last.key } : null };
      }
      if (url.pathname === "/api/ui/sidebar-nav") {
        saves++;
        if (failSave) return route.fulfill({ status: 500, json: { error: "测试保存失败" } });
        saved = route.request().postDataJSON().items;
        data = { items: saved };
      }
      if (url.pathname === "/api/ui/bot-item-order") {
        botItemOrder = route.request().postDataJSON().order;
        data = { order: botItemOrder };
      }
      if (url.pathname === "/api/ui/dir-order") {
        const body = route.request().postDataJSON();
        const add = (body.append ?? []).filter((id) => !(dirOrder ?? []).includes(id));
        const top = ["bots", "recent"].filter((id) => add.includes(id));
        dirOrder = body.order ?? [...top, ...(dirOrder ?? []), ...add.filter((id) => !top.includes(id))];
        data = { order: dirOrder };
      }
      return route.fulfill({ json: data });
    }
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: `
      <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}<div id="app"></div><script type="module">
        import { S, ui } from '/state.js'; import { boot } from '/views/layout.js'; import { renderSidebar } from '/views/sidebar.js';
        window.S = S; window.ui = ui; window.renderSidebar = renderSidebar; await boot(); window.booted = true;
      </script>` });
    try {
      return route.fulfill({ contentType: url.pathname.endsWith(".css") ? "text/css" : "text/javascript", body: await fs.readFile(new URL(vendor[url.pathname] ?? `web${url.pathname}`, root), "utf8") });
    } catch { return route.fulfill({ status: 404, body: "" }); }
  });
  await page.goto("https://sidebar.example.test/#web%3A1");
  await page.waitForFunction(() => window.booted);
  if (mobile) await page.locator(".topbar .menu-btn").click();
  return { page, getSaved: () => saved, getSaves: () => saves, failSave: (value = true) => { failSave = value; }, getBotLoads: () => botLoads, failBotLoad: (value = true) => { failBotLoad = value; }, getOrder: () => dirOrder, getDeletes: () => deletes, failDelete: (value = true) => { failDelete = value; } };
}

const groupOrder = (page) => page.locator(".conv-list .proj-row[data-group]").evaluateAll((rows) => rows.map((row) => row.dataset.group));
const projDirOrder = (page) => page.locator(".conv-list .proj-row[data-proj-dir]").evaluateAll((rows) => rows.map((row) => row.dataset.projDir));

test("首页优先定位最近活跃的运行中对话，指定会话链接优先", async (t) => {
  const idle = { key: "web:1", agent: "codex", channel: "web", cwd: "/workspace", activeAt: 100 };
  const running = { ...idle, key: "web:running", activeAt: 20, busy: true };
  const { page } = await fixture(t, { bootstrap: { conversations: [
    idle, { ...running, key: "web:older", activeAt: 10 }, running,
    { ...running, key: "web:hidden", hidden: true, activeAt: 200 },
    { ...running, key: "web:internal", botId: "bot", botRole: "delegation", activeAt: 300 },
  ] } });
  assert.equal(await page.evaluate(() => S.current), idle.key);
  await page.evaluate(() => history.replaceState(null, "", "/"));
  await page.reload();
  await page.waitForFunction(() => window.booted);
  assert.equal(await page.evaluate(() => S.current), running.key);

  const targets = await page.evaluate(async () => {
    const { latestLandingTarget } = await import("/views/messages.js");
    const channel = { id: "team", updatedAt: 30, busy: true };
    S.botChannels = [channel, { id: "archived", updatedAt: 400, busy: true, archivedAt: 500 }];
    const busyChannel = latestLandingTarget();
    channel.busy = false;
    const busyChat = latestLandingTarget();
    for (const conv of S.convs.values()) conv.busy = false;
    return [busyChannel.id, busyChat.key, latestLandingTarget().key];
  });
  assert.deepEqual(targets, ["team", running.key, idle.key]);
});

test("未读回复：后台完成显示灰点，授权优先，查看正文或同账号回执后清除", async (t) => {
  const { page } = await fixture(t, { mobile: true });
  await page.evaluate(async () => {
    const { WS } = await import("/lib/ws.js");
    window.receive = (msg) => WS.sock.onmessage({ data: JSON.stringify(msg) });
    window.receipts = [];
    WS.sock.readyState = 1;
    WS.sock.send = (raw) => {
      const msg = JSON.parse(raw);
      if (msg.t === "read-result") window.receipts.push(msg);
    };
    const key = S.current;
    receive({ t: "ev", key, seq: 1, ts: 101, ev: { type: "result", text: "处理完成", footer: "", at: 101 } });
    receive({ t: "conv", info: { ...S.convs.get(key), resultAt: 101 } });
  });
  const row = page.locator('.recent[data-key="web:1"]');
  await row.locator(".dot.unread").waitFor();
  assert.deepEqual(await page.evaluate(() => window.receipts), [], "手机侧栏盖住正文时仍未读");
  await page.evaluate(() => {
    S.pending.set("ask", { convKey: S.current });
    window.renderSidebar();
  });
  assert.equal(await row.locator(".dot.ask").count(), 1);
  assert.equal(await row.locator(".dot.unread").count(), 0);
  await page.evaluate(() => { S.pending.clear(); window.renderSidebar(); });
  await row.tap();
  await page.waitForFunction(() => window.receipts.length === 1);
  assert.deepEqual(await page.evaluate(() => window.receipts[0]), { t: "read-result", key: "web:1", at: 101 });
  await page.locator(".topbar .menu-btn").tap();
  assert.equal(await row.locator(".dot.unread").count(), 0);
  await page.evaluate(() => {
    receive({ t: "conv", info: { ...S.convs.get(S.current), resultAt: 102 } });
    receive({ t: "result-read", key: S.current, at: 101 });
  });
  await row.locator(".dot.unread").waitFor();
  await page.evaluate(() => receive({ t: "result-read", key: S.current, at: 102 }));
  await row.locator(".dot.unread").waitFor({ state: "detached" });
});

test("触屏头像单击查看信息，双击沿用当前配置打开新会话", async (t) => {
  const source = {
    key: "web:1", channel: "web", channelId: "web", agent: "codex", title: "项目会话", cwd: "/workspace/project", activeAt: 1, busy: false,
    expert: { id: "e_project", name: "项目专家" }, model: "gpt-6.1-sol", effort: "high", fastModel: "gpt-6.1-sol", permission: "edit", permissionMax: "full", plan: true,
  };
  const { page } = await fixture(t, { mobile: true, bootstrap: { conversations: [source] } });
  await page.locator(".scrim").tap({ position: { x: 375, y: 300 } });
  const avatar = page.getByRole("button", { name: "专家：项目专家" });
  const card = page.locator(".expert-card");
  const newChat = card.getByRole("button", { name: "沿用配置新建会话" });
  const requests = [];
  const created = { ...source, key: "web:new", title: undefined, activeAt: 2 };
  await page.route("**/api/conversations", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({ json: created });
  });
  await page.route("**/api/conversations/web%3Anew/history?limit=40", (route) => route.fulfill({
    json: { info: created, allowedAgents: [], messages: [], live: [], pending: [], seq: 0 },
  }));

  await avatar.tap();
  await card.waitFor({ state: "visible" });
  assert.deepEqual(requests, []);
  await page.locator(".messages").tap({ position: { x: 30, y: 460 } });
  await card.waitFor({ state: "detached" });
  await avatar.press("Enter");
  assert.equal(await newChat.evaluate((el) => el === document.activeElement), true);
  await newChat.press("Escape");

  const { x, y, width, height } = await avatar.boundingBox();
  const tap = () => page.touchscreen.tap(x + width / 2, y + height / 2);
  await tap();
  await page.evaluate(async () => (await import("/views/topbar.js")).renderTopbar());
  await tap();
  await page.waitForFunction(() => S.current === "web:new" && ui.msgInner.querySelector(".empty"));
  assert.deepEqual(requests, [{ inheritFrom: source.key }]);
  assert.equal(await card.count(), 0);
  assert.equal(await page.locator(".model-pill .model-name").textContent(), "gpt-6.1 sol");
  assert.equal(await page.locator(".model-pill .sub").textContent(), "高");
  assert.equal(await page.locator(".model-pill .fast-mark").count(), 1);
  assert.equal(await page.locator(".perm-pill.plan").getAttribute("data-permission"), "edit");
  assert.equal(await page.locator(".conv-list .recent[data-key=\"web:new\"]").count(), 1);
});

for (const mobile of [false, true]) {
  test(`Bot 与群组头像双击执行当前会话的操作 · ${mobile ? "触屏" : "鼠标"}`, async (t) => {
    const bot = { id: "b1", name: "瓦力", agent: "codex", members: [], defaultConvKey: "web:1", mainConvKey: "web:1" };
    const conv = { key: "web:1", botId: bot.id, channel: "web", agent: "codex", cwd: "/workspace", activeAt: 1 };
    const channel = { id: "c1", name: "开发协作", bots: [], botCount: 0, userCount: 1, folders: [] };
    const { page } = await fixture(t, { mobile, bootstrap: { personalBots: [bot], conversations: [conv], botChannels: [channel] } });
    page.setDefaultTimeout(6000);
    if (mobile) await page.evaluate(async () => (await import("/views/sidebar.js")).closeSide());
    const avatar = page.locator(".topbar .conv-expert-icon");
    const doubleClick = async () => {
      if (!mobile) return avatar.dblclick();
      const { x, y, width, height } = await avatar.boundingBox();
      const tap = () => page.touchscreen.tap(x + width / 2, y + height / 2);
      await tap();
      await page.evaluate(async () => (await import("/views/topbar.js")).renderTopbar());
      await tap();
    };
    const rollovers = [];
    await page.route("**/api/bots/b1/rollover", route => {
      rollovers.push(route.request().postDataJSON());
      return route.fulfill({ json: {} });
    });
    await doubleClick();
    await page.getByText(/已滚存上下文，下一条消息/).waitFor();
    assert.equal(await page.getByRole("button", { name: "滚存上下文", exact: true }).count(), 0);
    assert.deepEqual(rollovers, [{ convKey: conv.key }]);

    const detail = { channel, messages: [], pending: [], members: [] };
    let resets = 0;
    await page.route(/\/api\/channels\/c1(?:\?.*)?$/, route => route.fulfill({ json: detail }));
    await page.route("**/api/channels/c1/reset", route => {
      resets++;
      return route.fulfill({ json: detail });
    });
    await page.evaluate(async () => (await import("/views/channels.js")).openChannel("c1"));
    if (mobile) await avatar.tap();
    else await avatar.click();
    await page.locator(".expert-card").waitFor();
    assert.equal(resets, 0);
    await doubleClick();
    await page.getByText("已开启新对话", { exact: true }).waitFor();
    assert.equal(resets, 1);
    assert.equal(await page.locator(".expert-card").count(), 0);
    await page.locator(".top-more").click();
    const items = page.locator(".top-menu button");
    assert.equal(await items.count(), 6);
    assert.equal(await items.locator("svg").count(), 6);
  });
}

for (const colorScheme of ["light", "dark"]) {
  test(`触屏 ${colorScheme}：折叠项目首次显示和重开侧栏时，运行及待处理图标不与新建按钮重叠`, async (t) => {
    const conv = { key: "web:1", channel: "web", channelId: "web", agent: "claude", title: "当前会话", cwd: "/workspace", activeAt: 1, busy: false };
    const busy = { ...conv, key: "web:busy", title: "运行中的会话", cwd: "/workspace/很长的项目名称用于验证窄屏下的图标布局", activeAt: 2, busy: true };
    const { page } = await fixture(t, { mobile: true, colorScheme, bootstrap: { conversations: [conv, busy] } });
    await page.route("**/api/conversations/page?**", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("scope") === "dir" && url.searchParams.get("dir") === busy.cwd) return route.fulfill({ json: { conversations: [busy], next: null } });
      return route.fallback();
    });
    const group = page.locator(`[data-dir="${busy.cwd}"]`);
    const header = group.locator(".conv-item.proj");
    const checkLayout = async (selector) => {
      await group.evaluate(async (el) => { await Promise.all(el.closest(".sidebar").getAnimations().map((a) => a.finished)); });
      assert.equal(await header.getAttribute("aria-expanded"), "false");
      assert.equal(await header.evaluate((el) => el.matches(":hover")), false, "首次打开不依赖项目的 hover 状态");
      const { right, left, clickable } = await group.evaluate((el, selector) => {
        const indicator = el.querySelector(selector).getBoundingClientRect();
        const button = el.querySelector(".proj-new").getBoundingClientRect();
        return { right: indicator.right, left: button.left, clickable: !!document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)?.closest(".proj-new") };
      }, selector);
      assert.ok(right <= left, `状态图标右侧 ${right} 不应进入新建按钮左侧 ${left}`);
      assert.equal(clickable, true, "新建按钮可以独立点击");
    };
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 850 });
      await checkLayout(".conv-spin");
    }
    await page.locator(".scrim").tap({ position: { x: 310, y: 200 } });
    await page.locator(".topbar .menu-btn").tap();
    await checkLayout(".conv-spin");
    const folderIcon = header.locator(".proj-folder svg");
    const closedIcon = await folderIcon.innerHTML();
    await header.tap();
    assert.equal(await header.getAttribute("aria-expanded"), "true");
    assert.notEqual(await folderIcon.innerHTML(), closedIcon);
    await page.waitForFunction((dir) => {
      const folder = document.querySelector(`[data-dir="${dir}"] .title`);
      const chat = document.querySelector('.proj-child[data-key="web:busy"] .title');
      return folder && chat && chat.getBoundingClientRect().width > 0 &&
        chat.getBoundingClientRect().left === folder.getBoundingClientRect().left;
    }, busy.cwd);
    assert.equal(await header.locator(".conv-spin").count(), 0, "展开后状态回到会话行");
    await header.tap();
    await page.locator(".sidebar-nav").tap({ position: { x: 1, y: 1 } });
    await checkLayout(".conv-spin");
    await page.evaluate(() => {
      S.pending.set("busy-ask", { id: "busy-ask", convKey: "web:busy", settled: false });
      window.renderSidebar();
    });
    await checkLayout(".dot.ask");
    await page.screenshot({ path: `/tmp/agent-loft-mobile-project-status-${colorScheme}.png` });
    await page.reload();
    await page.waitForFunction(() => window.booted);
    await page.locator(".topbar .menu-btn").tap();
    await checkLayout(".conv-spin");
  });
}

for (const mobile of [false, true]) {
  test(`${mobile ? "触屏" : "桌面"}：最近默认展开五条，跨项目逐条排序、分页、折叠和移动后刷新保留`, async (t) => {
    const web = Array.from({ length: 18 }, (_, i) => ({ key: `web:${i}`, channel: "web", channelId: "web", agent: "claude", title: `会话 ${i}`, cwd: i % 2 ? "/workspace" : "/workspace/project", activeAt: 100 - Math.floor(i / 2), busy: false, ...(i === 0 ? { forkOf: "web:17" } : {}) }));
    const all = [...web].reverse().concat([
      { ...web[0], key: "web:hidden", hidden: true, activeAt: 1000 },
      { ...web[0], key: "feishu:bot:1", channel: "feishu", activeAt: 2000 },
      { ...web[0], key: "weixin:u1", channel: "weixin", activeAt: 3000 },
    ]);
    const expected = [...web].sort((a, b) => b.activeAt - a.activeAt || (a.key < b.key ? 1 : -1)).map((c) => c.key);
    const { page, getOrder } = await fixture(t, { mobile, colorScheme: mobile ? "dark" : "light", order: ["/workspace/project", "/workspace"], recentConvs: all });
    const group = page.locator('[data-group="recent"]');
    const header = group.locator(".conv-item.proj");
    const chats = page.locator(".conv-item.recent");
    const keys = () => chats.evaluateAll((els) => els.map((el) => el.dataset.key));
    assert.equal((await groupOrder(page))[1], "recent");
    assert.equal(await header.getAttribute("aria-expanded"), "true");
    assert.deepEqual(await keys(), expected.slice(0, 5), "分叉独立占一条，飞书、微信、隐藏会话不混入");
    assert.equal(await group.locator(".proj-new, .bot-new").count(), 0);
    if (!mobile) await header.hover();
    assert.equal(await group.locator("button").count(), 1, "悬停也没有新建会话按钮");
    assert.equal(await header.evaluate((el) => getComputedStyle(el).paddingRight), "10px");
    await chats.first().click();
    await page.waitForFunction((key) => S.current === key, expected[0]);
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal(await chats.first().evaluate((el) => el.classList.contains("active")), true);
    await page.locator(".recent-more .conv-more").click();
    await page.waitForFunction(() => document.querySelectorAll(".conv-item.recent").length === 15);
    assert.deepEqual(await keys(), expected.slice(0, 15));
    await page.locator(".recent-more .conv-more").click();
    await page.waitForFunction(() => document.querySelectorAll(".conv-item.recent").length === 18);
    assert.deepEqual(await keys(), expected);
    await page.locator(".recent-more .conv-more").getByText("收起", { exact: true }).click();
    assert.equal(await chats.count(), 5);
    await header.click();
    assert.equal(await chats.count(), 0);
    await group.click({ button: "right" });
    assert.equal(await page.getByText("删除项目…", { exact: true }).count(), 0);
    const saved = page.waitForResponse((res) => res.url().endsWith("/api/ui/dir-order") && res.request().postDataJSON().order?.[2] === "recent" && res.ok());
    await page.getByText("下移", { exact: true }).click();
    await saved;
    assert.equal(getOrder()[2], "recent");
    await page.reload();
    await page.waitForFunction(() => window.booted);
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal((await groupOrder(page))[2], "recent");
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    await header.click();
    assert.deepEqual(await keys(), expected.slice(0, 5));
    if (!mobile) {
      const savedDrag = page.waitForResponse((res) => res.url().endsWith("/api/ui/dir-order") && res.request().postDataJSON().order?.[1] === "recent" && res.ok());
      await group.dragTo(page.locator('[data-group="projects"]'), { targetPosition: { x: 20, y: 2 } });
      await savedDrag;
      assert.equal((await groupOrder(page))[1], "recent");
      assert.deepEqual(await keys(), expected.slice(0, 5), "拖动时会话跟随分组");
    }
    await page.screenshot({ path: `/tmp/agent-loft-recent-${mobile ? "mobile" : "desktop"}.png` });
  });
}

test("侧栏时钟：专用对话和当前聊天关联的定时任务均显示，移除关联后隐藏", async (t) => {
  const { page } = await fixture(t);
  const mark = page.locator('.conv-item:not(.recent)[data-key="web:1"] .task-mark');
  assert.equal(await mark.count(), 0);
  for (const patch of [{ tasks: [{ id: "t_conv", title: "早报" }] }, { taskId: "t_dedicated" }, {}]) {
    await page.evaluate((patch) => {
      const conv = S.convs.get("web:1");
      delete conv.tasks;
      delete conv.taskId;
      Object.assign(conv, patch);
      window.renderSidebar();
    }, patch);
    assert.equal(await mark.count(), Object.keys(patch).length ? 1 : 0);
  }
});

for (const mobile of [false, true]) {
  test(`${mobile ? "触屏" : "桌面"}从群组进入远程控制时工具栏紧贴顶栏，退出后回到群组`, async (t) => {
    const remote = { allowed: true, desktop: { allowed: true, available: true }, terminal: { allowed: true } };
    const { page } = await fixture(t, { mobile, bootstrap: { remote } });
    await page.route("**/vendor/novnc/core/rfb.js", route => route.fulfill({ contentType: "text/javascript", body: "export default class RFB {}" }));
    const channel = { id: "c1", name: "讨论", bots: [] };
    await page.route(/\/api\/channels\/c1(?:\?.*)?$/, route => route.fulfill({ json: { channel, messages: [], pending: [] } }));
    await page.evaluate(async () => (await import("/views/channels.js")).openChannel("c1"));
    await page.evaluate(async () => (await import("/views/remote.js")).openRemote("desktop"));
    await page.getByRole("button", { name: "连接桌面", exact: true }).last().waitFor();
    const top = await page.locator(".topbar").boundingBox();
    const head = await page.locator(".remote-head").boundingBox();
    assert.ok(Math.abs(head.y - top.y - top.height) <= 2, `顶栏下沿 ${top.y + top.height}，工具栏顶部 ${head.y}`);
    await page.evaluate(async () => (await import("/views/remote.js")).leaveRemote());
    await page.waitForURL("**/#channel/c1");
    assert.equal(await page.locator(".ch-shell").isVisible(), true);
  });

  for (const existing of [false, true]) {
    test(`${mobile ? "触屏" : "桌面"}终端${existing ? "有后台会话" : "无后台会话"}：进入和刷新不连接，点击后连接，切回保留`, async (t) => {
      const { page } = await fixture(t, { mobile });
      page.setDefaultTimeout(8000);
      const terminals = existing ? [{ id: "t_existing", cwd: "/workspace" }] : [];
      let created = 0;
      await page.route("**/api/terminals", async (route) => {
        if (route.request().method() === "POST") {
          const info = { id: `t_new_${++created}`, cwd: "/workspace" };
          terminals.push(info);
          return route.fulfill({ json: info });
        }
        return route.fulfill({ json: { enabled: true, allowed: true, available: true, terminals } });
      });
      const open = () => page.evaluate(async () => { await (await import("/views/remote.js")).openRemote("terminal"); });
      await open();
      await page.getByRole("button", { name: "连接终端", exact: true }).waitFor();
      await open();
      assert.equal(created, 0);
      assert.deepEqual(await page.evaluate(() => window.termConnections), []);
      assert.equal(await page.locator(".term-tab").count(), 0);
      // 后台终端列表变化也不能在尚未手动连接时接入。
      const synced = page.waitForResponse("**/api/terminals");
      await page.evaluate(async () => { (await import("/views/terminal.js")).syncTerminals(); });
      await synced;
      await page.getByRole("button", { name: "连接终端", exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.termConnections), []);
      await page.getByRole("button", { name: "连接终端", exact: true }).click();
      await page.waitForFunction(() => window.termConnections.length === 1);
      assert.equal(created, existing ? 0 : 1);
      assert.equal(await page.locator(".term-tab").count(), 1);
      await page.evaluate(async () => { (await import("/views/remote.js")).leaveRemote(); });
      await open();
      assert.equal(await page.evaluate(() => window.termConnections.length), 1);
      await page.reload();
      await page.waitForFunction(() => window.booted);
      await page.getByRole("button", { name: "连接终端", exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.termConnections), []);
      assert.equal(created, existing ? 0 : 1);
      await page.getByRole("button", { name: "新建终端", exact: true }).click();
      await page.waitForFunction(() => window.termConnections.length === 1);
      assert.equal(created, existing ? 1 : 2);
    });
  }
}

async function touchInput(page) {
  const client = await page.context().newCDPSession(page);
  const point = (x, y, id = 0) => ({ x, y, id });
  const dispatch = (type, touchPoints = []) => client.send("Input.dispatchTouchEvent", { type, touchPoints });
  return {
    start: (x, y) => dispatch("touchStart", [point(x, y)]),
    move: (x, y) => dispatch("touchMove", [point(x, y)]),
    end: () => dispatch("touchEnd"),
    cancel: () => dispatch("touchCancel"),
    multi: (x, y) => dispatch("touchStart", [point(x, y), point(x + 30, y, 1)]),
  };
}

test("侧栏手势：左边缘右滑跟手展开，左滑收起，短滑回弹且不点击起点按钮", async (t) => {
  const { page } = await fixture(t, { mobile: true });
  const touch = await touchInput(page);
  const isOpen = () => page.locator(".layout").evaluate((el) => el.classList.contains("side-open"));
  await page.evaluate(async () => (await import("/views/sidebar.js")).closeSide());
  await page.waitForFunction(() => ui.sidebar.getBoundingClientRect().right <= 0);
  assert.equal(await page.locator(".sidebar").evaluate((el) => getComputedStyle(el).boxShadow), "none", "收起时无左边缘残留投影");

  await touch.start(20, 420);
  await touch.move(120, 420);
  assert.equal(await page.locator(".layout").evaluate((el) => el.classList.contains("side-dragging")), true);
  const drag = await page.evaluate(() => ({ right: ui.sidebar.getBoundingClientRect().right, opacity: Number(getComputedStyle(document.querySelector(".scrim")).opacity) }));
  assert.ok(Math.abs(drag.right - 100) < 2, "侧栏随手指移动 100px");
  assert.ok(drag.opacity > 0 && drag.opacity < 1, "遮罩随展开程度变化");
  await touch.end();
  assert.equal(await isOpen(), true);
  await page.waitForFunction(() => ui.sidebar.getBoundingClientRect().left === 0);

  // 从新建按钮上左滑，不能误触新建会话。
  const button = await page.locator(".sidebar-nav [data-nav=new]").boundingBox();
  const y = button.y + button.height / 2;
  await touch.start(200, y);
  await touch.move(90, y);
  await touch.move(40, y);
  await touch.end();
  assert.equal(await isOpen(), false);
  assert.equal(await page.evaluate(() => S.current), "web:1");
  await page.waitForFunction(() => ui.sidebar.getBoundingClientRect().right <= 0);

  await touch.start(20, 420);
  await touch.move(36, 420);
  await touch.end();
  assert.equal(await isOpen(), false, "短滑恢复收起状态");
  await page.locator(".menu-btn").tap();
  assert.equal(await isOpen(), true, "横滑后的下一次点击仍然可用");
});

test("侧栏手势：新建对话页仅在更多设置展开时拦截左边缘右滑", async (t) => {
  const { page } = await fixture(t, { mobile: true, feishu: true, bootstrap: { user: { id: "u1", role: "admin", files: true } } });
  await page.route("**/api/dirs/git?*", route => route.fulfill({ json: { repoRoot: "/workspace", branch: "main", branches: ["main"] } }));
  await page.locator(".sidebar-nav [data-nav=new]").tap();
  await page.waitForFunction(() => ui.sidebar.getBoundingClientRect().right <= 0);
  const touch = await touchInput(page);
  const swipe = async () => {
    await touch.start(20, 420);
    await touch.move(140, 420);
    await touch.end();
    return page.locator(".layout").evaluate(el => el.classList.contains("side-open"));
  };

  await page.locator(".ctx-bar").getByRole("button", { name: "更多设置" }).tap();
  const panel = page.locator("#draft-git-settings");
  await panel.waitFor({ state: "visible" });
  assert.equal(await swipe(), false, "弹层打开时不误开侧栏");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  assert.equal(await swipe(), true, "已隐藏的原生弹层不影响右滑");
});

test("侧栏手势：非边缘、纵向滚动、横向内容和多指取消均不误开", async (t) => {
  const { page } = await fixture(t, { mobile: true });
  const touch = await touchInput(page);
  await page.evaluate(async () => (await import("/views/sidebar.js")).closeSide());
  await page.waitForFunction(() => ui.sidebar.getBoundingClientRect().right <= 0);
  const assertClosed = async () => {
    assert.equal(await page.locator(".layout").evaluate((el) => el.classList.contains("side-open") || el.classList.contains("side-dragging")), false);
  };
  await touch.start(100, 420);
  await touch.move(220, 420);
  await touch.end();
  await assertClosed();

  await page.evaluate(() => { ui.msgInner.style.minHeight = "2400px"; ui.messages.scrollTop = 100; });
  await touch.start(20, 600);
  await touch.move(22, 560);
  await touch.move(24, 450);
  await touch.end();
  await assertClosed();
  assert.ok(await page.locator(".messages").evaluate((el) => el.scrollTop > 100), "纵向聊天滚动仍生效");

  await page.evaluate(() => {
    ui.messages.scrollTop = 0;
    const scroller = document.createElement("div");
    scroller.id = "horizontal-fixture";
    scroller.style.cssText = "position:absolute;left:0;top:300px;width:200px;height:80px;overflow-x:auto;z-index:6";
    scroller.innerHTML = '<div style="width:800px;height:60px">横向内容</div>';
    ui.main.append(scroller);
  });
  await touch.start(20, 340);
  await touch.move(150, 340);
  await touch.end();
  await assertClosed();

  await touch.start(20, 500);
  await touch.move(110, 500);
  await touch.multi(110, 500);
  await touch.cancel();
  await assertClosed();
  assert.equal(await page.locator(".layout").evaluate((el) => el.style.getPropertyValue("--side-reveal")), "");
});

for (const mobile of [false, true]) {
  test(`${mobile ? "触屏" : "桌面"}：多条微信会话归为同组、分页、刷新恢复并可打开旧会话`, async (t) => {
    const convs = Array.from({ length: 17 }, (_, i) => ({ key: `weixin:u1:${i}`, channel: "weixin", channelId: "u1", agent: "claude", cwd: "/workspace", title: `微信话题 ${i}`, activeAt: 100 - i }));
    const { page } = await fixture(t, { mobile, bootstrap: { conversations: [{ key: "web:1", channel: "web", channelId: "web", agent: "claude", cwd: "/workspace", activeAt: 1 }, ...convs] } });
    const group = page.locator('[data-group="weixin:weixin:u1"]');
    const header = group.locator(".conv-item.proj");
    const chats = page.locator('.conv-list [data-key^="weixin:"]');
    assert.equal(await group.count(), 1, "新 key 按账号归组，不会一条对话一个分组");
    await header.click();
    await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="weixin:"]').length === 5);
    await page.locator(".sub-more .conv-more").getByText("展开显示", { exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="weixin:"]').length === 15);
    await page.locator(".sub-more .conv-more").getByText("展开显示", { exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="weixin:"]').length === 17);
    await page.reload();
    await page.waitForFunction(() => window.booted && document.querySelectorAll('.conv-list [data-key^="weixin:"]').length === 5);
    if (mobile) await page.locator(".topbar .menu-btn").click();
    await chats.nth(2).click();
    await page.waitForFunction(() => S.current === "weixin:u1:2");
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal(await header.getAttribute("aria-expanded"), "true");
    assert.equal(await chats.nth(2).evaluate((el) => el.classList.contains("active")), true);
    await header.click();
    assert.equal(await chats.count(), 0);
  });

  test(`${mobile ? "触屏" : "桌面"}：新建会话预选最近目录，清除后使用专家同名目录`, async (t) => {
    const expert = { id: "e_helper", name: "助手", engine: "codex", cwd: "/workspace/expert-default", autoCwd: "/workspace/助手" };
    const latest = { key: "web:latest", channel: "web", channelId: "web", agent: "codex", expert, cwd: "/workspace/recent", activeAt: 100, title: "最近会话", busy: false };
    const bootstrap = { experts: [expert], conversations: [
      latest,
      { ...latest, key: "web:hidden", hidden: true, activeAt: 200, cwd: "/workspace/hidden" },
      { ...latest, key: "web:1", agent: "claude", expert: undefined, cwd: "/workspace/older", activeAt: 1 },
    ] };
    const { page } = await fixture(t, { mobile, feishu: true, bootstrap });
    await page.evaluate(() => {
      S.draftExpert = "claude";
      S.draftAgent = "claude";
      S.draftCwd = "/workspace/stale";
    });
    await page.locator(".sidebar-nav [data-nav=new]").click();
    const selection = () => page.evaluate(() => [S.current, S.draftExpert, S.draftAgent, S.draftCwd, location.hash]);
    assert.deepEqual(await selection(), [null, "e_helper", "codex", "/workspace/recent", "#new"]);
    assert.equal(await page.locator(".hero-dir").textContent(), "recent");

    // 刷新重新读取服务端最近会话，放弃未发送草稿里临时改过的选择。
    bootstrap.conversations[0] = { ...latest, cwd: "/workspace", activeAt: 300 };
    await page.evaluate(() => {
      S.draftCwd = "/workspace/unsent";
      localStorage.setItem("aim.expert", "claude");
      localStorage.setItem("aim.agent", "claude");
    });
    await page.reload();
    await page.waitForFunction(() => window.booted);
    assert.deepEqual(await selection(), [null, "e_helper", "codex", "/workspace", "#new"]);
    assert.equal(await page.locator(".hero-dir").textContent(), "workspace");
    if (mobile) {
      await page.locator(".ctx-dir svg").tap();
      await page.getByRole("button", { name: "改用专家目录", exact: true }).tap();
    } else {
      const dir = page.locator(".ctx-dir");
      const clear = page.getByRole("button", { name: "不在项目中工作", exact: true });
      const hint = page.locator(".ctx-dir-tip");
      const original = await dir.boundingBox();
      await dir.locator("svg").waitFor({ state: "visible" });
      await dir.locator(".label").hover();
      assert.equal(await dir.locator("svg").isVisible(), false);
      assert.deepEqual(await dir.boundingBox(), original, "图标替换时名称和按钮宽度稳定");
      assert.equal(await hint.isVisible(), false);
      await clear.hover();
      await hint.waitFor({ state: "visible" });
      assert.equal(await hint.textContent(), "不在项目中工作");
      await page.keyboard.press("Escape");
      await hint.waitFor({ state: "hidden" });
      await page.mouse.move(0, 0);
      await dir.focus();
      await page.keyboard.press("Tab");
      assert.equal(await clear.evaluate(el => el === document.activeElement), true);
      await hint.waitFor({ state: "visible" });
      await page.keyboard.press("Enter");
      assert.equal(await dir.evaluate(el => el === document.activeElement), true);
      assert.equal(await clear.count(), 0);
    }
    assert.equal(await page.locator(".hero-dir").textContent(), "助手");

    // 自动目录由服务器确定，显式选中的根目录始终按原路径提交。
    if (!mobile) {
      await page.locator(".hero-dir").click();
      await page.getByRole("button", { name: "使用此目录", exact: true }).click();
    }
    let created;
    await page.route("**/api/conversations", async (route) => {
      created = route.request().postDataJSON();
      const info = { ...latest, key: "web:created", cwd: created.cwd ?? expert.autoCwd };
      bootstrap.conversations.push(info);
      await route.fulfill({ json: info });
    });
    await page.evaluate(async () => {
      const { ensureConversation } = await import("/views/composer.js");
      await ensureConversation();
    });
    assert.deepEqual(created, mobile ? { expert: "e_helper" } : { expert: "e_helper", cwd: "/workspace" });
    await page.reload();
    await page.waitForFunction(() => window.booted);
    assert.equal(await page.evaluate(() => S.current), "web:created", "创建后刷新仍打开该会话");
  });
}

for (const mobile of [false, true]) {
  test(`${mobile ? "触屏" : "桌面"}：仓库草稿的更多设置可切换分支和创建工作树`, async t => {
    const { page } = await fixture(t, { mobile, feishu: true, bootstrap: { user: { id: "u1", role: "admin", files: true } } });
    let branch = "main";
    const switches = [];
    await page.route("**/api/dirs/git?*", route => {
      const dir = new URL(route.request().url()).searchParams.get("path");
      return route.fulfill({ json: dir === "/workspace/repo"
        ? { eligible: true, repoRoot: dir, branch, branches: ["main", "topic"] }
        : { eligible: false } });
    });
    await page.route("**/api/dirs/git-switch", route => {
      const body = route.request().postDataJSON();
      switches.push(body);
      branch = body.branch;
      return route.fulfill({ json: { ok: true } });
    });
    await page.locator(".sidebar-nav [data-nav=new]").click();
    const pick = dir => page.evaluate(async dir => (await import("/views/conv-actions.js")).setDraftDirectory(dir), dir);
    const more = page.locator(".ctx-bar").getByRole("button", { name: "更多设置" });
    await pick("/workspace/repo");
    await more.click();
    const panel = page.getByRole("dialog", { name: "更多设置" });
    const toggle = panel.getByRole("switch", { name: "新建工作树" });
    const select = panel.getByRole("combobox", { name: "分支", exact: true });
    await select.waitFor();
    const bottom = () => panel.evaluate(el => el.getBoundingClientRect().bottom);
    const anchor = await more.boundingBox();
    assert.equal(await bottom(), anchor.y - 6);
    await page.keyboard.press("Escape");

    // 让已探测的分支信息过期，卡住第二次请求，分别测量加载中和加载后的底边。
    await page.clock.setFixedTime(new Date(Date.now() + 60_000));
    let releaseProbe;
    const delayProbe = new Promise(resolve => { releaseProbe = resolve; });
    await page.route("**/api/dirs/git?*", async route => {
      await delayProbe;
      await route.fallback();
    }, { times: 1 });
    await more.click();
    try {
      await panel.getByText("正在读取分支…").waitFor();
      assert.equal(await bottom(), anchor.y - 6);
    } finally {
      releaseProbe();
    }
    await select.waitFor();
    assert.equal(await bottom(), anchor.y - 6);
    await select.selectOption("topic");
    await page.waitForFunction(() => document.querySelector(".draft-git-branch select")?.value === "topic" && !document.querySelector(".draft-git-branch select")?.disabled);
    assert.deepEqual(switches, [{ path: "/workspace/repo", branch: "topic" }]);
    await toggle.click();
    await panel.getByRole("combobox", { name: "基线分支" }).selectOption("main");
    await panel.getByRole("textbox").fill("feat/isolated");
    assert.equal(switches.length, 1);
    const rect = await panel.boundingBox();
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= page.viewportSize().width && rect.y + rect.height <= page.viewportSize().height);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.equal(await more.evaluate(el => el === document.activeElement), true);
    await more.click();
    assert.equal(await panel.getByRole("textbox").inputValue(), "feat/isolated");
    assert.equal(await panel.getByRole("combobox").inputValue(), "main");
    await page.keyboard.press("Escape");
    if (mobile) {
      await pick("/workspace/plain");
      await more.waitFor({ state: "hidden" });
    } else {
      let created;
      await page.route("**/api/conversations", route => {
        created = route.request().postDataJSON();
        return route.fulfill({ json: { key: "web:created", agent: "codex", cwd: "/workspace/wt" } });
      });
      await page.evaluate(async () => (await import("/views/composer.js")).ensureConversation());
      assert.equal(created.cwd, "/workspace/repo");
      assert.deepEqual(created.worktree, { baseBranch: "main", branch: "feat/isolated" });
      assert.equal(await more.count(), 0);
    }
  });
}

test("顶部新建：旧会话沿用内置专家，不可用专家回退；没有历史会话时仍可刷新", async (t) => {
  const { page } = await fixture(t, { feishu: true });
  await page.evaluate(() => {
    S.convs.clear();
    S.convs.set("web:legacy", { key: "web:legacy", agent: "codex", cwd: "/workspace/legacy", activeAt: 1 });
  });
  await page.locator(".sidebar-nav [data-nav=new]").click();
  assert.deepEqual(await page.evaluate(() => [S.draftExpert, S.draftAgent, S.draftCwd]), ["codex", "codex", "/workspace/legacy"]);
  await page.evaluate(() => {
    S.convs.get("web:legacy").expert = { id: "deleted-expert" };
  });
  await page.locator(".sidebar-nav [data-nav=new]").click();
  assert.deepEqual(await page.evaluate(() => [S.draftExpert, S.draftCwd]), ["claude", "/workspace/legacy"]);

  const empty = await fixture(t, { feishu: true, bootstrap: { conversations: [] } });
  await empty.page.locator(".sidebar-nav [data-nav=new]").click();
  await empty.page.reload();
  await empty.page.waitForFunction(() => window.booted);
  assert.deepEqual(await empty.page.evaluate(() => [S.current, S.draftExpert, S.draftCwd, location.hash]), [null, "claude", null, "#new"]);
});

test("Bot 分类和内部条目可分层拖拽，子对话随 Bot 移动，刷新从账号恢复", async (t) => {
  const { page } = await fixture(t, { order: ["recent", "/workspace"], bootstrap: {
    personalBots: [
      { id: "one", name: "共享助手", isShared: true, members: [], sharedConvKey: "web:shared", dmConvKey: "web:dm", defaultConvKey: "web:dm" },
      { id: "two", name: "私人助手", defaultConvKey: "web:two" },
    ],
    botChannels: [{ id: "one", name: "讨论", botCount: 0 }],
  } });
  const section = page.locator('[data-group="bots"]');
  const shared = page.locator('[data-personal-bot="one"]');
  const channel = page.locator('[data-channel-id="one"]');
  const itemOrder = () => page.locator("[data-bot-item]").evaluateAll((rows) => rows.map((r) => r.dataset.botItem));
  assert.deepEqual(await groupOrder(page), ["bots", "recent", "projects"]);
  assert.deepEqual(await itemOrder(), ["bot:one", "bot:two", "channel:one"]);
  await channel.dragTo(section);
  assert.deepEqual(await groupOrder(page), ["bots", "recent", "projects"]);
  assert.deepEqual(await itemOrder(), ["bot:one", "bot:two", "channel:one"]);
  await channel.dragTo(shared, { targetPosition: { x: 16, y: 2 } });
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/ui/bot-item-order") && r.ok()),
    shared.dragTo(page.locator('[data-personal-bot="two"]'), { targetPosition: { x: 16, y: 25 } }),
  ]);
  const expected = ["channel:one", "bot:two", "bot:one"];
  assert.deepEqual(await itemOrder(), expected);
  assert.equal(await page.locator(".bot-sub-row").count(), 0, "共享 Bot 不再渲染「共享对话」子行");
  await section.locator(".conv-item").click();
  await shared.waitFor({ state: "detached" });
  assert.deepEqual(await itemOrder(), []);
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/ui/dir-order") && r.request().postDataJSON().order?.[1] === "bots"),
    section.dragTo(page.locator('[data-group="projects"]'), { targetPosition: { x: 16, y: 2 } }),
  ]);
  await page.reload();
  await page.waitForFunction(() => window.booted);
  assert.deepEqual(await groupOrder(page), ["recent", "bots", "projects"]);
  await section.locator(".conv-item").click();
  await shared.waitFor();
  assert.deepEqual(await itemOrder(), expected);
  await shared.click({ button: "right" });
  await page.getByText("置顶", { exact: true }).click();
  assert.deepEqual(await itemOrder(), ["bot:one", "channel:one", "bot:two"]);
  await channel.click({ button: "right" });
  await page.getByText("下移", { exact: true }).click();
  assert.deepEqual(await itemOrder(), ["bot:one", "bot:two", "channel:one"]);
});

test("项目分组折叠、飞书分组与项目目录独立拖拽，整组会话跟随，刷新及新设备保留顺序", async (t) => {
  const initial = ["/workspace/project-a", "/workspace", "/workspace/project-b"];
  const { page, getOrder } = await fixture(t, { feishu: true, projects: true, order: initial });
  const projects = page.locator('[data-group="projects"]');
  const bot = page.locator('[data-bot="bot"]');
  const projectA = page.locator('[data-dir="/workspace/project-a"]');
  const projectB = page.locator('[data-dir="/workspace/project-b"]');
  assert.deepEqual(await groupOrder(page), ["bots", "recent", "projects", "feishu:bot", "feishu:empty"]);
  assert.deepEqual(await projDirOrder(page), initial, "恢复项目分组时保留旧的项目顺序");
  await projects.locator(".conv-item.proj").click();
  assert.deepEqual(await projDirOrder(page), [], "折叠项目分组后隐藏下属项目行");
  await projects.locator(".conv-item.proj").click();
  assert.deepEqual(await projDirOrder(page), initial);
  await bot.locator(".conv-item.proj").click();
  await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="feishu:bot:"]').length === 5);
  await bot.dragTo(projects, { targetPosition: { x: 20, y: 2 } });
  const expectedTop = ["bots", "recent", "feishu:bot", "projects", "feishu:empty"];
  assert.deepEqual(await groupOrder(page), expectedTop);
  const children = await bot.evaluate((row) => {
    const keys = [];
    for (let el = row.nextElementSibling; el && !el.classList.contains("proj-row"); el = el.nextElementSibling) if (el.dataset.key) keys.push(el.dataset.key);
    return keys;
  });
  assert.equal(children.length, 5, "展开后的飞书会话与分组一起移动");
  assert.ok(children.every((key) => key.startsWith("feishu:bot:")));
  const savedOrder = page.waitForResponse((res) => res.url().endsWith("/api/ui/dir-order") && res.ok());
  await projectB.dragTo(projectA, { targetPosition: { x: 20, y: 2 } });
  const expectedDirs = [initial[2], initial[0], initial[1]];
  assert.deepEqual(await projDirOrder(page), expectedDirs);
  await savedOrder;
  assert.ok(getOrder().includes("projects"));
  await page.evaluate(() => {
    S.bots[0].name = "机器人新名字";
    S.convs.get("feishu:bot:0").activeAt = Date.now();
    window.renderSidebar();
  });
  assert.deepEqual(await groupOrder(page), expectedTop, "改名和新消息不改变固定位置");
  assert.deepEqual(await projDirOrder(page), expectedDirs);
  await page.evaluate(() => localStorage.removeItem("aim.side"));
  await page.reload();
  await page.waitForFunction(() => window.booted);
  assert.deepEqual(await groupOrder(page), expectedTop, "仅从账号配置恢复顶层顺序");
  assert.deepEqual(await projDirOrder(page), expectedDirs, "仅从账号配置恢复项目顺序");
});

for (const mobile of [false, true]) {
  test(`${mobile ? "触屏" : "桌面"}：项目删除需确认，取消不发送，失败可重试，删除当前项目后进入新对话`, async (t) => {
    const { page, getDeletes, failDelete } = await fixture(t, { mobile, projects: true });
    const project = page.locator('[data-dir="/workspace/project-a"]');
    await project.locator(".conv-item.proj").click();
    await page.locator('.conv-item:not(.recent)[data-key="web:a"]').click();
    await page.waitForFunction(() => S.current === "web:a");
    if (mobile) await page.locator(".topbar .menu-btn").click();
    const openDelete = async () => {
      await project.click({ button: "right" });
      await page.getByText("删除项目…", { exact: true }).click();
      await page.locator(".confirm-dialog").waitFor();
    };
    await openDelete();
    assert.equal(getDeletes(), 0);
    assert.match(await page.locator(".confirm-dialog").textContent(), /全部文件、子目录/);
    assert.match(await page.locator(".dialog-sub").textContent(), /\/workspace\/project-a/);
    await page.locator(".confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
    await page.locator(".confirm-dialog").waitFor({ state: "detached" });
    assert.equal(getDeletes(), 0);
    assert.equal(await project.isVisible(), true);
    failDelete();
    await openDelete();
    await page.locator(".confirm-dialog").getByRole("button", { name: "删除项目", exact: true }).click();
    await page.getByText("删除项目失败：测试删除失败", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => S.current), "web:a");
    assert.equal(await project.isVisible(), true);
    await page.locator(".confirm-dialog").waitFor({ state: "detached" });
    failDelete(false);
    await page.evaluate(() => { S.draftCwd = "/workspace/project-a/nested"; });
    await openDelete();
    await page.locator(".confirm-dialog").getByRole("button", { name: "删除项目", exact: true }).click();
    await project.waitFor({ state: "detached" });
    assert.equal(getDeletes(), 2);
    assert.deepEqual(await page.evaluate(() => [S.current, S.draftCwd]), [null, null]);
    assert.equal(await page.locator('[data-key="web:a"]').count(), 0);
    assert.equal(await page.locator('[data-dir="/workspace/project-b"]').isVisible(), true);
    assert.equal(await page.locator('[data-dir="/workspace"]').isVisible(), true);
    await page.locator('[data-dir="/workspace"]').click({ button: "right" });
    assert.equal(await page.getByText("删除项目…", { exact: true }).count(), 0);
    await page.reload();
    await page.waitForFunction(() => window.booted);
    assert.equal(await project.count(), 0, "刷新后项目不会重新出现");
  });
}

test("目录选择器：空文件夹可确认删除，根目录没有删除入口", async (t) => {
  const { page, getDeletes } = await fixture(t);
  await page.evaluate(async () => { await (await import("/views/conv-actions.js")).changeCwd(); });
  const picker = page.locator(".dir-picker");
  assert.equal(await picker.getByRole("button", { name: "删除文件夹…", exact: true }).isVisible(), false);
  await picker.locator(".dir-item").filter({ hasText: "empty" }).click();
  await picker.getByRole("button", { name: "删除文件夹…", exact: true }).click();
  assert.equal(getDeletes(), 0);
  await page.locator(".confirm-dialog").getByRole("button", { name: "删除项目", exact: true }).click();
  await picker.getByRole("button", { name: "删除文件夹…", exact: true }).waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelectorAll(".dir-picker .dir-item").length === 0);
  assert.equal(getDeletes(), 1);
  assert.equal(await picker.getByRole("button", { name: "删除文件夹…", exact: true }).isVisible(), false);
});

test("触屏分组菜单：飞书与项目可互相置顶、上下移动，移除历史会话入口", async (t) => {
  const { page } = await fixture(t, { mobile: true, feishu: true, projects: true });
  const bot = page.locator('[data-bot="bot"]');
  await bot.click({ button: "right" });
  assert.equal(await page.getByText("历史会话…", { exact: true }).count(), 0);
  assert.equal(await page.getByText("删除项目…", { exact: true }).count(), 0);
  await page.getByText("置顶", { exact: true }).click();
  assert.equal((await groupOrder(page))[0], "feishu:bot");
  await bot.click({ button: "right" });
  await page.getByText("下移", { exact: true }).click();
  assert.equal((await groupOrder(page))[1], "feishu:bot");
  await bot.click({ button: "right" });
  await page.getByText("上移", { exact: true }).click();
  assert.equal((await groupOrder(page))[0], "feishu:bot");
  await page.locator('[data-dir="/workspace/project-b"]').click({ button: "right" });
  await page.getByText("置顶", { exact: true }).click();
  assert.equal((await groupOrder(page))[0], "/workspace/project-b");
});

for (const mobile of [false, true]) {
  test(`${mobile ? "触屏" : "桌面"}：微信与飞书统一分组，记住折叠、显示状态、排序，渠道图标不可新建`, async (t) => {
    const wx = { key: "weixin:u1", channel: "weixin", channelId: "u1", agent: "codex", title: "微信里的聊天", cwd: "/workspace/weixin", activeAt: 200, busy: true, expert: { id: "e_helper", name: "助手", engine: "codex" } };
    const initial = ["/workspace", "weixin:weixin:u1", "feishu:bot", "feishu:empty"];
    const web = { key: "web:1", channel: "web", channelId: "web", agent: "claude", title: "Test", cwd: "/workspace", activeAt: 1, busy: false };
    const { page, getOrder } = await fixture(t, { mobile, feishu: true, order: initial, bootstrap: { conversations: [web, wx] } });
    const group = page.locator('[data-group="weixin:weixin:u1"]');
    const header = group.locator(".conv-item.proj");
    const chat = page.locator('[data-key="weixin:u1"]');
    assert.deepEqual(await groupOrder(page), ["bots", "recent", ...initial], "沿用微信原来的排序键");
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    assert.equal(await chat.count(), 0);
    assert.equal(await header.locator(".conv-spin").count(), 1, "收起时仍显示运行状态");
    assert.equal(await group.locator(".weixin-mark").isVisible(), true);
    assert.equal(await group.locator(".bot-plus").count(), 0);
    assert.equal(await group.locator(".proj-new, .bot-new").count(), 0);
    if (!mobile) {
      await header.hover();
      assert.equal(await group.locator(".weixin-mark").isVisible(), true);
    }
    await header.click();
    assert.equal(await chat.locator(".title").textContent(), wx.title);
    assert.equal(await header.locator(".conv-spin").count(), 0);
    assert.equal(await chat.locator(".conv-spin").count(), 1);
    await page.reload();
    await page.waitForFunction(() => window.booted);
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal(await header.getAttribute("aria-expanded"), "true", "刷新后保留展开状态");
    await chat.click();
    await page.waitForFunction(() => S.current === "weixin:u1");
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal(await chat.evaluate((el) => el.classList.contains("active")), true);
    await header.click();
    assert.equal(await chat.count(), 0, "正在看的微信会话也能收起");
    await page.evaluate(() => {
      S.pending.set("wx-ask", { convKey: "weixin:u1", settled: false });
      window.renderSidebar();
    });
    assert.equal(await header.locator(".dot.ask").count(), 1, "待处理状态汇总到分组标题");
    const beforeIcon = await page.evaluate(() => [S.current, S.draftExpert, S.draftAgent, S.draftCwd]);
    await group.locator(".bot-channel").click();
    assert.deepEqual(await page.evaluate(() => [S.current, S.draftExpert, S.draftAgent, S.draftCwd]), beforeIcon, "点击渠道标识不创建草稿");
    assert.equal(await header.getAttribute("aria-expanded"), "false", "点击渠道标识不展开分组");
    await page.reload();
    await page.waitForFunction(() => window.booted);
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal(await header.getAttribute("aria-expanded"), "true", "刷新后自动展开仍在查看的微信会话");
    await group.click({ button: "right" });
    const savedOrder = page.waitForResponse((res) => res.url().endsWith("/api/ui/dir-order") && res.request().postDataJSON().order?.[0] === "weixin:weixin:u1" && res.ok());
    await page.getByText("置顶", { exact: true }).click();
    assert.equal((await groupOrder(page))[0], "weixin:weixin:u1");
    await savedOrder;
    assert.equal(getOrder()[0], "weixin:weixin:u1");
    if (!mobile) {
      await group.dragTo(page.locator('[data-bot="bot"]'), { targetPosition: { x: 20, y: 2 } });
      assert.deepEqual(await groupOrder(page), ["bots", "recent", ...initial], "微信可拖到飞书前面");
    }
    await page.goto("https://sidebar.example.test/#weixin%3Au1");
    await page.reload();
    await page.waitForFunction(() => window.booted && S.current === "weixin:u1");
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal(await header.getAttribute("aria-expanded"), "true", "直达微信会话自动展开");
    assert.equal(await chat.evaluate((el) => el.classList.contains("active")), true);
  });

  test(`${mobile ? "触屏" : "桌面"}：飞书分组展开、分页、记住折叠状态，渠道图标不可新建`, async (t) => {
    const { page, getBotLoads } = await fixture(t, { mobile, feishu: true });
    const bot = page.locator('[data-bot="bot"]');
    const header = bot.locator(".conv-item.proj");
    const chats = page.locator('.conv-list [data-key^="feishu:bot:"]');
    assert.equal(getBotLoads(), 0);
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    assert.equal(await bot.locator(".feishu-mark").isVisible(), true);
    assert.equal(await bot.locator(".bot-plus").count(), 0);
    assert.equal(await page.locator(".bot-row .proj-new, .bot-row .bot-new").count(), 0);
    assert.equal(await page.locator('[data-dir="/workspace"] .proj-new').count(), 1, "Web 项目保留新建入口");
    if (!mobile) {
      await header.hover();
      assert.equal(await bot.locator(".feishu-mark").isVisible(), true);
      await page.mouse.move(1000, 100);
      assert.equal(await bot.locator(".feishu-mark").isVisible(), true);
      await header.focus();
      assert.equal(await bot.locator(".feishu-mark").isVisible(), true);
    }
    await header.click();
    await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="feishu:bot:"]').length === 5);
    if (mobile) {
      await header.focus();
      assert.equal(await bot.locator(".feishu-mark").isVisible(), true, "触屏点击或聚焦后仍显示渠道图标");
    }
    assert.equal(await chats.first().locator(".title").textContent(), "飞书聊天 0");
    assert.equal(getBotLoads(), 1);
    await page.locator(".sub-more .conv-more").getByText("展开显示", { exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="feishu:bot:"]').length === 15);
    await page.locator(".sub-more .conv-more").getByText("展开显示", { exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="feishu:bot:"]').length === 17);
    await page.locator(".sub-more .conv-more").getByText("收起", { exact: true }).click();
    assert.equal(await chats.count(), 5);
    await header.click();
    assert.equal(await chats.count(), 0);
    await page.reload();
    await page.waitForFunction(() => window.booted);
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    await header.click();
    await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="feishu:bot:"]').length === 5);
    await chats.nth(2).click();
    await page.waitForFunction(() => S.current === "feishu:bot:2");
    if (mobile) await page.locator(".topbar .menu-btn").click();
    assert.equal(await chats.nth(2).evaluate((el) => el.classList.contains("active")), true);
    await header.click();
    assert.equal(await chats.count(), 0, "当前会话所在分组也能折叠");
    const beforeIcon = await page.evaluate(() => [S.current, S.draftExpert, S.draftAgent, S.draftCwd]);
    await bot.locator(".bot-channel").click();
    assert.deepEqual(await page.evaluate(() => [S.current, S.draftExpert, S.draftAgent, S.draftCwd]), beforeIcon, "点击渠道标识不创建草稿");
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator(".modal").count(), 0);
    await page.locator('[data-bot="empty"] .conv-item.proj').click();
    await page.getByText("还没有会话", { exact: true }).waitFor();
  });
}

test("飞书分组：加载失败可重试，刷新后补齐展开的列表，直达会话自动展开", async (t) => {
  const { page, failBotLoad } = await fixture(t, { feishu: true });
  const header = page.locator('[data-bot="bot"] .conv-item.proj');
  failBotLoad();
  await header.click();
  await page.getByRole("button", { name: "加载失败，点击重试", exact: true }).waitFor();
  failBotLoad(false);
  await page.getByRole("button", { name: "加载失败，点击重试", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.conv-list [data-key^="feishu:bot:"]').length === 5);
  await page.reload();
  await page.waitForFunction(() => window.booted && document.querySelectorAll('.conv-list [data-key^="feishu:bot:"]').length === 5);
  await header.click();
  await page.goto("https://sidebar.example.test/#feishu%3Abot%3A2");
  await page.reload();
  await page.waitForFunction(() => window.booted && document.querySelectorAll('.conv-list [data-key^="feishu:bot:"]').length === 5);
  assert.equal(await header.getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator('[data-key="feishu:bot:2"]').evaluate((el) => el.classList.contains("active")), true);
});

async function openEditor(page, mobile = false) {
  const more = page.locator("#sidebar-more");
  if (mobile) await more.tap();
  else { await more.focus(); await more.press("ArrowDown"); }
  await page.getByRole("menuitem", { name: "编辑侧边栏", exact: true }).click();
  await page.getByRole("dialog", { name: "编辑侧边栏", exact: true }).waitFor();
}

test("侧栏设置占用主区域，返回原会话保留草稿和阅读位置", async (t) => {
  const { page } = await fixture(t);
  const input = page.getByPlaceholder("随心输入");
  await input.fill("未发送的草稿");
  await page.evaluate(() => {
    ui.msgInner.style.minHeight = "3000px";
    ui.follow = false;
    ui.messages.scrollTop = 450;
  });
  await page.locator('.sidebar-nav [data-nav="settings"]').click();
  const settings = page.getByRole("main", { name: "设置" });
  await settings.waitFor();
  assert.equal(await settings.getByRole("button", { name: "返回", exact: true, includeHidden: true }).count(), 0);
  assert.equal(await settings.getByRole("button", { name: "会话列表", includeHidden: true }).isVisible(), false);
  assert.equal(await page.locator(".overlay").count(), 0);
  assert.equal(await input.isVisible(), false);
  assert.equal(await page.locator('.sidebar-nav [data-nav="settings"].active').count(), 1);
  await page.locator('.conv-item.recent[data-key="web:1"]').click();
  await settings.waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "未发送的草稿");
  assert.equal(await page.evaluate(() => ui.messages.scrollTop), 450);
  assert.equal(new URL(page.url()).hash, "#web%3A1");
});

test("较早的会话在设置页重连和刷新，返回仍是原会话", async (t) => {
  const { page } = await fixture(t, { projects: true });
  const settings = page.getByRole("main", { name: "设置" });
  await page.locator('.sidebar-nav [data-nav="settings"]').click();
  await settings.getByRole("button", { name: "修改名称" }).click();
  const name = settings.locator('input[autocomplete="username"]');
  await name.fill("未保存的名称");
  const other = page.locator('.conv-item.recent[data-key="web:b"]');
  await other.click({ button: "right" });
  await page.locator(".menu").getByRole("button", { name: "分叉", exact: true }).click();
  await page.locator(".confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
  await page.locator(".confirm-dialog").waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => S.current), "web:1");
  await page.evaluate(async () => {
    const { WS } = await import("/lib/ws.js");
    WS.sock.onmessage({ data: JSON.stringify({ t: "replay", reset: true, key: S.current }) });
  });
  assert.equal(new URL(page.url()).hash, "#settings/account");
  await page.locator('.conv-item.recent[data-key="web:1"]').click();
  await page.locator(".confirm-dialog").getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(await name.inputValue(), "未保存的名称");
  const warning = page.waitForEvent("dialog").then(async (dialog) => {
    assert.equal(dialog.type(), "beforeunload");
    await dialog.accept();
  });
  await Promise.all([warning, page.reload()]);
  await page.locator('.conv-item.recent[data-key="web:1"]').click();
  await settings.waitFor({ state: "detached" });
  assert.equal(new URL(page.url()).hash, "#web%3A1");
  assert.equal(await page.evaluate(() => S.current), "web:1");
});

test("触屏首次加载账号表单期间可以离开，加载完成后仍在所选页面", async (t) => {
  const { page } = await fixture(t, { mobile: true });
  let release;
  const delay = new Promise((resolve) => { release = resolve; });
  await page.route("**/settings/security.js", async (route) => {
    await delay;
    await route.fallback();
  });
  const loaded = page.waitForResponse("**/settings/security.js");
  await page.locator('.sidebar-nav [data-nav="settings"]').click();
  try {
    await page.locator('.settings-page[aria-busy="true"]').waitFor();
    const settings = page.getByRole("main", { name: "设置" });
    assert.equal(await settings.getByRole("button", { name: "返回", exact: true, includeHidden: true }).count(), 0);
    await settings.getByRole("button", { name: "返回原页面" }).tap();
    await settings.waitFor({ state: "detached" });
  } finally {
    release();
  }
  await loaded;
  assert.equal(await page.getByRole("main", { name: "设置" }).count(), 0);
  assert.equal(await page.getByPlaceholder("随心输入").isVisible(), true);
});

test("更多：悬停跨过间隙可操作，离开关闭；点击固定，键盘可关闭，设置从顶栏移走", async (t) => {
  const { page } = await fixture(t);
  const more = page.locator("#sidebar-more");
  await more.hover();
  const menu = page.getByRole("menu", { name: "更多菜单" });
  await menu.waitFor();
  assert.equal(await page.getByRole("menuitem", { name: "设置", exact: true }).count(), 0);
  await page.getByRole("menuitem", { name: "编辑侧边栏", exact: true }).hover();
  await page.waitForTimeout(300);
  assert.equal(await menu.isVisible(), true);
  await page.mouse.move(1100, 700);
  await menu.waitFor({ state: "detached" });
  assert.equal(await more.getAttribute("aria-expanded"), "false");
  await more.click();
  await page.mouse.move(1100, 700);
  await page.waitForTimeout(300);
  assert.equal(await menu.isVisible(), true);
  await more.focus();
  await more.press("ArrowDown");
  await page.keyboard.press("Escape");
  assert.equal(await more.evaluate((el) => el === document.activeElement), true);
  await page.locator(".top-more").click();
  assert.equal(await page.locator(".top-menu").getByRole("button", { name: "设置", exact: true }).count(), 0);
  assert.equal(await page.locator(".top-menu").getByRole("button", { name: "定时发送", exact: true }).isVisible(), true);
});

for (const mobile of [false, true]) {
  for (const colorScheme of ["light", "dark"]) {
    test(`${mobile ? "触屏" : "桌面"} ${colorScheme}：勾选、拖动、保存、刷新，收起的菜单保持顺序和状态`, async (t) => {
      const { page, getSaved } = await fixture(t, { mobile, colorScheme });
      await openEditor(page, mobile);
      const dialog = page.getByRole("dialog", { name: "编辑侧边栏", exact: true });
      await dialog.getByRole("checkbox", { name: "定时任务", exact: true }).uncheck();
      await dialog.getByRole("checkbox", { name: "远程控制", exact: true }).uncheck();
      await dialog.getByRole("checkbox", { name: "设置", exact: true }).uncheck();
      const grip = dialog.getByRole("button", { name: "调整资料库顺序", exact: true });
      const from = await grip.boundingBox();
      const target = await dialog.locator('[data-nav="new"]').boundingBox();
      if (mobile) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x + from.width / 2, y: from.y + from.height / 2 }] });
        for (let step = 1; step <= 10; step++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + from.width / 2, y: from.y + (target.y - from.y) * step / 10 }] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(from.x + from.width / 2, target.y + 4, { steps: 12 });
        await page.mouse.up();
      }
      assert.equal(await dialog.locator(".sidebar-edit-row").first().getAttribute("data-nav"), "library");
      await page.screenshot({ path: `/tmp/agent-loft-sidebar-editor-${mobile ? "mobile" : "desktop"}-${colorScheme}.png` });
      await dialog.getByRole("button", { name: "完成", exact: true }).click();
      await dialog.waitFor({ state: "detached" });
      assert.deepEqual(getSaved().filter((it) => it.visible).map((it) => it.id), ["library", "new", "search", "memos"]);
      assert.deepEqual(await page.locator(".sidebar-nav [data-nav]").evaluateAll((els) => els.map((el) => el.dataset.nav)), ["library", "new", "search", "memos"]);
      await page.reload();
      await page.waitForFunction(() => window.booted);
      if (mobile) await page.locator(".topbar .menu-btn").click();
      assert.deepEqual(await page.locator(".sidebar-nav [data-nav]").evaluateAll((els) => els.map((el) => el.dataset.nav)), ["library", "new", "search", "memos"]);
      await page.evaluate(() => { S.view = "remote"; S.remoteLive.terminals = 1; window.renderSidebar(); });
      assert.equal(await page.locator("#sidebar-more").evaluate((el) => el.classList.contains("active") && el.classList.contains("live")), true);
      if (mobile) await page.locator("#sidebar-more").tap();
      else { await page.locator("#sidebar-more").focus(); await page.keyboard.press("ArrowDown"); }
      assert.deepEqual(await page.locator(".side-more-menu [data-nav]").evaluateAll((els) => els.map((el) => el.dataset.nav)), ["tasks", "remote", "settings"]);
      assert.equal(await page.locator('.side-more-menu [data-nav="remote"]').evaluate((el) => el.classList.contains("active") && el.classList.contains("live")), true);
      const rect = await page.locator(".side-more-menu").boundingBox();
      const viewport = page.viewportSize();
      assert.ok(rect.x >= 0 && rect.x + rect.width <= viewport.width && rect.y + rect.height <= viewport.height);
      await page.screenshot({ path: `/tmp/agent-loft-sidebar-${mobile ? "mobile" : "desktop"}-${colorScheme}.png` });
    });
  }
}

test("编辑：取消不保存；保存失败保留编辑；支持键盘排序和把所有菜单收进更多", async (t) => {
  const { page, getSaves, failSave } = await fixture(t);
  await openEditor(page);
  let dialog = page.getByRole("dialog", { name: "编辑侧边栏", exact: true });
  await dialog.getByRole("checkbox", { name: "搜索", exact: true }).uncheck();
  await page.keyboard.press("Escape");
  await page.locator(".overlay").click({ position: { x: 1, y: 1 } });
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await dialog.getByRole("checkbox", { name: "搜索", exact: true }).isChecked(), false);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(getSaves(), 0);
  assert.equal(await page.locator('.sidebar-nav [data-nav="search"]').isVisible(), true);
  await openEditor(page);
  dialog = page.getByRole("dialog", { name: "编辑侧边栏", exact: true });
  await dialog.getByRole("button", { name: "调整搜索顺序", exact: true }).press("ArrowUp");
  assert.equal(await dialog.locator(".sidebar-edit-row").first().getAttribute("data-nav"), "search");
  for (const checkbox of await dialog.getByRole("checkbox").all()) await checkbox.uncheck();
  failSave();
  await dialog.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByText("侧边栏保存失败：测试保存失败", { exact: true }).waitFor();
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await dialog.getByRole("checkbox", { checked: true }).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "完成", exact: true }).isEnabled(), true);
  assert.equal(await page.locator('.sidebar-nav [data-nav="search"]').isVisible(), true);
  failSave(false);
  await dialog.getByRole("button", { name: "完成", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await page.locator(".sidebar-nav [data-nav]").count(), 0);
  await page.locator("#sidebar-more").focus();
  await page.keyboard.press("ArrowDown");
  assert.deepEqual(await page.locator(".side-more-menu [data-nav]").evaluateAll((els) => els.map((el) => el.dataset.nav)), ["search", "new", "tasks", "library", "memos", "remote", "settings"]);
});

for (const mobile of [false, true]) {
  test(`备忘录 ${mobile ? "手机" : "桌面"}：目录、编辑、粘贴图片、保存后重开预览`, async t => {
    const { page } = await fixture(t, { mobile });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZBoAAAAASUVORK5CYII=", "base64");
    let text = "# 日记", attachments = 0, offline = mobile;
    const file = "旅行/今天.md";
    await page.route("**/api/memos/**", async route => {
      const u = new URL(route.request().url());
      const p = u.searchParams.get("path");
      const op = u.pathname.split("/").pop();
      let json;
      if (op === "sources") json = [{ id: "vault", kind: "webdav", name: "我的笔记" }];
      if (op === "tree") json = { entries: p ? [{name: "今天.md", directory: false}] : [{name: "旅行", directory: true}], next: "" };
      if (op === "file") {
        assert.equal(p, file);
        if (route.request().method() === "PUT" && offline) return route.fulfill({ status: 503, json: { error: "暂时离线" } });
        if (route.request().method() === "PUT") text = route.request().postDataJSON().text;
        json = { text, version: '"1"' };
      }
      if (op === "attachment") {
        attachments++;
        assert.equal(p, file);
        assert.deepEqual(route.request().postDataBuffer(), png);
        json = { relative: "assets/test.png" };
      }
      if (op === "image") {
        assert.equal(p, "旅行/assets/test.png");
        return route.fulfill({ contentType: "image/png", body: png });
      }
      return route.fulfill({json});
    });
    await page.locator('[data-nav="memos"]').click();
    const openNote = async () => {
      await page.locator('.memo-tree [data-path="旅行"]').click();
      await page.locator('.memo-tree [data-path="旅行/今天.md"]').click();
    };
    await openNote();
    await page.locator(".memo-reading").getByRole("heading", { name: "日记", exact: true }).waitFor();
    if (mobile) {
      assert.equal(await page.locator(".memo-side").isVisible(), false);
      await page.getByRole("button", {name:"返回列表",exact:true}).click();
      assert.equal(await page.locator(".memo-pane").isVisible(), false);
      await page.locator('.memo-row[data-path="旅行/今天.md"]').click();
    }
    await page.getByRole("button", { name: "编辑", exact: true }).click();
    const doc = page.locator(".memo-editor .cm-content");
    await doc.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Enter");
    await doc.evaluate((el, base64) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], "pasted.png", { type: "image/png" }));
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
    }, png.toString("base64"));
    await page.getByText("待自动保存", {exact:true}).waitFor();
    if (mobile) {
      await page.waitForFunction(() => sessionStorage.getItem("aim.memoDraft.u1")?.includes("assets/test.png"));
      page.once("dialog", dialog => dialog.accept());
      await page.reload();
      offline = false;
    }
    await page.getByText("已保存", {exact:true}).waitFor();
    assert.equal(attachments, 1);
    assert.equal(text, "# 日记\n![图片](assets/test.png)");
    await page.reload();
    if (mobile) {
      await page.getByRole("heading", {name:"文件"}).waitFor();
      const query = page.getByRole("searchbox", {name:"搜索笔记"});
      await query.fill("今天");
      const result = page.locator(".memo-found").filter({hasText:"今天.md"});
      await result.click();
      await page.getByRole("button", {name:"返回列表",exact:true}).click();
      assert.equal(await query.inputValue(), "今天");
      assert.equal(await result.evaluate(el => el === document.activeElement), true);
      await page.getByRole("button", {name:"取消搜索",exact:true}).click();
      await page.locator('.memo-row[data-path="旅行/今天.md"]').click();
    }
    await page.waitForFunction(() => document.querySelector(".memo-reading img")?.naturalWidth === 1);
    assert.ok(await page.locator(".memo-reading img").isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
}

test("备忘录从空状态连接 S3，在子目录直接新建笔记，保存遇到冲突可另存副本", async t => {
  const { page } = await fixture(t);
  const files = new Map();
  let folder = false, connected = false;
  const source = { id: "s3-test", name: "家庭笔记", kind: "s3" };
  await page.route("**/api/memos/**", async route => {
    const u = new URL(route.request().url()), p = u.searchParams.get("path");
    let json;
    switch (u.pathname.split("/").pop()) {
      case "sources":
        if (route.request().method() === "POST") {
          const body = route.request().postDataJSON();
          assert.equal(body.kind, "s3");
          assert.equal(body.bucket, "family-notes");
          assert.equal(body.secret, "test-secret");
          connected = true;
          json = source;
        } else json = connected ? [source] : [];
        break;
      case "tree":
        json = { next: "", entries: p ? [...files.keys()].map(k => ({ name: k.split("/").pop(), directory: false })) : folder ? [{ name: "清单", directory: true }] : [] };
        break;
      case "folder":
        assert.equal(p, "清单");
        folder = true;
        json = { ok: true };
        break;
      case "file": {
        if (route.request().method() === "GET") {
          return files.has(p) ? route.fulfill({json:{text:files.get(p), version:'"1"'}}) :
            route.fulfill({status:404,json:{error:"不存在"}});
        }
        const data = route.request().postDataJSON();
        if (data.version !== null || files.has(p)) return route.fulfill({ status: 409, json: { error: "文件已被其他设备修改" } });
        files.set(p, data.text);
        json = { version: '"1"' };
      }
    }
    return route.fulfill({ json });
  });
  await page.locator('[data-nav="memos"]').click();
  await page.getByRole("button", { name: "连接笔记库", exact: true }).click();
  const form = page.locator("form.memo-fields");
  await form.getByLabel("名称", {exact:true}).fill(source.name);
  await form.getByLabel("数据源").selectOption("s3");
  await form.getByLabel("存储桶").fill("family-notes");
  await form.getByLabel("Access Key ID").fill("test-id");
  await form.getByLabel("Secret Access Key").fill("test-secret");
  await form.getByRole("button", { name: "连接笔记库" }).click();
  await page.getByRole("button", { name: "文件夹", exact: true }).click();
  await page.getByRole("button", { name: "新建文件夹", exact: true }).click();
  const name = page.getByRole("textbox", { name: "名称", exact: true });
  await name.fill("清单"); await name.press("Enter");
  await page.getByRole("button", { name: "新建笔记", exact: true }).click();
  await page.getByRole("button", { name: "完成", exact: true }).click();
  assert.equal(files.size, 0, "空白笔记不写入笔记库");
  files.set("清单/采购.md", "已有清单");
  await page.getByRole("button", { name: "新建笔记", exact: true }).click();
  const doc = page.locator(".memo-editor .cm-content");
  await doc.fill("# 采购\n苹果");
  await page.getByText("已保存", {exact:true}).waitFor();
  assert.equal(files.get("清单/采购.md"), "已有清单");
  assert.equal(files.get("清单/采购 (2).md"), "# 采购\n苹果");
  await doc.fill("# 采购\n苹果和橙子");
  await page.getByText("远端已更改", {exact:true}).waitFor();
  await page.getByRole("button", { name: "另存副本", exact: true }).click();
  await name.press("Enter");
  await page.getByText("已保存", {exact:true}).waitFor();
  assert.equal(files.get("清单/采购 (2).md"), "# 采购\n苹果");
  assert.equal(files.get("清单/采购 (2)-副本.md"), "# 采购\n苹果和橙子");
});

test("备忘录新稿首次创建时继续输入，离线刷新后保留全文并按原路径保存", async t => {
  const { page } = await fixture(t, {mobile:true});
  const file = "旅途.md", first = "# 旅途\n第一段", final = first + "\n第二段";
  const writes = [], files = new Map();
  let offline = true, release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/memos/**", async route => {
    const req = route.request(), url = new URL(req.url());
    const op = url.pathname.split("/").pop(), path = url.searchParams.get("path");
    if (op === "sources") return route.fulfill({json:[{id:"vault",kind:"webdav",name:"我的笔记"}]});
    if (op === "tree") return route.fulfill({json:{entries:[...files.keys()].map(name => ({name,directory:false}))}});
    if (op !== "file" || req.method() !== "PUT") return route.fulfill({status:404,json:{error:"不存在"}});
    const body = req.postDataJSON();
    writes.push({path, ...body});
    if (writes.length === 1) await gate;
    if (offline) return route.fulfill({status:503,json:{error:"暂时离线"}});
    files.set(path, body.text);
    return route.fulfill({json:{version:"1"}});
  });
  await page.locator('[data-nav="memos"]').click();
  await page.getByRole("button", {name:"新建笔记"}).click();
  const doc = page.locator(".memo-editor .cm-content");
  const writing = page.waitForRequest(req => req.method() === "PUT" && req.url().includes("/api/memos/file?"));
  await doc.click();
  await page.keyboard.insertText(first);
  await writing;
  try {
    await page.keyboard.insertText("\n第二段");
    assert.equal(await doc.innerText(), final);
  } finally { release(); }
  await page.getByText("保存失败", {exact:true}).waitFor();
  assert.deepEqual(writes[0], {path:file,text:first,version:null});
  assert.equal(files.size, 0);
  page.once("dialog", dialog => dialog.accept());
  await page.reload();
  await doc.waitFor();
  assert.equal(await doc.innerText(), final);
  offline = false;
  await page.getByText("已保存", {exact:true}).waitFor();
  assert.deepEqual(writes.at(-1), {path:file,text:final,version:null});
  assert.deepEqual([...files], [[file, final]]);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("aim.memoDraft.u1")), null);
});

test("备忘录在自动保存期间继续输入，切换文件写回最新正文，旧版本可预览并恢复", async t => {
  const { page } = await fixture(t);
  const files = new Map([["a.md", "起稿"], ["b.md", "第二篇"]]);
  const history = [];
  let release, notify;
  const firstWrite = new Promise(resolve => { notify = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let failNext = false;
  await page.route("**/api/memos/**", async route => {
    const req = route.request(), u = new URL(req.url()), path = u.searchParams.get("path");
    const op = u.pathname.split("/").pop();
    if (op === "sources") return route.fulfill({ json: [{ id: "vault", kind: "webdav", name: "笔记" }] });
    if (op === "tree") return route.fulfill({ json: { entries: [...files.keys()].map(name => ({ name, directory: false })) } });
    if (op === "history") {
      const id = u.searchParams.get("id");
      return route.fulfill({ json: id ? { text: history[Number(id) - 1] } : history.map((_, i) => ({ id: i + 1, at: i + 1 })).reverse() });
    }
    if (req.method() === "PUT") {
      const data = req.postDataJSON();
      if (failNext) { failNext = false; return route.fulfill({status:502, json:{error:"存储暂时离线"}}); }
      if (!history.length) { notify(); await gate; }
      assert.equal(data.version, String(history.length));
      history.push(files.get(path));
      files.set(path, data.text);
    }
    return route.fulfill({ json: { version: String(history.length), text: files.get(path) } });
  });
  await page.locator('[data-nav="memos"]').click();
  const open = name => page.locator(`.memo-row[data-path="${name}"]`).click();
  await open("a.md");
  await page.getByRole("button", { name: "编辑", exact:true }).click();
  const doc = page.locator(".memo-editor .cm-content");
  await doc.fill("第一稿");
  await firstWrite;
  await doc.fill("第二稿");
  await open("b.md");
  release();
  await page.getByText("第二篇", {exact:true}).last().waitFor();
  assert.deepEqual(history, ["起稿", "第一稿"]);
  assert.equal(files.get("a.md"), "第二稿");
  await open("a.md");
  await page.locator(".memo-pane").getByRole("button", {name:"更多",exact:true}).click();
  await page.getByRole("button", {name:"版本历史"}).click();
  await page.getByLabel("选择历史版本").selectOption("1");
  await page.locator(".memo-snapshot").filter({ hasText: /^起稿$/ }).waitFor();
  await page.getByRole("button", {name:"恢复此版本"}).click();
  await page.locator(".memo-reading p").filter({ hasText: /^起稿$/ }).waitFor();
  assert.deepEqual(history, ["起稿", "第一稿", "第二稿"]);
  await page.getByRole("button", { name: "编辑", exact:true }).click();
  failNext = true;
  await doc.fill("断线恢复");
  await page.getByText("保存失败", {exact:true}).waitFor();
  await page.getByText("已保存", {exact:true}).waitFor();
  assert.equal(files.get("a.md"), "断线恢复");
});

test("助手中心入口、旧技能链接和设置字段直达在刷新后均可恢复", async t => {
  const { page } = await fixture(t);
  await page.route("**/api/experts", r => r.fulfill({ json: { builtin: [], experts: [], engines: [], skills: [], mcp: [] } }));
  await page.route("**/api/config", r => r.fulfill({ json: { web: { host: "127.0.0.1", port: 8800 } } }));
  await page.locator('.sidebar-nav [data-nav="settings"]').click();
  await page.locator('.settings-nav [data-page="experts"]').click();
  await page.locator(".experts-page").waitFor();
  assert.equal(new URL(page.url()).hash, "#settings/experts");
  await page.reload();
  await page.locator(".experts-page").waitFor();
  await page.getByRole("button", { name: "返回原页面" }).click();
  assert.equal(new URL(page.url()).hash, "#web%3A1");
  for (const [hash, expected] of [["skills", "#settings/skills"], ["settings/network/port", "#settings/network/port"]]) {
    await page.goto("about:blank");
    await page.goto("https://sidebar.example.test/#" + hash);
    await page.waitForFunction(expected => location.hash === expected && !!document.querySelector(".settings-page"), expected);
  }
  await page.waitForFunction(() => document.activeElement?.dataset.section === "port");
});

test("侧栏底部以圆环图标展示快捷额度，AGY 按 Gemini 优先分环，支持切换剩余/已用，全不选仍可悬停查看所有窗口", async t => {
  const windows = [
    { id: "3p-5h", short: "3P 5h", label: "第三方模型 · 5 小时", percent: 20 },
    { id: "3p-weekly", short: "3P 7d", label: "第三方模型 · 每周", percent: 30 },
    { id: "gemini-5h", short: "G 5h", label: "Gemini · 5 小时", percent: 1 },
    { id: "gemini-weekly", short: "G 7d", label: "Gemini · 每周", percent: 4 },
  ];
  const { page } = await fixture(t, { quotas: [{ agent: "agy", label: "Antigravity", windows }],
    bootstrap: { quotaEnabled: true, agents: [{ id: "agy", enabled: true, allowed: true }] } });
  const button = page.locator(".quota-btn");
  await button.waitFor();
  // 默认选中前 2 个窗口（3p-5h + 3p-weekly）合为一个双弧圆环
  assert.equal(await button.locator(".usage-ring-chip").count(), 1);
  assert.equal(await button.locator(".usage-ring-chip").first().getAttribute("data-group"), "3p");
  const settings = async () => {
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: "quota" })));
    await page.locator("#quota-compact-settings input").first().waitFor();
  };
  const close = () => page.evaluate(() => window.ui.settings.close());
  // 同时勾选 Gemini 和三方：Gemini 圆环排在三方圆环前面
  await settings();
  const boxes = page.locator("#quota-compact-settings input");
  await boxes.nth(2).check();
  await boxes.nth(3).check();
  await close();
  const rings = button.locator(".usage-ring-chip");
  assert.equal(await rings.count(), 2);
  assert.equal(await rings.nth(0).getAttribute("data-group"), "gemini");
  assert.equal(await rings.nth(1).getAttribute("data-group"), "3p");
  assert.equal(await rings.nth(0).locator("svg.usage-ring-svg").count(), 1);
  assert.equal(await rings.nth(1).locator("svg.usage-ring-svg").count(), 1);
  // 悬停打开详情弹窗：不再内嵌「剩余 / 已用」切换，改在设置页切换
  await rings.first().hover();
  await page.locator("#quota-detail.is-open").waitFor({ state: "visible" });
  assert.equal(await page.locator("#quota-detail .qt-mode-btn").count(), 0);
  assert.deepEqual(await page.locator("#quota-detail .qt-name").allTextContents(), windows.map(w => w.label));
  assert.deepEqual(await page.locator("#quota-detail .qt-pct").allTextContents(), ["80%", "70%", "99%", "96%"]);
  await settings();
  await page.locator("#quota-mode-settings .qt-mode-btn", { hasText: "已用" }).click();
  await close();
  await rings.first().hover();
  await page.locator("#quota-detail.is-open").waitFor({ state: "visible" });
  assert.deepEqual(await page.locator("#quota-detail .qt-pct").allTextContents(), ["20%", "30%", "1%", "4%"]);
  // 只留三方周额度：单圆环且刷新后保持
  await settings();
  await boxes.nth(0).uncheck();
  await boxes.nth(2).uncheck();
  await boxes.nth(3).uncheck();
  await close();
  assert.equal(await rings.count(), 1);
  assert.equal(await rings.first().getAttribute("data-group"), "3p");
  await page.reload();
  await button.waitFor();
  assert.equal(await button.locator(".usage-ring-chip").count(), 1);
  // 全不选时显示「额度」兜底，悬停仍看全部明细
  await settings();
  await boxes.nth(1).uncheck();
  await close();
  assert.equal((await button.innerText()).trim(), "额度");
  await button.locator(".usage-ring-chip").first().hover();
  await page.locator("#quota-detail.is-open").waitFor({ state: "visible" });
  assert.deepEqual(await page.locator("#quota-detail .qt-name").allTextContents(), windows.map(w => w.label));
});

test("移动端点击侧栏左下角额度与设备资源图标可展开和切换详情浮窗，点外部收起", async t => {
  const metrics = {
    hostname: "mac-mini",
    platform: "darwin",
    cpu: { percent: 34, cores: 10, loadAvg: [1.2, 1.5, 1.8] },
    memory: { percent: 52, usedBytes: 16 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, source: "vm_stat" },
    disk: { percent: 41, usedBytes: 200 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 },
    process: { rssBytes: 180 * 1024 ** 2 },
  };
  const quotas = [{
    agent: "claude",
    label: "Claude",
    plan: "Max",
    windows: [{ id: "5h", short: "5h", label: "5 小时窗口", percent: 25 }],
  }];
  let refreshCalls = 0;
  const { page } = await fixture(t, {
    mobile: true,
    quotas,
    metrics,
    bootstrap: { quotaEnabled: true, agents: [{ id: "claude", enabled: true, allowed: true }] },
  });
  await page.route("**/api/quota?refresh=1", async route => {
    refreshCalls++;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ quotas }) });
  });
  // fixture(mobile: true) 已打开移动端侧栏，直接等待侧栏就绪
  await page.locator(".layout.side-open .sidebar").waitFor({ state: "visible" });

  const quotaChip = page.locator(".usage-ring-chip.is-quota").first();
  const metricChip = page.locator(".usage-ring-chip.is-metric").first();
  await quotaChip.waitFor({ state: "visible" });
  await metricChip.waitFor({ state: "visible" });

  // 1. 点击额度圆环 -> 展示额度详情浮窗
  await quotaChip.tap();
  await page.locator("#quota-detail.is-open").waitFor({ state: "visible" });
  assert.equal(await page.locator("#quota-detail .qt-name").textContent(), "5 小时窗口");

  // 点击浮窗内的「刷新」触发强制刷新且保持浮窗展开
  await page.locator("#quota-detail .qt-foot-btn").tap();
  await page.waitForFunction(() => true);
  assert.equal(refreshCalls, 1);
  await page.locator("#quota-detail.is-open").waitFor({ state: "visible" });

  // 2. 点击设备资源圆环 -> 直接切换到设备资源详情浮窗
  await metricChip.tap();
  await page.locator("#sys-metrics-detail.is-open").waitFor({ state: "visible" });
  assert.equal(await page.locator("#quota-detail.is-open").count(), 0);
  assert.match(await page.locator("#sys-metrics-detail").textContent(), /mac-mini/);

  // 3. 点击外部区域（侧栏列表）-> 收起浮窗
  await page.locator(".conv-list").tap();
  await page.waitForFunction(() => !document.querySelector(".quota-tip.is-open"));

  // 4. 模拟 iOS Safari / WebKit 触控后 click 误报 pointerType: "mouse"，仍应展开额度详情浮窗
  await quotaChip.evaluate(el => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    el.dispatchEvent(new PointerEvent("click", { bubbles: true, cancelable: true, pointerType: "mouse" }));
  });
  await page.locator("#quota-detail.is-open").waitFor({ state: "visible" });

  // 5. 再次点击设备资源圆环并再点一次 -> 切换并收起
  await metricChip.tap();
  await page.locator("#sys-metrics-detail.is-open").waitFor({ state: "visible" });
  await metricChip.tap();
  await page.waitForFunction(() => !document.querySelector("#sys-metrics-detail.is-open"));
});

test("AGY 问答卡点选时提交问题和选项序号", async t => {
  const { page } = await fixture(t);
  await page.evaluate(async () => {
    const { upsertInteraction } = await import("/views/interaction.js");
    const { WS } = await import("/lib/ws.js");
    WS.request = async body => { window.submittedQuestion = body; };
    upsertInteraction({ id: "req_agy", convKey: window.S.current, selections: [[]], freeText: {}, createdAt: Date.now(),
      spec: { kind: "question", title: "Antigravity", questions: [
        { id: "0", header: "问题 1", question: "选哪种水果？", options: [{ label: "苹果" }, { label: "梨" }], multiSelect: false, allowOther: true },
      ] } });
  });
  await page.getByRole("button", { name: "梨", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.submittedQuestion), { t: "ix", id: "req_agy", op: "select", q: 0, o: 1, v: true });
});

for (const mobile of [false, true]) {
  test(`Bot 与群组设置 · ${mobile ? "手机底部浮层" : "桌面侧面板"}`, async (t) => {
    const { page } = await fixture(t, { mobile });
    page.setDefaultTimeout(6000);
    if (mobile) await page.evaluate(async () => (await import("/views/sidebar.js")).closeSide());
    const bot = { id: "b1", name: "瓦力", description: "生活助手", avatar: "🤖", agent: "codex", expertId: "codex", cwd: "/workspace/bot",
      isOwner: true, members: [], mainConvKey: "web:1", defaultConvKey: "web:1" };
    const channel = { id: "c1", name: "开发协作", title: "项目讨论与任务", icon: "#", isOwner: true,
      folders: [], bots: [], botCount: 0, userCount: 1, isolated: true, autoRoute: true };
    let patch;
    let rejectPatch = false;
    await page.route("**/api/bots", (route) => route.fulfill({ json: { bots: [bot] } }));
    await page.route("**/api/bots/b1", (route) => {
      if (route.request().method() === "PATCH") {
        patch = route.request().postDataJSON();
        Object.assign(bot, patch);
      }
      return route.fulfill({ json: { bot, requests: [], members: [], tasks: [], routines: [], memories: [] } });
    });
    await page.route("**/api/channels", (route) => route.fulfill({ json: { channels: [channel] } }));
    await page.route(/\/api\/channels\/c1(?:\?.*)?$/, (route) => {
      if (route.request().method() === "PATCH") {
        if (rejectPatch) return route.fulfill({ status: 409, json: { error: "保存失败，请重试" } });
        patch = route.request().postDataJSON();
        Object.assign(channel, patch);
      }
      return route.fulfill({ json: { channel, messages: [], pending: [], members: [], feishuBots: [] } });
    });
    await page.evaluate(async (bot) => {
      S.personalBots = [bot];
      S.convs.get("web:1").botId = bot.id;
      (await import("/views/topbar.js")).renderTopbar();
    }, bot);
    await page.locator(".top-more").click();
    await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
    const panel = page.locator(".settings-sheet:visible");
    const save = panel.getByRole("button", { name: "保存更改" });
    const name = panel.getByLabel("名称", { exact: true });
    assert.equal(await name.inputValue(), bot.name);
    assert.equal(await panel.getByRole("button", { name: "刷新" }).count(), 0);
    const box = await panel.boundingBox();
    assert.ok(mobile ? box.y > 50 : box.x > 600);
    assert.equal(await page.locator(".sheet-backdrop:visible").count(), mobile ? 1 : 0);
    if (mobile) {
      const viewport = page.viewportSize();
      assert.equal(box.x, 0);
      assert.equal(box.width, viewport.width);
      assert.equal(box.y + box.height, viewport.height);
      // Read the simulated inset in the same frame, before visualViewport sync restores the real one.
      const keyboardBottom = await panel.evaluate((el) => {
        el.style.setProperty("--kb-inset", "300px");
        const bottom = el.getBoundingClientRect().bottom;
        el.style.removeProperty("--kb-inset");
        return bottom;
      });
      assert.equal(keyboardBottom, viewport.height - 300);
    }
    await name.fill("瓦力助手");
    await save.click();
    await save.waitFor({ state: "hidden" });
    assert.deepEqual(patch, { name: "瓦力助手", description: "生活助手" });
    await page.route("**/api/agents/defaults", route => route.fulfill({ json: {
      skills: [{ id: "organize", name: "整理技能" }], mcp: [{ id: "notes", name: "笔记服务" }],
    } }));
    await panel.getByRole("button", { name: /引擎与工具/ }).click();
    await panel.getByLabel("工具加载方式").selectOption("custom");
    const skills = panel.getByRole("group", { name: "技能", exact: true });
    const mcp = panel.getByRole("group", { name: "MCP 服务" });
    await skills.getByText("整理技能").click();
    await mcp.getByText("笔记服务").click();
    assert.equal(await mcp.getByRole("checkbox").isChecked(), true);
    await skills.getByRole("checkbox").press("Space");
    assert.equal(await skills.getByRole("checkbox").isChecked(), false);
    await skills.getByText("已选 0").waitFor();
    await mcp.getByText("已选 1").waitFor();
    const directory = panel.getByRole("button", { name: "/workspace/bot", exact: true });
    const clearDirectory = panel.getByRole("button", { name: "清除工作目录" });
    if (!mobile) {
      await page.mouse.move(0, 0);
      assert.equal(await clearDirectory.isVisible(), false);
      await directory.hover();
    }
    await clearDirectory.waitFor();
    const fieldBox = await directory.boundingBox();
    const clearBox = await clearDirectory.boundingBox();
    assert.ok(clearBox.x > fieldBox.x + fieldBox.width / 2 && clearBox.x + clearBox.width <= fieldBox.x + fieldBox.width);
    if (mobile) await clearDirectory.tap();
    else {
      await page.mouse.move(0, 0);
      await directory.focus();
      await page.keyboard.press("Tab");
      assert.ok(await clearDirectory.evaluate(el => el === document.activeElement));
      await page.keyboard.press("Enter");
    }
    await clearDirectory.waitFor({ state: "hidden" });
    await panel.getByRole("button", { name: /点击选择工作目录/ }).waitFor();
    await save.click();
    await save.waitFor({ state: "hidden" });
    assert.equal(patch.engine, "codex");
    assert.equal(patch.cwd, null);
    assert.deepEqual(patch.tools, { skills: [], mcp: ["notes"] });
    await panel.getByRole("button", { name: "返回设置" }).click();
    await panel.getByRole("button", { name: /后台巡检/ }).click();
    await panel.getByLabel(/启用周期自主巡检/).check();
    await panel.getByLabel(/巡检间隔/).fill("90");
    await panel.getByRole("button", { name: "返回设置" }).click();
    await page.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await panel.getByLabel(/巡检间隔/).inputValue(), "90");
    await save.click();
    await save.waitFor({ state: "hidden" });
    assert.equal(patch.heartbeat.intervalMin, 90);
    await panel.getByRole("button", { name: "返回设置" }).click();
    await name.fill("草稿");
    await panel.getByRole("button", { name: "关闭", exact: true }).click();
    await page.getByRole("button", { name: "不保存", exact: true }).click();
    await panel.waitFor({ state: "hidden" });

    await page.evaluate(async () => (await import("/views/channels.js")).openChannel("c1"));
    await page.locator(".top-more").click();
    await page.getByRole("button", { name: "群组设置", exact: true }).click();
    await panel.getByLabel("群组简介").fill("日常开发");
    rejectPatch = true;
    await save.click();
    await page.getByText("保存失败，请重试", { exact: true }).waitFor();
    assert.equal(await panel.getByLabel("群组简介").inputValue(), "日常开发");
    rejectPatch = false;
    await save.click();
    await save.waitFor({ state: "hidden" });
    assert.deepEqual(patch, { name: channel.name, title: "日常开发" });
    await panel.locator('input[type="file"]').setInputFiles({
      name: "avatar.png", mimeType: "image/png", buffer: await fs.readFile(new URL("web/apple-touch-icon.png", root)),
    });
    await save.click();
    await save.waitFor({ state: "hidden" });
    assert.match(patch.avatar, /^data:image\//);
    await panel.getByRole("button", { name: /协作规则/ }).click();
    await panel.getByLabel(/多 Bot 自动路由/).uncheck();
    await save.click();
    await save.waitFor({ state: "hidden" });
    assert.deepEqual(patch, { instructions: "", isolated: true, autoRoute: false });
    await panel.getByRole("button", { name: "返回设置" }).click();
    await panel.getByRole("button", { name: "删除群组", exact: true }).click();
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await panel.getByRole("button", { name: "关闭", exact: true }).click();
    channel.isOwner = false;
    await page.evaluate(async () => (await import("/views/channels.js")).openChannel("c1"));
    await page.locator(".top-more").click();
    await page.getByRole("button", { name: "群组设置", exact: true }).click();
    assert.equal(await panel.getByLabel("群组名称").isDisabled(), true);
    assert.equal(await panel.getByRole("button", { name: "删除群组" }).count(), 0);
  });
}

for (const mobile of [false, true]) {
  test(`新建 Bot 和群组共用分组抽屉 · ${mobile ? "手机" : "桌面"}`, async (t) => {
    const bots = [{ id: "one", name: "瓦力" }, { id: "two", name: "伊娃" }];
    const { page } = await fixture(t, { mobile, bootstrap: {
      agents: [{ id: "codex", label: "Codex", enabled: true, available: true }], personalBots: bots,
    } });
    page.setDefaultTimeout(6000);
    const posts = [];
    let failChannel = true;
    const channel = { id: "created", name: "开发协作", icon: "#", isOwner: true, bots: [], botCount: 0, userCount: 1 };
    await page.route("**/api/bots", (route) => {
      if (route.request().method() !== "POST") return route.fulfill({ json: { bots } });
      posts.push(route.request().postDataJSON());
      return route.fulfill({ json: { bot: { name: "代码巡检员", defaultConvKey: "web:1" } } });
    });
    await page.route("**/api/channels", (route) => {
      if (route.request().method() !== "POST") return route.fulfill({ json: { channels: [channel] } });
      if (failChannel) return route.fulfill({ status: 500, json: { error: "创建群组失败" } });
      posts.push(route.request().postDataJSON());
      return route.fulfill({ json: { channel } });
    });
    await page.route(/\/api\/channels\/created(?:\?.*)?$/, (route) => route.fulfill({ json: { channel, messages: [], pending: [] } }));
    await page.route("**/api/agents/defaults", route => route.fulfill({ json: {
      skills: [{ id: "s_bot", name: "笔记整理" }], mcp: [{ id: "m_bot", name: "查询资料" }],
    } }));
    const open = async (label) => {
      if (!mobile) await page.locator(".bot-group-row").hover();
      await page.getByRole("button", { name: "新建 Bot 或群组" }).click();
      await page.getByRole("button", { name: label, exact: true }).click();
    };
    await open("新建 Bot");
    const panel = page.getByRole("dialog");
    const box = await panel.boundingBox();
    assert.equal(box.x + box.width, page.viewportSize().width);
    assert.equal(box.y + box.height, page.viewportSize().height);
    assert.ok(mobile ? box.x === 0 && box.y > 0 : box.x > 0 && box.y === 0);
    await panel.getByRole("button", { name: /引擎与人设/ }).click();
    if (!mobile) {
      const regions = await page.evaluate(() => {
        document.documentElement.classList.add("in-desktop");
        const style = (sel) => getComputedStyle(document.querySelector(sel)).appRegion;
        const result = {
          topbar: style(".topbar"),
          layer: style(".sheet-create-layer"),
          back: style('.sheet-create-layer .sheet-head button[aria-label="返回新建"]'),
        };
        document.documentElement.classList.remove("in-desktop");
        return result;
      });
      assert.deepEqual(regions, { topbar: "no-drag", layer: "no-drag", back: "no-drag" });
    }
    await panel.getByRole("button", { name: /代码巡检员/ }).click();
    await panel.getByLabel(/设为主 Bot/).check();
    await panel.getByRole("button", { name: "返回新建" }).click();
    assert.equal(await panel.getByLabel("Bot 名称").inputValue(), "代码巡检员");
    await panel.getByRole("button", { name: /加载工具/ }).click();
    await panel.getByLabel("工具加载方式").selectOption("custom");
    await panel.getByLabel("笔记整理").check();
    await panel.getByLabel("查询资料").check();
    await panel.getByRole("button", { name: "返回新建" }).click();
    await panel.getByRole("button", { name: /工作目录/ }).click();
    await panel.getByRole("button", { name: /点击选择/ }).click();
    await page.getByRole("button", { name: "使用此目录" }).click();
    await panel.getByRole("button", { name: "返回新建" }).click();
    await panel.getByRole("button", { name: "关闭" }).click();
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await panel.getByRole("button", { name: "创建 Bot", exact: true }).click();
    await panel.waitFor({ state: "hidden" });
    assert.equal(posts[0].isPrimary, true);
    assert.equal(posts[0].engine, "codex");
    assert.deepEqual(posts[0].tools, { skills: ["s_bot"], mcp: ["m_bot"] });
    assert.equal(posts[0].cwd, "/workspace");
    assert.match(posts[0].soul, /代码巡检员/);
    if (mobile) await page.locator(".topbar .menu-btn").click();

    await open("新建群组");
    await panel.getByRole("button", { name: "创建群组" }).click();
    assert.equal(await panel.getByLabel("群组名称", { exact: true }).evaluate((el) => el.validity.valueMissing), true);
    await panel.getByLabel("群组名称", { exact: true }).fill(channel.name);
    await panel.getByRole("button", { name: /成员 Bot/ }).click();
    await panel.getByLabel("伊娃").check();
    await panel.getByLabel(/群组负责人/).selectOption("two");
    await panel.getByRole("button", { name: "返回新建" }).click();
    await panel.getByRole("button", { name: /协作规则/ }).click();
    await panel.getByLabel(/启用多 Bot 智能路由/).uncheck();
    await panel.getByLabel("群组专属指令").fill("先检查测试");
    await panel.getByRole("button", { name: "返回新建" }).click();
    await panel.getByRole("button", { name: "创建群组" }).click();
    await page.getByText("创建群组失败", { exact: true }).waitFor();
    failChannel = false;
    await panel.getByRole("button", { name: "创建群组" }).click();
    await page.waitForURL("**/#channel/created");
    assert.deepEqual(posts[1], { name: channel.name, title: "", instructions: "先检查测试", icon: "#",
      botIds: ["one", "two"], leadBotId: "two", isolated: true, autoRoute: false });
  });
}

test("Bot 与群组设置多行表单：超长内容打开即按文字高度展开，输入时自动变高并保留最小高度", async (t) => {
  const longText = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 行规范说明：保持清晰、完整并按步骤执行。`).join("\n");
  const bot = {
    id: "b_grow", name: "小D", description: "简介", soul: longText, isOwner: true,
    agent: "codex", engine: "codex", members: [], defaultConvKey: "web:1", mainConvKey: "web:1",
    notebook: { content: longText, rev: 1, updatedAt: Date.now() },
  };
  const conv = { key: "web:1", botId: bot.id, channel: "web", agent: "codex", cwd: "/workspace", activeAt: 1 };
  const channel = {
    id: "c_grow", name: "开发群组", title: "短介绍", instructions: longText, isOwner: true,
    bots: [], botCount: 0, userCount: 1, folders: [], isolated: true, autoRoute: true,
  };
  const { page } = await fixture(t, { bootstrap: { personalBots: [bot], conversations: [conv], botChannels: [channel] } });
  page.setDefaultTimeout(6000);

  await page.route(/\/api\/channels\/c_grow(?:\?.*)?$/, (route) => route.fulfill({
    json: { channel, messages: [], pending: [], members: [], feishuBots: [], shareableUsers: [] },
  }));
  await page.route("**/api/bots/b_grow", (route) => route.fulfill({
    json: { bot, requests: [], boundFeishuBots: [], weixinBinding: null },
  }));

  // 1) 群组设置：群组简介输入自动变高与删空缩回最小高度；群组专属指令打开即按长内容展开
  await page.evaluate(async () => {
    const ch = await import("/views/channels.js");
    await ch.openChannel("c_grow");
    await ch.toggleChannelDrawer(true, "settings");
  });
  const titleTa = page.locator(".ch-drawer").getByLabel("群组简介");
  await titleTa.waitFor();
  const minTitleH = await titleTa.evaluate((el) => el.offsetHeight);
  await titleTa.fill("第1行\n第2行\n第3行\n第4行\n第5行\n第6行");
  const grownTitle = await titleTa.evaluate((el) => ({ h: el.offsetHeight, overflow: el.scrollHeight - el.clientHeight }));
  assert.ok(grownTitle.h > minTitleH + 40, `期望简介框增高：${grownTitle.h} > ${minTitleH + 40}`);
  assert.ok(grownTitle.overflow <= 2, `期望无多余内部滚动：overflow=${grownTitle.overflow}`);
  await titleTa.fill("");
  const shrunkTitleH = await titleTa.evaluate((el) => el.offsetHeight);
  assert.ok(Math.abs(shrunkTitleH - minTitleH) <= 2, `删空后保持最小高度：${shrunkTitleH} vs ${minTitleH}`);
  await titleTa.fill("短介绍");
  // 取消脏标记后切到专属指令页
  await page.evaluate(() => { delete document.querySelector(".ch-drawer .sheet-form")?.dataset.dirty; });
  await page.evaluate(async () => (await import("/views/channels.js")).toggleChannelDrawer(true, "rules"));
  const instTa = page.locator(".ch-drawer").getByLabel("群组专属指令");
  await instTa.waitFor();
  const instInitial = await instTa.evaluate((el) => ({ h: el.offsetHeight, overflow: el.scrollHeight - el.clientHeight }));
  assert.ok(instInitial.h > 260, `长专属指令打开即展开：${instInitial.h}`);
  assert.ok(instInitial.overflow <= 2, `长专属指令无多余滚动：overflow=${instInitial.overflow}`);
  await instTa.fill(`${longText}\n新增一行\n再加一行\n再加一行\n再加一行`);
  const instGrownH = await instTa.evaluate((el) => el.offsetHeight);
  assert.ok(instGrownH > instInitial.h + 40, `输入后继续增高：${instGrownH} > ${instInitial.h + 40}`);

  // 2) Bot 设置：身份与规则页长人设打开即展开，输入时继续增高
  await page.evaluate(async () => {
    const bots = await import("/views/bots.js");
    await bots.openBotDrawer("b_grow", "identity");
  });
  const soulTa = page.locator(".bot-drawer textarea").first();
  await soulTa.waitFor();
  const soulInitial = await soulTa.evaluate((el) => ({ h: el.offsetHeight, overflow: el.scrollHeight - el.clientHeight }));
  assert.ok(soulInitial.h > 260, `长人设打开即展开：${soulInitial.h}`);
  assert.ok(soulInitial.overflow <= 2, `长人设无多余滚动：overflow=${soulInitial.overflow}`);
  await soulTa.fill(`${longText}\n补充1\n补充2\n补充3\n补充4`);
  const soulGrownH = await soulTa.evaluate((el) => el.offsetHeight);
  assert.ok(soulGrownH > soulInitial.h + 40, `Bot 人设输入后继续增高：${soulGrownH} > ${soulInitial.h + 40}`);
});

test("Bot 上下文滚存提示挂载在输入框外上方，临时放行条不再常驻显示", async (t) => {
  const bot = { id: "b_roll", name: "小D", agent: "codex", members: [], defaultConvKey: "web:roll", mainConvKey: "web:roll" };
  const conv = {
    key: "web:roll",
    botId: bot.id,
    channel: "web",
    agent: "codex",
    cwd: "/workspace",
    activeAt: 1,
    sessionId: "s1",
    context: { used: 89000, window: 100000, percent: 89 },
    sessionAllows: [{ toolKey: "bash", label: "终端命令", by: "qijie" }],
  };
  const { page } = await fixture(t, { bootstrap: { personalBots: [bot], conversations: [conv] } });
  page.setDefaultTimeout(6000);

  const banner = page.locator(".composer-box > .bot-rollover-banner");
  await banner.waitFor();
  assert.equal(await page.locator(".composer .bot-rollover-banner").count(), 0);
  assert.equal(await page.locator(".session-allows-bar").count(), 0);
  assert.equal(await banner.locator(".bot-rollover-pct").textContent(), "上下文已用 89%");
  assert.equal(await banner.evaluate((el) => el.classList.contains("is-danger")), false);

  // 同一会话内上下文升至 94% 时原地更新文案并切换危险态
  await page.evaluate(async () => {
    const c = S.convs.get("web:roll");
    c.context = { used: 94000, window: 100000, percent: 94 };
    (await import("/views/topbar.js")).renderContext();
  });
  assert.equal(await banner.locator(".bot-rollover-pct").textContent(), "上下文已用 94%");
  assert.equal(await banner.evaluate((el) => el.classList.contains("is-danger")), true);

  const rollovers = [];
  await page.route("**/api/bots/b_roll/rollover", (route) => {
    rollovers.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await banner.getByRole("button", { name: "开启新话题", exact: true }).click();
  await page.getByText(/已开启新话题，下一条消息/).waitFor();
  assert.deepEqual(rollovers, [{ convKey: "web:roll" }]);
  assert.equal(await page.locator(".bot-rollover-banner").count(), 0);
});

test("侧栏 Bot 列表双击不打开重命名会话弹窗，普通会话仍可双击重命名", async (t) => {
  const bot = { id: "b_dbl", name: "莫斯", agent: "codex", isShared: true, isOwner: true, members: [{ userId: "u1" }], defaultConvKey: "web:bot_dm", mainConvKey: "web:bot_dm" };
  const convs = [
    { key: "web:bot_dm", botId: bot.id, botRole: "main", channel: "web", agent: "codex", cwd: "/workspace", activeAt: 200 },
    { key: "web:normal", title: "普通会话", channel: "web", agent: "codex", cwd: "/workspace", activeAt: 100 },
  ];
  const { page } = await fixture(t, { bootstrap: { personalBots: [bot], conversations: convs } });
  page.setDefaultTimeout(6000);

  const botRow = page.locator('.conv-list .bot-conv-item[data-personal-bot="b_dbl"]');
  await botRow.waitFor();
  await botRow.dblclick();
  assert.equal(await page.locator(".modal h3", { hasText: "重命名会话" }).count(), 0, "双击 Bot 主行不应弹出重命名会话");

  const normalRow = page.locator('.conv-list .conv-item[data-key="web:normal"]').first();
  await normalRow.dblclick();
  await page.locator(".modal h3", { hasText: "重命名会话" }).waitFor();
});

async function checkSingleSessionHidden(page) {
  assert.equal(await page.locator(".session-mobile-add").count(), 0);
  assert.equal(await page.locator(".session-mobile-trigger").isVisible(), false, "单会话时移动端不应显示会话副标");
  assert.equal(await page.locator(".topbar .session-tabs").isVisible(), false, "单会话时桌面端不应显示多会话标签栏");
  const widths = await page.locator(".top-actions :is(.conv-expert-icon, .top-more)").evaluateAll(
    buttons => buttons.map(button => button.offsetWidth));
  assert.deepEqual(widths, [44, 44]);
}

async function openMultiSessionSheet(page) {
  // 点在主名称上方、44px 热区内，验证整行标题都能唤出面板。
  const name = await page.locator(".top-title .conv-name").boundingBox();
  await page.touchscreen.tap(name.x + name.width / 2, name.y + name.height / 2 - 20);
  const sheet = page.locator(".session-sheet");
  await sheet.waitFor();
  return sheet;
}

async function checkLongSessionTitle(page) {
  const title = page.locator(".top-title");
  const name = await title.locator(".conv-name").boundingBox();
  const trigger = await title.locator(".session-mobile-trigger").boundingBox();
  const caret = await title.locator(".session-mobile-caret").boundingBox();
  const actions = await page.locator(".top-actions").boundingBox();
  assert.ok(trigger.x >= name.x + name.width);
  assert.ok(Math.abs(name.y + name.height / 2 - trigger.y - trigger.height / 2) < 1);
  assert.ok(name.width <= (await title.boundingBox()).width * 0.55 + 1);
  assert.ok(caret.width > 0 && caret.x + caret.width <= trigger.x + trigger.width + 1);
  assert.ok(trigger.x + trigger.width <= actions.x && actions.x + actions.width <= page.viewportSize().width);
  for (const selector of [".conv-name", ".session-mobile-name"]) {
    assert.ok(await title.locator(selector).evaluate(el => {
      const style = getComputedStyle(el);
      return el.clientWidth > 0 && el.scrollWidth > el.clientWidth && style.textOverflow === "ellipsis"
        && style.overflow === "hidden" && style.whiteSpace === "nowrap";
    }), selector + " 应在单行内截断并显示省略号");
  }
}

for (const mobile of [false, true]) {
  test(`Bot 并行窗口切换、重命名、归档恢复和删除 · ${mobile ? "窄屏" : "桌面"}`, async (t) => {
    const main = { key: "web:1", botId: "b1", botRole: "main", channel: "web", agent: "codex", cwd: "/workspace", activeAt: 1, title: "瓦力" };
    if (mobile) main.title = "瓦力的移动端发布验证助手";
    const threads = Array.from({ length: mobile ? 0 : 5 }, (_, i) => ({
      ...main, key: "web:bot-th-" + i, botRole: "thread", title: "后台窗口 " + i, busy: i === 0, resultAt: i === 1 ? 100 : 0,
    }));
    const conversations = [main, ...threads];
    const summary = () => ({
      id: main.botId, name: main.title, agent: main.agent, members: [], defaultConvKey: main.key, mainConvKey: main.key, cwd: main.cwd,
      threads: conversations.filter((c) => c.botRole === "thread" && !c.botThreadArchivedAt),
      archivedThreadCount: conversations.filter((c) => c.botThreadArchivedAt).length,
    });
    const { page } = await fixture(t, { mobile, colorScheme: mobile ? "dark" : "light", bootstrap: { personalBots: [summary()], conversations } });
    page.setDefaultTimeout(5000);
    if (mobile) await page.evaluate(async () => (await import("/views/sidebar.js")).closeSide());
    await page.route("**/api/bots/b1/threads**", async (route) => {
      const req = route.request();
      const key = decodeURIComponent(new URL(req.url()).pathname.split("/").pop());
      let info = conversations.find((c) => c.key === key);
      if (req.method() === "GET") return route.fulfill({ json: { threads: conversations.filter((c) => c.botThreadArchivedAt) } });
      if (req.method() === "POST") {
        info = { ...main, key: "web:bot-th-new-" + conversations.length, botRole: "thread", title: "新窗口" };
        conversations.push(info);
      } else if (req.method() === "DELETE") {
        conversations.splice(conversations.indexOf(info), 1);
        return route.fulfill({ json: { ok: true, bot: summary() } });
      } else {
        const { title, archived } = req.postDataJSON();
        if (title) info.title = title;
        if (archived !== undefined) info.botThreadArchivedAt = archived ? Date.now() : undefined;
      }
      return route.fulfill({ json: { key: info.key, info, bot: summary() } });
    });
    const bar = page.locator(".session-tabs");
    if (mobile) {
      await checkSingleSessionHidden(page);
      await page.locator(".top-more").click();
      await page.locator(".top-menu").getByRole("button", { name: "新建并行窗口", exact: true }).click();
      const trigger = page.locator(".session-mobile-trigger");
      await trigger.getByText("新窗口").waitFor();
      assert.ok(await page.evaluate(() => document.activeElement === ui.input));
      assert.equal(await page.locator(".bot-conv-item.active").count(), 1);
      const sheet = await openMultiSessionSheet(page);
      const create = sheet.locator(".session-sheet-chip", { hasText: "新建窗口" });
      await create.tap();
      await page.waitForFunction(() => S.current === "web:bot-th-new-2");
      await trigger.tap();
      await sheet.locator(".session-sheet-row.selected .session-sheet-more").tap();
      await page.getByRole("button", { name: "重命名", exact: true }).click();
      const input = page.locator(".session-rename-modal input");
      const renamed = "日志分析与生产环境异常排查";
      await input.fill(renamed);
      await input.press("Enter");
      await trigger.getByText(renamed).waitFor();
      await checkLongSessionTitle(page);
      await trigger.tap();
      await sheet.locator(".session-sheet-row.selected .session-sheet-more").tap();
      await page.getByRole("button", { name: "归档关闭", exact: true }).click();
      await trigger.getByText("新窗口").waitFor();
      await trigger.tap();
      await sheet.locator(".session-sheet-history-toggle").tap();
      await sheet.locator(".session-sheet-history-list").getByText(renamed).click();
      await trigger.getByText(renamed).waitFor();
      await trigger.tap();
      await sheet.locator(".session-sheet-row.selected .session-sheet-more").tap();
      await page.getByRole("button", { name: "删除窗口", exact: true }).click();
      await page.locator(".confirm-dialog .danger-fill").click();
      await trigger.getByText("新窗口").waitFor();
      await trigger.tap();
      await sheet.locator(".session-sheet-row.selected .session-sheet-more").tap();
      await page.getByRole("button", { name: "归档关闭", exact: true }).click();
      // 最后一个并行窗口归档后，回到仅主会话，副标自动隐藏；从「更多」可恢复
      await trigger.waitFor({ state: "hidden" });
      await page.locator(".top-more").click();
      await page.locator(".top-menu").getByRole("button", { name: "已归档窗口" }).click();
      await page.locator(".session-history-sheet").getByText("新窗口").click();
      await trigger.getByText("新窗口").waitFor();
      await trigger.tap();
      await sheet.locator(".session-sheet-pick").getByText("主会话").click();
      await trigger.getByText("主会话").waitFor();
    } else {
      await bar.waitFor();
      assert.equal(await bar.locator(".session-pinned .session-close").count(), 0);
      assert.equal(await bar.locator(".conv-spin").count(), 1);
      assert.equal(await bar.locator(".unread").count(), 1);
      assert.equal(await page.locator(".conv-list [data-key^='web:bot-th-']").count(), 0);
      await bar.locator(".session-add").click();
      const selected = bar.locator(".selected .session-select");
      await selected.getByText("新窗口").waitFor();
      assert.ok(await page.evaluate(() => document.activeElement === ui.input));
      assert.equal(await page.locator(".bot-conv-item.active").count(), 1);
      assert.ok(await bar.evaluate(el => el.scrollWidth <= el.clientWidth));
      await selected.dblclick();
      const input = page.locator(".session-rename input");
      await input.fill("日志分析");
      await input.press("Enter");
      await selected.getByText("日志分析").waitFor();
      await bar.locator(".selected .session-close").click();
      await selected.getByText("后台窗口 4").waitFor();
      await bar.locator(".session-history").click();
      await page.locator(".session-history-row").getByText("日志分析").click();
      await selected.getByText("日志分析").waitFor();
      await selected.click({ button: "right" });
      await page.getByRole("button", { name: "删除窗口", exact: true }).click();
      await page.locator(".confirm-dialog .danger-fill").click();
      await selected.getByText("后台窗口 4").waitFor();
      assert.equal(await bar.locator(".session-history").count(), 0);
      await bar.getByText("主会话").click();
      await selected.getByText("主会话").waitFor();
    }
  });
}

test("共享 Bot 固定入口与隔离分支窗口，后台审批随侧栏同步", async (t) => {
  const main = { key: "web:1", botId: "b1", botRole: "main", channel: "web", agent: "codex", cwd: "/project", activeAt: 1 };
  const shared = { ...main, key: "web:shared", botRole: "shared" };
  const bot = { id: main.botId, name: "瓦力", cwd: main.cwd, agent: main.agent, members: [], isOwner: true, isShared: true,
    defaultConvKey: main.key, mainConvKey: main.key, sharedConvKey: shared.key, threads: [] };
  const conversations = [main, shared];
  const { page } = await fixture(t, { bootstrap: { personalBots: [bot], conversations } });
  page.setDefaultTimeout(5000);
  await page.route("**/api/dirs/git?*", route => route.fulfill({ json: { eligible: true } }));
  const thread = { ...main, key: "web:bot-th-wt", botRole: "thread", title: "新窗口", worktree: { branch: "aloft/wt-test" } };
  await page.route("**/api/bots/b1/threads", route => {
    assert.deepEqual(route.request().postDataJSON(), { worktree: true });
    conversations.push(thread);
    return route.fulfill({ json: { key: thread.key, info: thread, bot: { ...bot, threads: [thread] } } });
  });
  await page.evaluate(async () => {
    S.user.files = true;
    (await import("/views/topbar.js")).renderTopbar();
  });
  const bar = page.locator(".session-tabs");
  assert.equal(await bar.isVisible(), false, "只有主会话时桌面端顶栏不显示多会话标签栏");
  await page.locator(".top-more").click();
  await page.locator(".top-menu").getByRole("button", { name: "新建隔离分支窗口", exact: true }).click();
  await bar.waitFor({ state: "visible" });
  assert.deepEqual(
    await bar.locator(".session-pinned .session-select").allTextContents(),
    ["主会话"],
    "共享 Bot 已全面改为纯各自私聊，顶栏不再展示「共享」标签",
  );
  await bar.locator(".selected .session-branch[title='aloft/wt-test']").waitFor();
  await bar.getByText("主会话", { exact: true }).click();
  await page.evaluate((convKey) => {
    S.pending.set("p1", { id: "p1", convKey, spec: { kind: "approval", title: "执行" } });
    window.renderSidebar();
  }, thread.key);
  await bar.locator(".session-track .dot.ask").waitFor();
  await page.locator(".bot-conv-item .dot.ask").waitFor();
});

for (const mobile of [false, true]) {
  test(`群组并行话题 · ${mobile ? "触屏" : "桌面"} · 草稿、历史、定位与审批`, async t => {
    const channel = {
      id: "ch_123", name: mobile ? "开发协作与移动端发布验收群" : "开发协作", icon: "#", isOwner: true, canReadOnlyTopic: true,
      bots: [{ botId: "b1", name: "研发", agent: "claude", convKey: "ch:ch_123:b1" }],
      topics: [], archivedTopicCount: 0, mainState: {}, botCount: 1, userCount: 1,
    };
    const { page } = await fixture(t, { mobile, bootstrap: { botChannels: [channel] } });
    page.setDefaultTimeout(6000);
    const topics = [];
    const pending = [];
    const reads = [];
    const posts = [];
    await page.route("**/api/channels**", route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const body = request.postDataJSON() ?? {};
      if (pathname.endsWith("/read")) reads.push(body);
      if (pathname.endsWith("/messages")) posts.push(body);
      if (pathname.endsWith("/topics") && request.method() === "GET") {
        return route.fulfill({ json: { topics: topics.filter(t => t.archivedAt) } });
      }
      let topic;
      if (pathname.endsWith("/topics")) {
        topic = { id: body.mode + "_abc", mode: body.mode, title: "新话题", canDelete: true };
        topics.push(topic);
      } else if (pathname.includes("/topics/")) {
        topic = topics.find(t => pathname.endsWith(t.id));
        if (body.title) topic.title = body.title;
        if (body.archived !== undefined) topic.archivedAt = body.archived ? Date.now() : undefined;
      }
      channel.topics = topics.filter(t => !t.archivedAt);
      channel.archivedTopicCount = topics.length - channel.topics.length;
      const target = searchParams.get("topicId");
      const topicId = target === "main" ? undefined : target;
      const messages = [{ id: "m" + target, seq: 1, authorKind: "user", authorName: "测试", authorId: "u1", attachments: [],
        text: "消息 " + target, status: "completed", createdAt: Date.now(), topicId }];
      return route.fulfill({ json: { channel, channels: [channel], messages, pending, topic } });
    });
    await page.evaluate(async () => (await import("/views/channels.js")).openChannel("ch_123"));
    const input = page.locator(".ch-composer-wrap textarea");
    const timeline = page.locator(".ch-timeline");
    await timeline.getByText("消息 main", { exact: true }).waitFor();
    await input.fill("主频道草稿");
    if (mobile) {
      await checkSingleSessionHidden(page);
      await page.locator(".top-more").click();
      await page.locator(".top-menu").getByRole("button", { name: "新建并行话题", exact: true }).click();
      const trigger = page.locator(".session-mobile-trigger");
      await timeline.getByText("消息 topic_abc", { exact: true }).waitFor();
      assert.equal(await input.inputValue(), "");
      await page.waitForFunction(() => document.activeElement.matches(".ch-composer-wrap textarea"));
      await input.fill("并行草稿");
      const sheet = await openMultiSessionSheet(page);
      await sheet.locator(".session-sheet-pick").getByText("主频道", { exact: true }).click();
      await timeline.getByText("消息 main", { exact: true }).waitFor();
      assert.equal(await input.inputValue(), "主频道草稿");
      await trigger.tap();
      await sheet.locator(".session-sheet-pick").getByText("新话题", { exact: true }).click();
      await timeline.getByText("消息 topic_abc", { exact: true }).waitFor();
      assert.equal(await input.inputValue(), "并行草稿");
      await trigger.tap();
      await sheet.locator(".session-sheet-row.selected .session-sheet-more").tap();
      await page.getByRole("button", { name: "重命名", exact: true }).click();
      const renamed = "验证发布与上线后的回归检查";
      await page.getByLabel("话题标题").fill(renamed);
      await page.getByLabel("话题标题").press("Enter");
      await trigger.getByText(renamed, { exact: true }).waitFor();
      await checkLongSessionTitle(page);
      await trigger.tap();
      await sheet.locator(".session-sheet-row.selected .session-sheet-more").tap();
      await page.getByRole("button", { name: "归档关闭", exact: true }).click();
      // 最后一个并行话题归档后，回到仅主频道，副标隐藏，从「更多」的「已归档话题」恢复
      await trigger.waitFor({ state: "hidden" });
      await page.locator(".top-more").click();
      await page.locator(".top-menu").getByRole("button", { name: "已归档话题" }).click();
      await page.locator(".session-history-sheet").getByText(renamed, { exact: true }).click();
      await page.waitForURL("**/#channel/ch_123/topic_abc");
      await timeline.getByText("消息 topic_abc", { exact: true }).waitFor();
      assert.equal(await input.inputValue(), "并行草稿");
      await page.reload();
      await page.waitForFunction(() => window.booted);
      await timeline.getByText("消息 topic_abc", { exact: true }).waitFor();
      await input.fill("发往话题");
      await page.locator(".ch-composer-wrap .send-btn").click();
      await page.waitForFunction(() => !document.querySelector(".ch-composer-wrap textarea").value);
      assert.equal(posts[0].topicId, "topic_abc");
      await trigger.tap();
      await sheet.locator(".session-sheet-pick").getByText("主频道", { exact: true }).click();
      await timeline.getByText("消息 main", { exact: true }).waitFor();
      topics[0].unreadCount = 1;
      await page.evaluate(async () => {
        const { onChannelWsEvent } = await import("/views/channels.js");
        onChannelWsEvent({ t: "ch-msg", channelId: "ch_123", message: { id: "bg", topicId: "topic_abc",
          seq: 2, authorKind: "bot", text: "后台回执", status: "completed" } });
      });
      await trigger.locator(".dot.unread").waitFor();
      assert.equal(await timeline.getByText("后台回执", { exact: true }).count(), 0);
      assert.equal(await input.inputValue(), "主频道草稿");
      const ix = { id: "ix1", convKey: "ch:ch_123:b1:topic:topic_abc", spec: { kind: "approval", title: "测试授权", detail: "ls" } };
      pending.push(ix);
      await page.evaluate(async ix => {
        S.pending.set(ix.id, ix);
        (await import("/views/channels.js")).onChannelWsEvent({ t: "ch-ix", interaction: ix, channelId: "ch_123" });
        window.renderSidebar();
      }, ix);
      await trigger.locator(".dot.ask").waitFor();
      assert.equal(await timeline.locator(".ch-ix-owner").count(), 0);
      await page.locator(".approval-source").filter({ hasText: renamed }).click();
      await page.waitForURL("**/#channel/ch_123/topic_abc");
      await timeline.locator(".ch-ix-owner").waitFor();
      await page.locator(".approval-source").waitFor({ state: "hidden" });
      assert.ok(reads.some(r => r.topicId === "main") && reads.some(r => r.topicId === "topic_abc"));
      await trigger.tap();
      await sheet.getByText("独立问答", { exact: true }).click();
      await timeline.getByText("消息 ask_abc", { exact: true }).waitFor();
      return;
    }
    const bar = page.locator(".topbar .session-tabs");
    const main = bar.getByText("主频道", { exact: true });
    assert.equal(await bar.isVisible(), false, "只有主频道时桌面端不应显示多会话标签栏");
    await page.locator(".top-more").click();
    await page.locator(".top-menu").getByRole("button", { name: "新建并行话题", exact: true }).click();
    await bar.waitFor({ state: "visible" });
    assert.ok((await timeline.locator(".ch-msg-user").boundingBox()).y >= await bar.evaluate(e => e.getBoundingClientRect().bottom));
    await timeline.getByText("消息 topic_abc", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "");
    await page.waitForFunction(() => document.activeElement.matches(".ch-composer-wrap textarea"));
    await input.fill("并行草稿");
    await main.click();
    await timeline.getByText("消息 main", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "主频道草稿");
    await bar.locator(".session-track .session-select").click();
    await timeline.getByText("消息 topic_abc", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "并行草稿");
    await bar.locator(".selected .session-select").press("F2");
    await page.getByLabel("话题标题").fill("验证发布");
    await page.getByLabel("话题标题").press("Enter");
    await bar.getByText("验证发布", { exact: true }).waitFor();
    await bar.locator(".session-close").click();
    // 最后一个并行话题归档后，回到仅主频道，多会话标签栏隐藏，从「更多」的「已归档话题」恢复
    await bar.waitFor({ state: "hidden" });
    await page.locator(".top-more").click();
    await page.locator(".top-menu").getByRole("button", { name: "已归档话题" }).click();
    await page.getByTitle("恢复 验证发布").click();
    await bar.waitFor({ state: "visible" });
    await page.waitForURL("**/#channel/ch_123/topic_abc");
    await timeline.getByText("消息 topic_abc", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "并行草稿");
    await page.reload();
    await page.waitForFunction(() => window.booted);
    await timeline.getByText("消息 topic_abc", { exact: true }).waitFor();
    await input.fill("发往话题");
    await page.locator(".ch-composer-wrap .send-btn").click();
    await page.waitForFunction(() => !document.querySelector(".ch-composer-wrap textarea").value);
    assert.equal(posts[0].topicId, "topic_abc");
    await main.click();
    await timeline.getByText("消息 main", { exact: true }).waitFor();
    topics[0].unreadCount = 1;
    await page.evaluate(async () => {
      const { onChannelWsEvent } = await import("/views/channels.js");
      onChannelWsEvent({ t: "ch-msg", channelId: "ch_123", message: { id: "bg", topicId: "topic_abc",
        seq: 2, authorKind: "bot", text: "后台回执", status: "completed" } });
    });
    await bar.locator(".session-track .dot.unread").waitFor();
    assert.equal(await timeline.getByText("后台回执", { exact: true }).count(), 0);
    assert.equal(await input.inputValue(), "主频道草稿");
    const ix = { id: "ix1", convKey: "ch:ch_123:b1:topic:topic_abc", spec: { kind: "approval", title: "测试授权", detail: "ls" } };
    pending.push(ix);
    await page.evaluate(async ix => {
      S.pending.set(ix.id, ix);
      (await import("/views/channels.js")).onChannelWsEvent({ t: "ch-ix", interaction: ix, channelId: "ch_123" });
      window.renderSidebar();
    }, ix);
    await bar.locator(".session-track .dot.ask").waitFor();
    assert.equal(await timeline.locator(".ch-ix-owner").count(), 0);
    await page.locator(".approval-source").filter({ hasText: "验证发布" }).click();
    await page.waitForURL("**/#channel/ch_123/topic_abc");
    await timeline.locator(".ch-ix-owner").waitFor();
    await page.locator(".approval-source").waitFor({ state: "hidden" });
    assert.ok(reads.some(r => r.topicId === "main") && reads.some(r => r.topicId === "topic_abc"));
    await bar.locator(".session-add").click({ button: "right" });
    await page.getByText("新建独立问答", { exact: true }).click();
    await timeline.getByText("消息 ask_abc", { exact: true }).waitFor();
  });
}

for (const mobile of [false, true]) for (const colorScheme of ["light", "dark"]) {
  test("群组设备控制审批和收回 · " + (mobile ? "390" : "1280") + " · " + colorScheme, async t => {
    const channel = {
      id: "ch_qa", name: "开发协作", icon: "#", isOwner: true,
      bots: [{ botId: "b1", name: "研发", agent: "claude", convKey: "ch:ch_qa:b1" }],
      topics: [], mainState: {}, botCount: 1, userCount: 1,
    };
    const { page } = await fixture(t, { mobile, colorScheme, bootstrap: { botChannels: [channel] } });
    page.setDefaultTimeout(6000);
    let sessionAllows = [{ botId: "b1", toolKey: "device:desktop", label: "桌面控制" }];
    const pending = [{ id: "ix_qa", convKey: "ch:ch_qa:b1", spec: {
      kind: "approval", toolKey: "device:browser", toolLabel: "浏览器控制", title: "浏览器控制：open",
      detail: "打开项目文档", allowToolSession: true, scopedToolTask: true,
    }}];
    await page.route("**/api/channels**", route => {
      return route.fulfill({ json: { channel, channels: [channel], messages: [], pending, sessionAllows } });
    });
    await page.evaluate(async () => (await import("/views/channels.js")).openChannel("ch_qa"));
    await page.getByRole("button", { name: "本会话允许「浏览器控制」" }).waitFor();
    assert.equal(await page.locator(".ch-session-allows").count(), 0);
    const check = async name => {
      const buttons = page.locator(".ix-card .ix-buttons button");
      const label = name === "session" ? "本会话允许「浏览器控制」" : "本次任务允许「浏览器控制」";
      assert.deepEqual(await buttons.allTextContents(), [label, "允许一次", "拒绝"]);
      assert.deepEqual(await buttons.evaluateAll(btns => btns.map(b =>
        b.matches(".primary") ? "primary" : b.matches(".danger") ? "danger" : "default"
      )), ["primary", "default", "danger"]);
      assert.equal(await buttons.first().evaluate(b => getComputedStyle(b).backgroundColor),
        colorScheme === "light" ? "rgb(13, 13, 13)" : "rgb(236, 236, 236)");
      const overflow = await page.locator(".ix-card button").evaluateAll(btns =>
        btns.filter(b => b.getBoundingClientRect().left < 0 || b.getBoundingClientRect().right > innerWidth ||
          b.scrollWidth > b.clientWidth + 1).map(b => b.textContent));
      assert.deepEqual(overflow, []);
      if (process.env.LOFT_QA_SHOTS) await page.screenshot({ path: process.env.LOFT_QA_SHOTS + "/" + name + "-" + (mobile ? 390 : 1280) + "-" + colorScheme + ".png" });
    };
    await check("session");
    await page.evaluate(async ix => {
      const { onChannelWsEvent } = await import("/views/channels.js");
      onChannelWsEvent({ t: "ch-ix", interaction: ix, channelId: "ch_qa" });
    }, { ...pending[0], spec: { ...pending[0].spec, allowToolSession: false, allowTask: true } });
    await page.getByRole("button", { name: "本次任务允许「浏览器控制」" }).waitFor();
    await check("task");
  });
}
