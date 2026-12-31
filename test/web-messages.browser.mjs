// 浏览器回归：AGENT_LOFT_PLAYWRIGHT=/path/to/playwright-core/index.mjs node --test test/web-messages.browser.mjs
// 可用 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 指定已有的 Chromium。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");
const root = new URL("../", import.meta.url);
const conv = { key: "web:1", channel: "web", channelId: "1", agent: "claude", title: "Test", cwd: "/tmp", activeAt: 1, busy: false, canRewind: true };
const otherConv = { ...conv, key: "web:2", channelId: "2", title: "Other" };
const vendor = {
  "/vendor/marked.js": "node_modules/marked/lib/marked.esm.js",
  "/vendor/purify.js": "node_modules/dompurify/dist/purify.es.mjs",
  "/vendor/hljs.js": "node_modules/@highlightjs/cdn-assets/es/highlight.min.js",
  "/vendor/hljs-light.css": "node_modules/@highlightjs/cdn-assets/styles/github.min.css",
  "/vendor/hljs-dark.css": "node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css",
  "/vendor/mermaid.js": "node_modules/mermaid/dist/mermaid.min.js",
  "/vendor/echarts.js": "node_modules/echarts/dist/echarts.min.js",
};
const styles = (await fs.readFile(new URL("web/index.html", root), "utf8")).match(/<link[^>]+rel="stylesheet"[^>]*>/g).join("\n");

async function fixture(t, viewport, { drafts = false, pending = [], touch = false, catalogs = [] } = {}) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, hasTouch: touch, serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(() => {
    window.WebSocket = class { readyState = 0; close() {} send() {} };
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      let data = { ok: true };
      if (url.pathname === "/api/me") data = { authed: true, user: { id: "u1", role: "admin" } };
      if (url.pathname === "/api/bootstrap") data = {
        user: { id: "u1", role: "admin" },
        agents: drafts ? [{ id: "claude", enabled: true, available: true }] : [],
        bots: [], pending, serverTime: Date.now(), conversations: drafts ? [conv, otherConv] : [conv],
        workspaceRoot: "/tmp", quotaEnabled: false, sidebar: { recent: { next: null }, dirs: [] },
      };
      if (url.pathname === "/api/agents/catalog") data = { agents: catalogs };
      if (url.pathname.startsWith("/api/agents/") && url.pathname.endsWith("/models")) {
        data = catalogs.find(a => url.pathname === `/api/agents/${a.id}/models`) ?? { models: [] };
      }
      if (url.pathname === "/api/conversations/page") data = { conversations: [], next: null };
      if (url.pathname.endsWith("/history")) {
        const info = decodeURIComponent(url.pathname.split("/")[3]) === otherConv.key ? otherConv : conv;
        data = { info, allowedAgents: [], messages: [], live: [], pending: pending.filter(ix => ix.convKey === info.key), seq: 0 };
      }
      return route.fulfill({ json: data });
    }
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: `
      ${styles}<div id="app"></div><script type="module">
        import { S, ui } from '/state.js';
        import { boot } from '/views/layout.js';
        import * as messages from '/views/messages.js';
        window.S = S; window.ui = ui; window.messages = messages;
        await boot(); window.booted = true;
      </script>` });
    try {
      return route.fulfill({ contentType: url.pathname.endsWith(".css") ? "text/css" : "text/javascript", body: await fs.readFile(new URL(vendor[url.pathname] ?? `web${url.pathname}`, root), "utf8") });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  await page.goto("https://host.example.test/#web%3A1");
  await page.waitForFunction(() => window.booted && window.S.current === "web:1" && window.ui.msgInner.querySelector(".empty"));
  if (drafts) return page;
  await page.evaluate(() => {
    window.emit = (ev) => window.messages.applyEvent({ key: window.S.current, seq: (window.S.seq.get(window.S.current) ?? 0) + 1, ts: Date.now(), ev });
    window.send = (id, queued = false) => {
      window.S.pinNext = true;
      window.emit({ type: "user", id, text: id, queued, origin: { channel: "web" } });
    };
    window.position = (id) => {
      const el = window.S.items.find((it) => it.id === id).el;
      return el.getBoundingClientRect().top - Math.max(window.ui.messages.getBoundingClientRect().top, window.ui.topbar.getBoundingClientRect().bottom) - 12;
    };
    window.messages.addItem({ type: "user", text: "更早的消息" });
    window.messages.addItem({ type: "ai", steps: [], committed: "之前的回复\n\n".repeat(40), partial: "", done: true });
    window.send("active");
    window.emit({ type: "text", text: "正在回复" });
  });
  await page.waitForTimeout(600);
  return page;
}

test("冷启动：忙碌历史、state、turn_start 都能退出空态，状态原地更新且不进步骤", async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 }, { drafts: true });
  const emit = ev => page.evaluate(ev => {
    const key = S.current;
    messages.applyEvent({ key, seq: (S.seq.get(key) ?? 0) + 1, ts: Date.now(), ev });
    return new Promise(requestAnimationFrame);
  }, ev);
  const hint = page.locator(".thinking .shimmer");
  for (const ev of [{ type: "state", busy: true }, { type: "turn_start" }]) {
    await emit(ev);
    assert.equal(await page.locator(".empty").count(), 0);
    assert.equal(await hint.textContent(), "思考中…");
    await page.evaluate(() => messages.openConversation(S.current));
  }
  let live = [];
  await page.route("**/history?limit=40", route => route.fulfill({ json: {
    info: { ...conv, busy: true }, messages: [], allowedAgents: [], live, seq: live.length, pending: [], serverTime: Date.now(),
  } }));
  await page.evaluate(() => messages.openConversation(S.current));
  assert.equal(await hint.textContent(), "思考中…");
  live = [
    { type: "user", text: "接手对话", id: "handoff", attachments: [] },
    { type: "status", text: "正在启动 Antigravity…" },
  ].map((ev, i) => ({ ev, key: conv.key, seq: i + 1, ts: Date.now() }));
  await page.evaluate(() => messages.openConversation(S.current));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await page.locator(".msg-user-group").count(), 1);
  assert.equal(await hint.textContent(), "正在启动 Antigravity…");
  const original = await hint.elementHandle();
  await emit({ type: "status", text: "正在配置会话…" });
  assert.equal(await original.textContent(), "正在配置会话…");
  await emit({ type: "turn_start" });
  assert.equal(await original.textContent(), "思考中…");
  assert.equal(await original.evaluate(el => el.isConnected), true);
  assert.deepEqual(await page.evaluate(() => S.turnAi.steps), []);
  await emit({ type: "delta", text: "你好" });
  assert.equal(await hint.count(), 0);
  assert.equal(await page.locator(".thinking").count(), 1);
});

function approval(id, convKey = otherConv.key, spec = {}) {
  return { id, convKey, createdAt: Date.now(), spec: { kind: "approval", title: id, detail: "检查工作目录", ...spec } };
}

async function mockInteractions(page) {
  await page.evaluate(async () => {
    const { WS } = await import("/lib/ws.js");
    WS.sock.readyState = 1;
    window.sent = [];
    WS.sock.send = (data) => {
      const msg = JSON.parse(data);
      if (msg.t === "ix") window.sent.push(msg);
    };
    window.receive = msg => WS.sock.onmessage({ data: JSON.stringify(msg) });
    window.interact = interaction => window.receive({ t: "ix", interaction });
  });
}

for (const width of [1280, 390]) test(`跨会话授权：按请求折叠、原地处理与异端结算（${width}px）`, { timeout: 30000 }, async t => {
  const page = await fixture(t, { width, height: 800 }, { drafts: true });
  await mockInteractions(page);
  const input = page.locator(".composer textarea");
  await input.fill("保留正在编辑的草稿");
  const first = approval("执行检查", otherConv.key, { allowSession: true, allowToolSession: true, toolKey: "shell", alwaysLabel: "以后同类不再问" });
  const second = approval("读取配置", otherConv.key, { highRisk: true, riskLabel: "涉及凭据", detail: "详细参数".repeat(200) });
  const tray = page.locator(".approval-tray");
  const toggle = tray.locator(".approval-toggle");
  const one = tray.locator(".approval-item").filter({ hasText: first.id });
  const two = tray.locator(".approval-item").filter({ hasText: second.id });
  await page.evaluate(ix => { window.interact(ix); window.interact(ix); }, first);
  await one.waitFor();
  assert.equal(await one.locator(".approval-source").textContent(), otherConv.title);
  assert.equal(await page.locator(".toast").filter({ hasText: first.id }).count(), 0);
  assert.equal(await input.evaluate(el => document.activeElement === el), true);
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.ok((await toggle.boundingBox()).width < 180);
  await page.evaluate(([a, b]) => { window.interact(a); window.interact(b); }, [first, second]);
  await two.locator(".ix-risk-tag").waitFor();
  assert.equal(await one.locator(".ix-card").isVisible(), false);
  assert.equal(await tray.locator(".approval-count").textContent(), "2");
  await one.locator(".approval-fold").click();
  assert.equal(await tray.locator(".ix-card:visible").count(), 2);
  assert.equal(await tray.evaluate(el => {
    const r = el.getBoundingClientRect(), list = el.querySelector(".approval-list");
    return r.left >= 0 && r.right <= innerWidth && r.bottom < innerHeight && list.scrollHeight > list.clientHeight && list.scrollWidth === list.clientWidth;
  }), true);
  await two.locator(".approval-fold").click();
  const allow = one.getByRole("button", { name: "允许一次" });
  await allow.click();
  assert.equal(await allow.isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.sent.map(({ rid, ...msg }) => msg)), [{ t: "ix", op: "decide", id: first.id, decision: "allow-once" }]);
  await page.evaluate(() => window.receive({ t: "ack", rid: window.sent[0].rid, ok: false, error: "请重试" }));
  await page.getByText("请重试").waitFor();
  assert.equal(await allow.isEnabled(), true);
  await allow.click();
  await page.evaluate(ix => {
    window.interact({ ...ix, settled: { settlement: "allow-once", by: "Web" } });
    window.receive({ t: "ack", rid: window.sent[1].rid, ok: true });
    window.interact(ix); // 晚到的快照
  }, first);
  await one.waitFor({ state: "detached" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await tray.locator(".approval-count").textContent(), "1");
  await toggle.click();
  await two.locator(".ix-card").waitFor();
  await page.evaluate(ix => window.interact({ ...ix, settled: { settlement: "deny", by: "飞书" } }), second);
  await tray.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.S.current), conv.key);
  assert.equal(await input.inputValue(), "保留正在编辑的草稿");
});

test("跨会话授权：启动快照、切换会话与断线期间的异端处理", { timeout: 30000 }, async t => {
  const pending = [approval("执行命令"), approval("更新目录"), approval("后台任务", "web:3")];
  const page = await fixture(t, { width: 1280, height: 800 }, { drafts: true, pending });
  await mockInteractions(page);
  const tray = page.locator(".approval-tray");
  assert.equal(await tray.locator(".ix-card").count(), 3);
  // 快照和首次握手之间的变化：一张授权已经结算，同时又来了另一张，总数没变。
  pending[2] = approval("另一条任务", "web:3");
  await page.evaluate(ids => window.receive({ t: "hello", epoch: "test", approvalIds: ids }), pending.map(i => i.id));
  await tray.locator(".ix-title-text").filter({ hasText: "另一条任务" }).waitFor();
  await tray.getByRole("button", { name: otherConv.title }).first().click();
  await page.locator(".messages .ix-card").last().waitFor();
  assert.equal(await page.locator(".messages .ix-card").count(), 2);
  assert.equal(await tray.locator(".ix-card").count(), 1);
  assert.equal(await tray.locator(".ix-title-text").textContent(), "另一条任务");
  await page.evaluate(() => window.messages.openConversation("web:1"));
  await tray.locator(".approval-toggle").click();
  pending.length = 0;
  await page.evaluate(() => window.receive({ t: "hello", epoch: "test" }));
  await tray.waitFor({ state: "hidden" });
  await page.evaluate(ix => window.interact(ix), approval("当前请求", conv.key));
  await page.locator(".messages .ix-card").waitFor();
  await page.evaluate(() => window.interact({ id: "ask", convKey: "web:2", spec: { kind: "question", title: "请选择" } }));
  await page.locator(".toast").filter({ hasText: "请选择" }).waitFor();
  assert.equal(await tray.isVisible(), false);
  assert.equal(await page.evaluate(() => window.sent.length), 0);
});

test("跨会话授权：群组请求打开所属群组，普通成员看不到全局放行", { timeout: 30000 }, async t => {
  const page = await fixture(t, { width: 390, height: 844 }, { drafts: true });
  await mockInteractions(page);
  const channel = { id: "ch_test", name: "协作", bots: [{ botId: "b1", name: "成员一", convKey: "ch:ch_test:b1" }] };
  const ix = approval("运行工具", channel.bots[0].convKey, { alwaysGlobal: true, alwaysLabel: "始终允许", allowTask: true, allowActorSession: true });
  await page.route("**/api/channels/ch_test", route => route.fulfill({ json: { channel, messages: [], pending: [ix] } }));
  await page.evaluate(({ channel, ix }) => {
    window.S.user.role = "member";
    window.S.botChannels = [channel];
    window.interact(ix);
  }, { channel, ix });
  const tray = page.locator(".approval-tray");
  await tray.locator(".ix-card").waitFor();
  assert.equal(await tray.getByText("始终允许").count(), 0);
  await tray.getByRole("button", { name: "#协作 · 成员一" }).click();
  await page.locator(".ch-ix-wrap .ix-card").waitFor();
  assert.equal(await tray.isVisible(), false);
  assert.equal(await page.evaluate(() => window.S.view), "channel");
  const buttons = page.locator(".ch-ix-wrap .ix-buttons button");
  assert.deepEqual(await buttons.allTextContents(), ["允许一次", "本次任务全部允许", "我的本会话全部允许", "拒绝"]);
  assert.ok(await buttons.evaluateAll(els => els.every(el => el.getBoundingClientRect().right <= innerWidth)));
  await buttons.nth(2).click();
  assert.equal(await page.evaluate(() => window.sent.at(-1).decision), "allow-actor-session");
});

test("普通会话草稿保存选区，重载和上传回调只更新原会话", { timeout: 60000 }, async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 }, { drafts: true });
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const uploadStarted = Promise.withResolvers();
  await page.route("**/api/conversations/web%3A1/upload?*", async (route) => {
    uploadStarted.resolve();
    await release.promise;
    return route.fulfill({ json: { id: "upload-a", kind: "image", name: "draft.png" } });
  });
  const input = page.locator(".composer textarea");
  const row = page.locator('.conv-item[data-key="web:1"]').first();
  await input.fill("第一行草稿\n第二行草稿");
  await input.evaluate((el) => el.setSelectionRange(2, 4));
  await page.locator(".composer input[type=file]").setInputFiles({ name: "draft.png", mimeType: "image/png", buffer: Buffer.from("image") });
  await uploadStarted.promise;
  await page.evaluate(() => window.messages.openConversation("web:1"));
  assert.equal(await input.inputValue(), "第一行草稿\n第二行草稿");
  assert.equal(await page.locator(".chip-img.uploading").count(), 1);
  await page.evaluate(() => window.messages.openConversation("web:2"));
  assert.equal(await input.inputValue(), "");
  await input.fill("另一条草稿");
  await row.locator(".draft-pill svg").waitFor();
  assert.equal(await row.locator(".draft-pill").textContent(), "");
  assert.match(await row.getAttribute("title"), /草稿：第一行草稿$/);
  release.resolve();
  await page.waitForFunction(async () => (await import("/views/drafts.js")).drafts.getUploads("conv:web:1")[0]?.id === "upload-a");
  assert.equal(await page.locator(".composer .chip-img").count(), 0);
  await page.evaluate(() => window.messages.openConversation("web:1"));
  assert.deepEqual(await input.evaluate((el) => [el.value, el.selectionStart, el.selectionEnd]), ["第一行草稿\n第二行草稿", 2, 4]);
  assert.match(await page.locator(".chip-img img").getAttribute("src"), /^blob:/);
  await page.reload();
  await page.waitForFunction(() => window.booted);
  assert.deepEqual(await input.evaluate((el) => [el.value, el.selectionStart, el.selectionEnd]), ["第一行草稿\n第二行草稿", 2, 4]);
  assert.equal(await page.locator(".composer .chip-img").count(), 0);
});

test("新会话创建期间切走时迁移原草稿，发送确认保留另一条会话的输入", { timeout: 60000 }, async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 }, { drafts: true });
  const created = { ...conv, key: "web:created", channelId: "created" };
  const creating = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  await page.route("**/api/conversations", async (route) => {
    creating.resolve();
    await release.promise;
    return route.fulfill({ json: created });
  });
  await page.route("**/api/conversations/web%3Acreated/history?*", (route) =>
    route.fulfill({ json: { info: created, allowedAgents: [], messages: [], live: [], pending: [], seq: 0 } }));
  await page.route("**/api/conversations/web%3Acreated/attach", (route) =>
    route.fulfill({ json: { uploads: [{ id: "from-library", name: "资料.txt", kind: "file" }] } }));
  const input = page.locator(".composer textarea");
  await page.evaluate(() => window.messages.newDraft());
  await input.fill("随新会话迁移");
  await page.evaluate(async () => {
    const composer = await import("/views/composer.js");
    window.attached = composer.attachLibraryFiles(["library-file"]);
  });
  await creating.promise;
  await page.evaluate(() => window.messages.openConversation("web:2"));
  await input.fill("当前会话输入");
  release.resolve();
  await page.evaluate(() => window.attached);
  assert.equal(await input.inputValue(), "当前会话输入");
  assert.equal(await page.locator(".composer .chip").count(), 0);
  await page.evaluate(() => window.messages.newDraft());
  assert.equal(await input.inputValue(), "");
  await page.evaluate(() => window.messages.openConversation("web:created"));
  assert.equal(await input.inputValue(), "随新会话迁移");
  await page.locator(".composer .chip").getByText("资料.txt").waitFor();

  await page.evaluate(async () => {
    const { WS } = await import("/lib/ws.js");
    WS.request = (payload) => new Promise((resolve) => {
      window.sentDraft = payload;
      window.ackDraft = () => resolve({});
    });
  });
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForFunction(() => window.sentDraft);
  assert.deepEqual(await page.evaluate(() => window.sentDraft), {
    t: "send", key: "web:created", text: "随新会话迁移", uploads: ["from-library"],
  });
  await page.evaluate(() => window.messages.openConversation("web:2"));
  assert.equal(await input.getAttribute("readonly"), null);
  await page.evaluate(() => window.ackDraft());
  assert.equal(await input.inputValue(), "当前会话输入");
  await page.evaluate(() => window.messages.openConversation("web:created"));
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.locator(".composer .chip").count(), 0);
});

test("群组模型弹窗：成员默认路由按话题隔离，手动 @ 优先，取消后恢复自动路由", { timeout: 30000 }, async t => {
  const bots = [
    { botId: "lead", name: "莫斯", agent: "claude", isLead: true, model: "sonnet", effort: "medium" },
    { botId: "marvin", name: "马文", agent: "codex", model: "sol", effort: "high" },
    { botId: "amo", name: "阿莫", agent: "claude", model: "opus", effort: "high" },
    { botId: "offline", name: "不可用", agent: "codex", unavailableReason: "已停用" },
  ];
  const levels = ["low", "medium", "high", "xhigh"];
  const agents = [
    { id: "claude", label: "Claude", models: ["sonnet", "opus", "haiku"].map((id, i) => ({ id, label: ["Sonnet 4.6", "Opus 4.6", "Haiku 4.5"][i], efforts: levels, defaultEffort: "medium" })) },
    { id: "codex", label: "Codex", models: ["sol", "astra", "terra"].map((id, i) => ({ id, label: ["GPT-6.1 Sol", "GPT-6.1 Astra", "GPT-6.1 Terra"][i], efforts: levels, defaultEffort: "medium", fastMode: { description: "1.5x" } })) },
  ];
  const channel = { id: "team", name: "Agent Loft", isOwner: true, bots, botCount: 4, latestSeq: 0, topics: [{ id: "ui", title: "界面" }] };
  const saved = [];
  const page = await fixture(t, { width: 1110, height: 720 }, { drafts: true, catalogs: agents });
  page.setDefaultTimeout(5000);
  await page.route("**/api/channels", r => r.fulfill({ json: { channels: [channel] } }));
  await page.route(/\/api\/channels\/team(\?.*)?$/, r => r.fulfill({ json: { channel, messages: [], pending: [] } }));
  await page.route("**/api/channels/team/messages", r => {
    saved.push(r.request().postDataJSON());
    return r.fulfill({ json: {} });
  });
  const open = topic => page.evaluate(async id => (await import("/views/channels.js")).openChannel("team", id), topic);
  const shot = async name => {
    if (!process.env.LOFT_CHAT_RENDER) return;
    const box = await page.locator(".ch-model-pill").boundingBox();
    await page.screenshot({ path: `${process.env.LOFT_CHAT_RENDER}/web-${name}.png`, animations: "disabled",
      clip: { x: Math.round(box.x + box.width - 440), y: Math.round(box.y - 340), width: 515, height: 399 } });
  };
  const toggle = page.locator(".ch-model-pill");
  const recipients = page.getByRole("group", { name: "默认任务分配" });
  const pick = name => recipients.getByRole("button", { name, exact: true });
  const send = async text => {
    const editor = page.locator(".ch-composer textarea");
    await editor.fill(text);
    await page.locator(".ch-composer .send-btn").click();
    await page.waitForFunction(() => document.querySelector(".ch-composer textarea").value === "");
    return saved.at(-1);
  };
  await open(null);
  await toggle.filter({ hasText: "Sonnet 4.6" }).click();
  await page.locator('.picker-option[aria-pressed="true"]').waitFor();
  assert.equal(await pick("自动路由").getAttribute("aria-pressed"), "true");
  assert.equal(await pick("@不可用").count(), 0);
  await pick("@马文").hover();
  await shot("route");
  await pick("@马文").click();
  await page.locator('.picker-provider[aria-selected="true"]').filter({ hasText: "Codex" }).waitFor();
  assert.match(await toggle.textContent(), /@马文.*GPT-6.1 Sol/);
  await shot("selected");
  await toggle.click();
  assert.deepEqual((await send("检查一下模型选择器")).targetBotIds, ["marvin"]);
  assert.deepEqual((await send("再看一遍")).targetBotIds, ["marvin"]);
  assert.equal((await send("@阿莫，检查一下")).targetBotIds, undefined);
  assert.equal((await send("@全体 检查")).targetBotIds, undefined);
  await open("ui");
  assert.equal((await send("其他话题")).targetBotIds, undefined);
  await open(null);
  await toggle.click();
  await pick("@马文").click();
  await page.locator('.picker-provider[aria-selected="true"]').filter({ hasText: "Claude" }).waitFor();
  assert.equal(await pick("自动路由").getAttribute("aria-pressed"), "true");
  await page.mouse.move(20, 20);
  await shot("auto");
  await toggle.click();
  assert.equal((await send("恢复自动分配")).targetBotIds, undefined);
  await page.setViewportSize({ width: 390, height: 740 });
  await toggle.click();
  await pick("@阿莫").click();
  await pick("自动路由").click();
  const box = await page.locator(".model-pop").boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390);
});
test("群组草稿恢复引用和 Bot 选择，发送及刷新保持群组隔离", { timeout: 60000 }, async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 }, { drafts: true });
  const id = "channel-1";
  const bots = [{ botId: "b1", name: "成员一" }, { botId: "b2", name: "成员二" }];
  const channel = { id, name: "测试群组", isOwner: true, bots, botCount: 2, latestSeq: 0, unreadCount: 3 };
  let deleted = false;
  await page.route("**/api/channels", (route) => route.fulfill({ json: { channels: deleted ? [] : [channel] } }));
  const message = { id: "ref", authorKind: "user", authorName: "发言者", text: "原消息", status: "done", createdAt: 1 };
  await page.route(url => url.pathname === `/api/channels/${id}`, (route) => {
    if (route.request().method() === "DELETE") {
      deleted = true;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { channel, messages: [message], pending: [] } });
  });
  const releaseUpload = Promise.withResolvers();
  const releaseSend = Promise.withResolvers();
  t.after(() => { releaseUpload.resolve(); releaseSend.resolve(); });
  const uploading = Promise.withResolvers();
  const sending = Promise.withResolvers();
  await page.route(`**/api/channels/${id}/upload?*`, async (route) => {
    uploading.resolve();
    await releaseUpload.promise;
    return route.fulfill({ json: { id: "image-a", kind: "image", name: "channel.png" } });
  });
  await page.route(`**/api/channels/${id}/messages`, async (route) => {
    sending.resolve(route.request().postDataJSON());
    await releaseSend.promise;
    return route.fulfill({ json: {} });
  });
  const open = () => page.evaluate(async (id) => (await import("/views/channels.js")).openChannel(id), id);
  const convInput = page.locator(".main > .composer-wrap textarea");
  const channelInput = page.locator(".ch-composer textarea");
  await page.evaluate(() => window.messages.newDraft());
  await convInput.fill("保留新对话草稿");
  await page.evaluate(() => window.messages.openConversation("web:1"));
  await convInput.fill("普通会话里写的内容");
  await open();
  assert.equal(await channelInput.inputValue(), "");
  await page.getByText("原消息", { exact: true }).hover();
  await page.getByRole("button", { name: "引用回复" }).click();
  await page.getByRole("button", { name: "@成员一", exact: true }).click();
  await page.getByRole("button", { name: "@成员二", exact: true }).click();
  await channelInput.fill("群组里写的内容");
  await channelInput.evaluate((el) => el.setSelectionRange(2, 4));
  await page.locator(".ch-composer input[type=file]").setInputFiles({ name: "channel.png", mimeType: "image/png", buffer: Buffer.from("image") });
  await uploading.promise;
  await page.evaluate(() => window.messages.openConversation("web:1"));
  assert.equal(await convInput.inputValue(), "普通会话里写的内容");
  const row = page.locator(`.ch-side-item[data-channel-id="${id}"]`);
  await row.locator(".draft-pill").waitFor();
  await row.locator(".ch-unread-pill").waitFor();
  releaseUpload.resolve();
  await page.waitForFunction(async () => (await import("/views/drafts.js")).drafts.getUploads("channel:channel-1")[0]?.id === "image-a");
  await open();
  assert.deepEqual(await channelInput.evaluate((el) => [el.value, el.selectionStart, el.selectionEnd]), ["群组里写的内容", 2, 4]);
  assert.match(await page.locator(".ch-reply-bar-text").textContent(), /发言者：原消息/);
  assert.equal(await page.locator(".ch-composer .chip-img").count(), 1);
  await page.evaluate(async () => {
    const { WS } = await import("/lib/ws.js");
    for (const version of ["1.0", "1.1"]) {
      WS.sock.onmessage({ data: JSON.stringify({ t: "hello", epoch: "test", version }) });
    }
  });
  await page.getByRole("button", { name: "服务端已升级到 1.1，点这里刷新页面" }).waitFor();
  assert.equal(await channelInput.inputValue(), "群组里写的内容");
  bots.pop();
  await page.reload();
  await page.waitForFunction(() => window.booted);
  assert.deepEqual(await channelInput.evaluate((el) => [el.value, el.selectionStart, el.selectionEnd]), ["群组里写的内容", 2, 4]);
  assert.match(await page.locator(".ch-reply-bar-text").textContent(), /发言者：原消息/);
  assert.equal(await page.locator(".ch-composer .chip-img").count(), 0);
  await page.locator(".ch-composer .send-btn").click();
  assert.deepEqual(await sending.promise, { text: "群组里写的内容", uploads: [], replyToId: "ref", targetBotIds: ["b1"] });
  await page.evaluate(() => window.messages.openConversation("web:1"));
  releaseSend.resolve();
  await page.waitForFunction(async () => !(await import("/views/drafts.js")).drafts.hasDraft("channel:channel-1"));
  assert.equal(await convInput.inputValue(), "普通会话里写的内容");
  await open();
  await channelInput.fill("随群组删除的内容");
  await row.click({ button: "right" });
  await page.getByRole("button", { name: "删除群组…", exact: true }).click();
  await page.getByRole("button", { name: "删除", exact: true }).click();
  await page.waitForURL("**/#new");
  assert.equal(await convInput.inputValue(), "保留新对话草稿");
  assert.equal(await page.evaluate(async () => (await import("/views/drafts.js")).drafts.hasDraft("channel:channel-1")), false);
});

test("私聊补充只发送给选中轮次，独立问答不走当前发送队列", { timeout: 25000 }, async t => {
  const page = await fixture(t, { width: 390, height: 844 });
  // 发送框保持极简，不直接显示发送方式选项
  assert.equal(await page.locator(".composer select, .composer .send-mode-btn").count(), 0);
  const cancelled = [];
  await page.route("**/api/conversations/*/cancel-queued", route => {
    const body = route.request().postDataJSON();
    cancelled.push(body.id);
    const text = body.id === "q1" ? "只看本周" : "独立问题";
    return route.fulfill({ json: { draft: { text, uploads: [] }, queued: true, info: { key: "web:1", channel: "web", channelId: "1", agent: "claude", title: "Test", cwd: "/tmp", activeAt: 1, busy: true } } });
  });
  await page.evaluate(async () => {
    const { WS } = await import("/lib/ws.js");
    window.sentModes = [];
    WS.request = async msg => { window.sentModes.push(msg); return {}; };
    window.emit({ type: "state", busy: true });
    window.emit({ type: "turn_start", steerId: "active" });
    window.emit({ type: "user", id: "q1", text: "只看本周", queued: true, origin: { channel: "web" } });
  });
  const q1 = page.locator('[data-msg-id="q1"] .queue-note');
  await q1.getByRole("button", { name: "补充到当前", exact: true }).click();
  await page.waitForFunction(() => window.sentModes.length === 1);
  assert.deepEqual(cancelled, ["q1"]);
  assert.equal(await page.evaluate(() => window.sentModes[0]?.steerId), "active");
  assert.equal(await page.evaluate(() => window.sentModes[0]?.mode), "steer");
  assert.equal(await page.evaluate(() => window.sentModes[0]?.text), "只看本周");

  await page.evaluate(() => {
    window.emit({ type: "user", text: "只看本周", supplement: true, id: "extra" });
    window.emit({ type: "user", id: "q2", text: "独立问题", queued: true, origin: { channel: "web" } });
  });
  assert.equal(await page.evaluate(() => window.S.turnAi.steerId), "active");
  await page.route("**/api/quick-ask", route => route.fulfill({
    contentType: "text/event-stream", body: 'event: done\ndata: {"text":"独立答复","by":"test"}\n\n',
  }));
  await page.locator('[data-msg-id="q2"] .queue-note').getByRole("button", { name: "独立问答", exact: true }).click();
  await page.locator(".quick-ask").getByText("独立答复").waitFor();
  assert.deepEqual(cancelled, ["q1", "q2"]);
  assert.equal(await page.evaluate(() => window.sentModes.length), 1);

  // 中途弹授权卡分段后仍保留整轮 turnId / steerId，卡片挂起时和卡片后的步骤中点击停止都带正确的 expectedTurnId
  const stopBodies = [];
  await page.route("**/api/conversations/*/action", route => {
    const body = route.request().postDataJSON();
    stopBodies.push(body);
    return route.fulfill({ json: { text: "已请求中断。", info: { key: "web:1", channel: "web", channelId: "1", agent: "claude", title: "Test", cwd: "/tmp", activeAt: 1, busy: true } } });
  });
  await page.evaluate(async () => {
    const { insertCard } = await import("/views/interaction.js");
    const { doAction } = await import("/views/conv-actions.js");
    window.emit({ type: "turn_start", turnId: "turn-card-1", steerId: "turn-card-1" });
    insertCard({ id: "ix-bash-1", convKey: "web:1", spec: { kind: "approval", title: "需要授权：bash", body: "ls" } });
    // 授权卡等待中（S.turnAi 已分段置空），停止仍应带上整轮 turnId
    await doAction("stop", undefined, {}, { quiet: true });
    // 授权通过后继续产生新步骤，新建的 S.turnAi 仍继承 turnId 与 steerId
    window.emit({ type: "step", kind: "tool", text: "bash: osascript" });
    await doAction("stop", undefined, {}, { quiet: true });
  });
  assert.deepEqual(stopBodies.map(b => b.expectedTurnId), ["turn-card-1", "turn-card-1"]);
  assert.equal(await page.evaluate(() => window.S.turnAi?.turnId), "turn-card-1");
  assert.equal(await page.evaluate(() => window.S.turnAi?.steerId), "turn-card-1");
});

test("群组调度按目标更新状态、保护他人任务，补充与新话题走各自入口", { timeout: 25000 }, async t => {
  const page = await fixture(t, { width: 390, height: 844 }, { drafts: true });
  const channel = { id: "schedule", name: "调度", busy: true, bots: [{ botId: "b1", name: "小一", agent: "claude" }, { botId: "b2", name: "小二", agent: "codex" }] };
  const messages = [
    { authorId: "u1", authorKind: "user", seq: 1, id: "m0", text: "原任务", status: "completed", createdAt: 1 },
    { authorId: "u1", authorKind: "user", seq: 2, id: "m1", text: "追加条件", status: "queued", createdAt: 2 },
    { authorId: "u2", authorKind: "user", seq: 3, id: "m2", text: "他人消息", status: "queued", createdAt: 3 },
  ];
  const schedule = [
    { actorId: "u1", messageId: "m0", botId: "b1", taskId: "ctask_a", state: "running", canSteer: true },
    { actorId: "u1", messageId: "m1", botId: "b1", taskId: "ctask_b", state: "queued", reason: "排队中", mayJump: true, blockerIds: ["r0"] },
    { actorId: "u1", messageId: "m1", botId: "b2", taskId: "ctask_c", state: "queued", reason: "等待共享目录" },
    { actorId: "u2", messageId: "m2", botId: "b2", taskId: "ctask_d", state: "queued", reason: "等待共享目录" },
  ];
  const posts = [];
  await page.route("**/api/channels/schedule?topicId=main", route => route.fulfill({ json: { channel, messages, schedule } }));
  await page.route("**/api/channels/schedule/messages/*/cancel-queued*", route => {
    const u = new URL(route.request().url());
    posts.push(["cancel-queued", u.searchParams.get("taskId")]);
    return route.fulfill({ json: { ok: true, draft: { text: "追加条件", targetBotIds: ["b1"] } } });
  });
  for (const path of ["tasks/ctask_a/steer", "tasks/ctask_a/stop", "messages"]) {
    await page.route("**/api/channels/schedule/" + path, route => {
      posts.push([path, route.request().postDataJSON()]);
      return route.fulfill({ json: path === "messages" ? { userMessage: { id: "read-copy" } } : {} });
    });
  }
  await page.evaluate(async () => (await import("/views/channels.js")).openChannel("schedule"));
  // 发送框保持极简，无模式下拉或发送方式按钮
  assert.equal(await page.locator(".ch-composer select, .ch-composer .send-mode-btn").count(), 0);
  // 运行中的原消息下方不常驻状态，停止按钮收在 hover .user-actions 里
  assert.equal(await page.locator('[data-msg-id="m0"] .ch-delivery').isVisible(), false);
  assert.equal(await page.locator('[data-msg-id="m0"] .user-actions [aria-label="停止 小一"]').count(), 1);
  // 他人排队消息不显示任何操作按钮
  assert.equal(await page.locator('[data-msg-id="m2"] .ch-delivery button').count(), 0);

  // 刚发出去的排队消息下方直接给出轻量选项：补充到当前 / 打断并发送 / 只读运行 / 独立问答
  const queued = page.locator('[data-msg-id="m1"] .ch-delivery');
  assert.match(await queued.innerText(), /等待共享目录/);
  const steerRes = page.waitForResponse("**/api/channels/schedule/tasks/ctask_a/steer");
  await queued.getByRole("button", { name: "补充到当前", exact: true }).click();
  await steerRes;
  assert.deepEqual(posts.slice(0, 2), [
    ["cancel-queued", "ctask_b"],
    ["tasks/ctask_a/steer", { text: "追加条件" }],
  ]);

  // 等待共享目录的排队项支持一键「只读运行」
  const readRes = page.waitForResponse("**/api/channels/schedule/messages");
  await queued.getByRole("button", { name: "只读运行", exact: true }).click();
  await readRes;
  assert.deepEqual(posts.slice(2, 4), [
    ["cancel-queued", "ctask_c"],
    ["messages", { text: "追加条件", mode: "read", targetBotIds: ["b2"] }],
  ]);

  // 仅剩自己单个运行中任务时，点右下角停止方块直接停止不弹菜单
  await page.evaluate(async () => (await import("/views/channels.js")).onChannelWsEvent({
    t: "ch-schedule", channelId: "schedule",
    schedule: [{ actorId: "u1", messageId: "m0", botId: "b1", taskId: "ctask_a", state: "running", canSteer: true }],
  }));
  const stopRes = page.waitForResponse("**/api/channels/schedule/tasks/ctask_a/stop");
  await page.locator(".ch-composer .send-btn").click();
  await stopRes;
  assert.equal(await page.locator(".menu").count(), 0);
  assert.deepEqual(posts[4], ["tasks/ctask_a/stop", {}]);

  await page.evaluate(async () => {
    const ch = await import("/views/channels.js");
    ch.onChannelWsEvent({
      t: "ch-msg", channelId: "schedule",
      message: { authorId: "u1", authorKind: "user", seq: 2, id: "m1", text: "追加条件", status: "completed", createdAt: 2 },
    });
    ch.onChannelWsEvent({ t: "ch-schedule", channelId: "schedule", schedule: [] });
  });
  assert.equal(await queued.isVisible(), false);
  await page.evaluate(async () => (await import("/views/channels.js")).onChannelWsEvent({
    t: "ch-task", channelId: "schedule", task: { id: "ctask_c", requestMsgId: "m1", ownerBotId: "b2", state: "cancelled" },
  }));
  assert.match(await queued.innerText(), /小二 · 已取消/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("群组漏收终态 ch-msg 或遭遇旧快照时，自动对账收尾僵尸 streaming 不再永久 loading", { timeout: 25000 }, async t => {
  const page = await fixture(t, { width: 390, height: 844 }, { drafts: true });
  const channel = { id: "stale", name: "对账", busy: true, bots: [{ botId: "b1", name: "伊娃" }] };
  const userMsg = { authorId: "u1", authorKind: "user", seq: 1, id: "u_1", text: "做得太重了", status: "completed", createdAt: 1, updatedAt: 1 };
  const streamingReply = { authorId: "b1", authorKind: "bot", authorName: "伊娃", seq: 2, id: "r_1", replyToId: "u_1", taskId: "ctask_1", text: "", steps: [{ kind: "tool", text: "Run ask_question · 等待中" }], status: "streaming", createdAt: 2, updatedAt: 2 };
  const cancelledReply = { ...streamingReply, status: "cancelled", text: "已中断。", updatedAt: 50 };
  let detailCalls = 0;
  await page.route("**/api/channels/stale", route => {
    detailCalls++;
    return route.fulfill({
      json: {
        channel,
        messages: [userMsg, streamingReply],
        schedule: [{ actorId: "u1", messageId: "u_1", botId: "b1", taskId: "ctask_1", replyId: "r_1", state: "running", canSteer: false }],
      },
    });
  });
  await page.route("**/api/channels/stale/messages?*", route => route.fulfill({
    json: { messages: [cancelledReply], hasMore: false },
  }));
  await page.evaluate(async () => (await import("/views/channels.js")).openChannel("stale"));
  const reply = page.locator('[data-msg-id="r_1"]');
  await reply.locator(".thinking").waitFor();

  // 场景 1：服务端任务已停、推送了空 schedule，但前端漏收了 r_1 的 ch-msg(cancelled) -> 自动增量对账收尾
  const recRes = page.waitForResponse("**/api/channels/stale/messages?*");
  await page.evaluate(async () => (await import("/views/channels.js")).onChannelWsEvent({
    t: "ch-schedule", channelId: "stale", schedule: [],
  }));
  await recRes;
  await page.waitForFunction(() => !document.querySelector('[data-msg-id="r_1"] .thinking'));
  assert.match(await reply.innerText(), /已中断。/);
  assert.match(await reply.innerText(), /已停止/);

  // 场景 2：此时再到达一份落后的群组详情快照（里面 r_1 还是 streaming），不能把已收尾的 cancelled 复活回 loading
  await page.evaluate(async () => (await import("/views/channels.js")).openChannel("stale"));
  assert.equal(detailCalls, 2);
  assert.equal(await reply.locator(".thinking").count(), 0);
  assert.match(await reply.innerText(), /已停止/);
});

test("群组授权卡结算不重绘整页也不回跳旧消息，侧栏待授权计数同步清零", { timeout: 25000 }, async t => {
  const page = await fixture(t, { width: 1080, height: 800 }, { drafts: true });
  const channel = { id: "ixscroll", name: "授权滚动", busy: true, pendingCount: 1, bots: [{ botId: "b1", name: "小D", convKey: "ch:ixscroll:b1" }] };
  const messages = Array.from({ length: 18 }, (_, i) => ({
    authorId: i % 2 === 0 ? "u1" : "b1",
    authorKind: i % 2 === 0 ? "user" : "bot",
    authorName: i % 2 === 0 ? "qijie" : "小D",
    seq: i + 1,
    id: "m_" + i,
    text: `第 ${i + 1} 条消息\n\n` + "填充内容用于撑开多屏历史记录。".repeat(8),
    status: "completed",
    createdAt: 1000 + i,
    updatedAt: 1000 + i,
  }));
  const ix = {
    id: "req_scroll_1",
    convKey: "ch:ixscroll:b1",
    createdAt: 2000,
    expiresAt: 9999999999999,
    spec: { kind: "approval", title: "需要授权：执行命令", detail: "npm test", allowSession: true },
  };
  let detailCalls = 0;
  await page.route("**/api/channels/ixscroll", route => {
    detailCalls++;
    return route.fulfill({ json: { channel, messages, pending: detailCalls === 1 ? [ix] : [], schedule: [] } });
  });
  await page.evaluate(async () => {
    const { WS } = await import("/lib/ws.js");
    WS.request = async () => ({ ok: true });
    window.S.botChannels = [{ id: "ixscroll", name: "授权滚动", busy: true, pendingCount: 1, bots: [{ botId: "b1", name: "小D", convKey: "ch:ixscroll:b1" }] }];
    await (await import("/views/channels.js")).openChannel("ixscroll");
  });
  await page.locator(".ch-ix-wrap .ix-card").waitFor();
  // 在最后一条消息上放一个标记，验证结算不会销毁重建时间线 DOM
  await page.evaluate(() => { document.querySelector('[data-msg-id="m_17"]').dataset.kept = "1"; });
  await page.locator(".ch-ix-wrap .ix-card").getByRole("button", { name: "允许一次" }).click();
  await page.evaluate(async (settledIx) => {
    (await import("/views/channels.js")).onChannelWsEvent({
      t: "ch-ix", channelId: "ixscroll", interaction: { ...settledIx, settled: { settlement: "allow-once", by: "qijie", at: 3000 } },
    });
  }, ix);
  await page.waitForFunction(() => !document.querySelector(".ch-ix-wrap .ix-card"));
  assert.equal(detailCalls, 1, "点授权卡不应触发整页刷新");
  assert.equal(await page.evaluate(() => document.querySelector('[data-msg-id="m_17"]')?.dataset.kept), "1", "原有消息 DOM 保持原地不重建");
  assert.equal(await page.evaluate(() => window.S.botChannels.find(c => c.id === "ixscroll")?.pendingCount), 0);
  // 滚到中间某条消息后触发后台刷新，视口锚点应停留在原处不回跳
  const beforeTop = await page.evaluate(() => {
    const scroller = document.querySelector(".ch-timeline");
    const target = document.querySelector('[data-msg-id="m_10"]');
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    scroller.scrollTop = target.offsetTop - 80;
    return target.getBoundingClientRect().top;
  });
  await page.evaluate(async () => (await import("/views/channels.js")).resubscribeActiveChannel());
  await page.waitForFunction(() => true);
  await page.waitForTimeout(100);
  const afterTop = await page.evaluate(() => document.querySelector('[data-msg-id="m_10"]').getBoundingClientRect().top);
  assert.ok(Math.abs(afterTop - beforeTop) < 8, `刷新后锚点偏移过大：before=${beforeTop}, after=${afterTop}`);
});

test("打断并发送保留旧回复和中断提示，选中的消息单独开一轮", async (t) => {
  const page = await fixture(t, { width: 390, height: 844 });
  await page.evaluate(() => {
    window.emit({ type: "delta", text: "打断前的片段" });
    window.send("稍后处理", true);
    window.send("优先处理", true);
    window.emit({ type: "notice", text: "已中断。", interrupted: true });
    window.emit({ type: "queue", id: "优先处理", state: "started" });
    window.emit({ type: "delta", text: "新的回复" });
  });
  await page.getByText("新的回复", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.S.items.slice(-5).map(it =>
    [it.id ?? it.type, it.done ?? it.queued, it.partial ?? "", it.interrupted ?? ""])), [
    ["active", false, "", ""], ["ai", true, "打断前的片段", "已中断。"],
    ["优先处理", false, "", ""], ["ai", false, "新的回复", ""], ["稍后处理", true, "", ""],
  ]);
  assert.equal(await page.evaluate(() => window.S.items.every((it, i) => window.ui.msgInner.children[i] === it.el)), true);
  assert.equal(await page.locator(".msg-ai").filter({ hasText: "打断前的片段" }).getByText("已中断。", { exact: true }).isVisible(), true);
});

for (const width of [1280, 390]) for (const queued of [false, true]) test(`消息${queued ? "撤销" : "回退"}：确认后才提交，取消保留对话和草稿（${width}px）`, async (t) => {
  const page = await fixture(t, { width, height: 800 });
  const requests = [];
  await page.route(`**/api/conversations/*/${queued ? "cancel-queued" : "rewind"}`, (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { queued, draft: { text: "待编辑的问题", uploads: [] } } });
  });
  await page.evaluate((queued) => {
    window.S.convs.get(window.S.current).sessionId = "original-session";
    if (queued) window.send("queued", true);
    window.S.items.find((it) => it.id === (queued ? "queued" : "active")).el.id = "edit-target";
    window.ui.input.value = "尚未发送的草稿";
  }, queued);
  const button = page.locator("#edit-target").getByRole("button", { name: queued ? "撤销并编辑" : "回退到此处", exact: true });
  const dialog = page.locator(".confirm-dialog");
  const count = await page.locator(".msg-user-group").count();
  await page.locator("#edit-target").hover();
  await button.click();
  await dialog.waitFor({ state: "visible" });
  assert.match(await dialog.textContent(), queued ? /当前回复和其他排队消息会继续/ : /这条消息及后续对话会被移除/);
  assert.equal(requests.length, 0, "打开弹窗不会发送请求");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(requests.length, 0, "取消不会发送请求");
  assert.equal(await page.locator(".msg-user-group").count(), count);
  assert.equal(await page.evaluate(() => window.ui.input.value), "尚未发送的草稿");
  assert.equal(await button.isEnabled(), true, "取消后可以重新操作");

  await page.locator("#edit-target").hover();
  await button.click();
  await dialog.waitFor({ state: "visible" });
  await page.evaluate(() => { window.S.current = "web:other"; });
  await dialog.getByRole("button", { name: queued ? "撤销并编辑" : "确认回退", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(requests.length, 0, "切换对话后确认不会操作原对话");

  await page.evaluate(() => { window.S.current = "web:1"; });
  await page.locator("#edit-target").hover();
  await button.click();
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: queued ? "撤销并编辑" : "确认回退", exact: true }).click();
  await page.waitForFunction(() => !window.S.editingMessage && window.ui.input.value === "待编辑的问题");
  assert.deepEqual(requests, [{ id: queued ? "queued" : "active", sessionId: "original-session" }]);
});

test("不支持回退的引擎或无锚点历史消息不显示回退按钮，排队撤销仍保留", async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 });
  // 无 anchor/id 的更早消息不显示回退，有 id 的 active 消息显示回退
  const earlier = page.locator(".msg-user-group").filter({ hasText: "更早的消息" });
  const active = page.locator(".msg-user-group").filter({ hasText: "active" });
  assert.equal(await earlier.getByRole("button", { name: "回退到此处", exact: true }).count(), 0);
  assert.equal(await earlier.getByRole("button", { name: "复制", exact: true }).count(), 1);
  assert.equal(await active.getByRole("button", { name: "回退到此处", exact: true }).count(), 1);

  // 切换到不支持回退的引擎（如 AGY）：已发消息不显示回退，排队消息保留撤销并编辑
  await page.evaluate(() => {
    window.S.convs.set(window.S.current, { ...window.S.convs.get(window.S.current), agent: "agy", canRewind: undefined });
    window.messages.addItem({ type: "user", text: "agy 历史", anchor: "a1" });
    window.send("agy-live", false);
    window.send("agy-queued", true);
  });
  for (const text of ["agy 历史", "agy-live"]) {
    const row = page.locator(".msg-user-group").filter({ hasText: text });
    assert.equal(await row.getByRole("button", { name: "回退到此处", exact: true }).count(), 0);
    assert.equal(await row.getByRole("button", { name: "复制", exact: true }).count(), 1);
  }
  const queuedRow = page.locator(".msg-user-group").filter({ hasText: "agy-queued" });
  assert.equal(await queuedRow.getByRole("button", { name: "撤销并编辑", exact: true }).count(), 1);
});

for (const width of [1280, 390]) for (const scheme of ["light", "dark"]) test(`预览布局：照片画布、Mermaid 和 chart 的全屏控件（${width}px ${scheme}）`, async (t) => {
  const page = await fixture(t, { width, height: 800 });
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  for (const type of ["image", "mermaid", "chart"]) {
    await page.evaluate(async ({ type }) => {
      if (type === "image") {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1200"><defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="#647f87"/><stop offset="1" stop-color="#dcd2bd"/></linearGradient></defs><rect width="1800" height="1200" fill="url(#s)"/><circle cx="1280" cy="290" r="100" fill="#f0dfba"/><path d="M0 1000 550 420 1100 1040 1500 550 1800 900V1200H0" fill="#435c56"/><path d="M0 1150 500 850 950 1100 1450 800 1800 1100V1200H0" fill="#293d3b"/></svg>';
        const button = document.createElement("button");
        button.id = "visual-open-image";
        button.textContent = "查看图片";
        button.onclick = () => window.messages.openLightbox('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), "秋日漫游 · 2025.11.07", "/api/file?path=/tmp/landscape.svg&download=1");
        window.ui.msgInner.append(button);
        return;
      }
      const { renderMarkdown } = await import("/lib/markdown.js");
      const source = type === "mermaid" ? 'flowchart TD\n A[需求确认] --> B[方案设计]\n B --> C{设计评审}\n C -->|通过| D[开发实现]\n C -->|调整| B\n D --> E[测试验证]\n E --> F[发布上线]' : JSON.stringify({ type: "line", title: "每月访问趋势", x: ["六月", "七月", "八月", "九月", "十月", "十一月"], series: [{ name: "访问量", data: [120, 190, 165, 260, 280, 360] }, { name: "独立访客", data: [80, 125, 100, 170, 200, 240] }], unit: "次" });
      const box = renderMarkdown('```' + type + '\n' + source + '\n```');
      box.id = "visual-" + type;
      window.ui.msgInner.append(box);
    }, { type });
    if (type === "image") await page.locator("#visual-open-image").click();
    else {
      const expand = page.locator(`#visual-${type}`).getByRole("button", { name: "放大查看" });
      await expand.scrollIntoViewIfNeeded();
      await expand.click();
    }
    const viewer = page.getByRole("dialog");
    await page.waitForFunction(() => document.querySelector(".diagram-stage img")?.style.width);
    const dialog = await viewer.boundingBox(), stage = await viewer.locator(".diagram-stage").boundingBox();
    const toolbar = type === "image" ? await viewer.locator(".photo-bar").boundingBox() : await viewer.getByRole("toolbar", { name: "缩放控制" }).boundingBox();
    const close = viewer.getByRole("button", { name: /关闭.*预览/ });
    const closeBox = await close.boundingBox();
    assert.ok(dialog.x === 0 && dialog.y === 0 && dialog.width === width && dialog.height === 800, "画布铺满窗口");
    if (type === "image") {
      assert.deepEqual(stage, dialog, "照片画布占满窗口，控件叠在画布上");
      await viewer.locator(".photo-stage").click();
      await viewer.locator(".photo-chrome").waitFor({ state: "hidden" });
      await page.keyboard.press("Space");
      await close.waitFor();
    } else assert.ok(stage.y + stage.height <= toolbar.y, "图表工具栏避开适应窗口后的画面");
    assert.ok(toolbar.x >= 0 && toolbar.x + toolbar.width <= width && toolbar.y + toolbar.height <= 800, "窄屏控件完整可见");
    if (type === "image") assert.equal(await viewer.locator(".photo-tools").isVisible(), false);
    assert.ok(closeBox.x >= 0 && closeBox.x + closeBox.width <= width && closeBox.height >= (width === 390 ? 44 : 36), "关闭按钮始终可见，触屏可点击");
    assert.equal(await viewer.locator(".diagram-viewer-controls button").count(), 4, "只保留缩小、比例、放大和适应窗口");
    assert.equal(await viewer.locator(".diagram-viewer-hint").count(), 0, "省去常驻的操作说明条");
    assert.doesNotMatch(await viewer.textContent(), /\bnull\b/, "没有相册时不显示空占位文字");
    if (type !== "image") {
      const image = await viewer.locator("img").boundingBox();
      assert.ok(Math.abs(image.width - stage.width) < 1 || Math.abs(image.height - stage.height) < 1, "矢量图默认撑满可用画布");
    }
    if (process.env.AGENT_LOFT_UI_SCREENSHOTS) await page.screenshot({ path: `/tmp/preview-${type}-${scheme}-${width}.png` });
    await close.click();
    await viewer.waitFor({ state: "detached" });
  }
});

for (const width of [1280, 390]) test(`普通图片预览：关闭、缩放、拖动、下载和失败提示（${width}px）`, async (t) => {
  const page = await fixture(t, { width, height: 800 });
  await page.route("**/api/file?*", (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1600"><rect width="2400" height="1600" fill="skyblue"/></svg>',
  }));
  await page.evaluate(() => window.messages.addItem({ type: "user", text: "图片", files: [{ kind: "image", name: "大图.svg", path: "/tmp/large.svg" }] }));
  const trigger = page.getByRole("button", { name: "大图.svg", exact: true });
  await trigger.click();
  const viewer = page.getByRole("dialog", { name: "图片预览" });
  const close = viewer.getByRole("button", { name: "关闭图片预览" });
  await page.waitForFunction(() => document.querySelector(".diagram-stage img")?.style.width);
  assert.equal(await close.isVisible(), true);
  assert.equal(await close.locator("svg").count(), 1, "关闭使用图标并保留可访问名称");
  assert.equal(await viewer.locator("strong").textContent(), "大图.svg");
  assert.ok(await viewer.evaluate((el) => el.scrollWidth <= el.clientWidth), "窄屏预览不溢出");
  const image = viewer.locator("img"), stage = viewer.locator(".diagram-stage");
  const initial = await image.boundingBox(), bounds = await stage.boundingBox();
  assert.ok(initial.width <= bounds.width + 1 && initial.height <= bounds.height + 1);
  await viewer.getByRole("button", { name: "更多操作" }).click();
  const download = new URL(await viewer.getByRole("link", { name: "下载" }).getAttribute("href"), page.url());
  assert.equal(download.searchParams.get("path"), "/tmp/large.svg");
  assert.equal(download.searchParams.get("download"), "1");
  await viewer.getByRole("button", { name: "原始大小" }).click();
  assert.equal(await viewer.locator("output").textContent(), "100%");
  await viewer.getByRole("button", { name: "放大图片" }).click();
  assert.equal(await viewer.locator("output").textContent(), "125%");
  await viewer.getByRole("button", { name: "缩小图片" }).click();
  assert.equal(await viewer.locator("output").textContent(), "100%");
  const cx = bounds.x + bounds.width / 2, cy = bounds.y + bounds.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, -150);
  await page.waitForFunction(() => document.querySelector(".diagram-scale").textContent !== "100%");
  const before = await image.boundingBox();
  await page.mouse.down();
  await page.mouse.move(cx + 30, cy + 20, { steps: 3 });
  await page.mouse.up();
  const after = await image.boundingBox();
  assert.ok(Math.abs(after.x - before.x - 30) < 1 && Math.abs(after.y - before.y - 20) < 1);
  assert.equal(await viewer.isVisible(), true, "图片操作不会误关预览");
  await viewer.getByRole("button", { name: "更多操作" }).click();
  await viewer.getByRole("button", { name: "适应窗口" }).click();
  await page.keyboard.press("Escape");
  assert.equal(await viewer.locator(".photo-tools").isVisible(), false);
  assert.ok(Math.abs((await image.boundingBox()).width - initial.width) < 1);
  await close.click();
  await viewer.waitFor({ state: "detached" });
  assert.equal(await trigger.evaluate((el) => el === document.activeElement), true);
  await trigger.click();
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });
  await page.route("**/broken-image.png", (route) => route.fulfill({ status: 404, body: "gone" }));
  await page.evaluate(() => window.messages.openLightbox("/broken-image.png", "已失效图片"));
  await viewer.getByRole("status").filter({ hasText: "图片无法加载" }).waitFor();
  assert.equal(await viewer.getByRole("link", { name: "下载" }).count(), 0);
  await close.click();
  await viewer.waitFor({ state: "detached" });
});

for (const width of [1280, 390]) test(`Mermaid 大图：点击预览、缩放、拖动、适应窗口与销毁（${width}px）`, async (t) => {
  const page = await fixture(t, { width, height: 800 });
  await page.evaluate(async () => {
    const { renderMarkdown, patchMarkdown } = await import("/lib/markdown.js");
    window.patchDiagram = (text) => patchMarkdown(window.diagramBox, text);
    window.diagramBox = renderMarkdown('```mermaid\ngraph LR\n' + Array.from({ length: 24 }, (_, i) => `N${i}[节点 ${i}] --> N${i + 1}`).join('\n') + '\n```');
    window.ui.msgInner.append(window.diagramBox);
  });
  const diagram = page.locator(".diagram.mermaid");
  await diagram.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector(".diagram-svg")?.naturalWidth > 1000);
  const expand = diagram.getByRole("button", { name: "放大查看" });
  await diagram.locator(".diagram-body").click();
  const viewer = page.getByRole("dialog", { name: "图表预览" });
  const image = viewer.locator("img");
  const stage = viewer.locator(".diagram-stage");
  await page.waitForFunction(() => document.querySelector(".diagram-stage img")?.style.width);
  await stage.dblclick();
  assert.equal(await viewer.locator("output").textContent(), "100%", "双击切换原始大小");
  await stage.dblclick();
  await viewer.getByRole("button", { name: "适应窗口" }).click();
  const initial = await image.boundingBox();
  const bounds = await stage.boundingBox();
  assert.ok(initial.width <= bounds.width + 1 && initial.height <= bounds.height + 1);
  assert.ok(await viewer.evaluate((el) => el.scrollWidth <= el.clientWidth), "窄屏工具栏不溢出");
  await viewer.getByRole("button", { name: "原始大小" }).click();
  assert.equal(await viewer.locator("output").textContent(), "100%");
  await viewer.getByRole("button", { name: "放大图表" }).click();
  assert.equal(await viewer.locator("output").textContent(), "125%");
  await viewer.getByRole("button", { name: "缩小图表" }).click();
  assert.equal(await viewer.locator("output").textContent(), "100%");
  const cx = bounds.x + bounds.width / 2, cy = bounds.y + bounds.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, -150);
  await page.waitForFunction(() => document.querySelector(".diagram-scale").textContent !== "100%");
  const before = await image.boundingBox();
  await page.mouse.down();
  await page.mouse.move(cx + 50, cy + 30, { steps: 4 });
  await page.mouse.up();
  const after = await image.boundingBox();
  assert.ok(Math.abs(after.x - before.x - 50) < 1 && Math.abs(after.y - before.y - 30) < 1);
  await viewer.getByRole("button", { name: "适应窗口" }).click();
  assert.ok(Math.abs((await image.boundingBox()).width - initial.width) < 1);
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });
  assert.equal(await expand.evaluate((el) => el === document.activeElement), true);
  await expand.click();
  await page.evaluate(() => window.patchDiagram("替换后的文字"));
  assert.equal(await viewer.count(), 0, "重画消息后没有遗留弹层");
});

test("chart 大图保留矢量，触摸支持双指缩放和单指拖动", async (t) => {
  const page = await fixture(t, { width: 390, height: 800 });
  await page.evaluate(async () => {
    const { renderMarkdown } = await import("/lib/markdown.js");
    window.ui.msgInner.append(renderMarkdown('```chart\n{"type":"bar","title":"测试图表","x":["A","B"],"series":[{"data":[10,20]}]}\n```'));
  });
  const expand = page.locator(".diagram.chart").getByRole("button", { name: "放大查看" });
  await expand.scrollIntoViewIfNeeded();
  await expand.click();
  const viewer = page.getByRole("dialog", { name: "图表预览" });
  await page.waitForFunction(() => document.querySelector(".diagram-stage img")?.style.width);
  assert.match(await viewer.locator("img").getAttribute("src"), /^data:image\/svg\+xml/);
  await viewer.getByRole("button", { name: "原始大小" }).click();
  await viewer.locator(".diagram-stage").evaluate((stage) => {
    // 合成指针只验证应用的双指几何逻辑，真实鼠标捕获已由上面的拖动测试覆盖。
    stage.setPointerCapture = () => {};
    const send = (type, pointerId, clientX, clientY) => stage.dispatchEvent(new PointerEvent(type, { pointerId, clientX, clientY, pointerType: "touch", bubbles: true }));
    send("pointerdown", 1, 100, 200);
    send("pointerdown", 2, 200, 200);
    send("pointermove", 2, 250, 200);
    send("pointerup", 2, 250, 200);
    window.touchSend = send;
  });
  assert.equal(await viewer.locator("output").textContent(), "150%");
  const before = await viewer.locator("img").boundingBox();
  await page.evaluate(() => { window.touchSend("pointermove", 1, 120, 210); window.touchSend("pointercancel", 1, 120, 210); });
  const after = await viewer.locator("img").boundingBox();
  assert.ok(Math.abs(after.x - before.x - 20) < 1 && Math.abs(after.y - before.y - 10) < 1);
  await page.setViewportSize({ width: 700, height: 500 });
  await page.waitForFunction(() => document.querySelector(".diagram-scale").textContent !== "150%");
  const image = await viewer.locator("img").boundingBox(), stage = await viewer.locator(".diagram-stage").boundingBox();
  assert.ok(image.width <= stage.width + 1 && image.height <= stage.height + 1);
  await viewer.getByRole("button", { name: "关闭图表预览" }).click();
  assert.equal(await viewer.count(), 0);
});

for (const width of [1280, 390]) test(`用户消息：宽度恢复后撤下短消息的展开按钮，长消息仍可展开收起（${width}px）`, async (t) => {
  const page = await fixture(t, { width, height: 800 });
  const initial = await page.evaluate(() => {
    // 模拟首次排版时消息区域还很窄，随后恢复正常宽度。
    window.ui.msgInner.style.width = "72px";
    window.shortUser = window.messages.addItem({ type: "user", text: "苹果设备推送消息的时候，不要显示服务器的图标" });
    const measured = window.shortUser.bubble.scrollHeight;
    const clamped = window.shortUser.bubble.classList.contains("clamped");
    window.ui.msgInner.style.width = "";
    return { measured, clamped };
  });
  assert.ok(initial.measured > 320);
  assert.equal(initial.clamped, true);
  await page.waitForFunction(() => !window.shortUser.el.querySelector(".msg-more"), null, { timeout: 2000 });
  assert.equal(await page.evaluate(() => window.shortUser.bubble.classList.contains("clamped")), false);
  await page.evaluate(() => {
    window.longUser = window.messages.addItem({ type: "user", text: "一条确实很长的消息\n".repeat(30) });
  });
  const more = page.locator(".msg-user-group").last().locator(".msg-more");
  await more.click();
  assert.equal(await more.textContent(), "收起");
  await page.setViewportSize({ width: width + 100, height: 750 });
  await page.waitForFunction(() => !window.longUser.bubble.classList.contains("clamped"));
  assert.equal(await more.textContent(), "收起", "重排不能把用户展开的消息收回去");
  await more.click();
  assert.equal(await page.evaluate(() => window.longUser.bubble.classList.contains("clamped")), true);
});

test("Todo 顶部：多项进行中、完成计数、折叠后更新和全部完成", async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 });
  const update = (statuses) => page.evaluate((statuses) => {
    window.emit({ type: "state", busy: true });
    window.emit({ type: "todos", todos: statuses.map((status, i) => ({ content: `阶段${i + 1}`, activeForm: `做阶段${i + 1}`, status })) });
  }, statuses);
  await update(["in_progress", "in_progress", "in_progress", "pending"]);
  assert.equal(await page.locator(".todo-title").textContent(), "3 项进行中");
  assert.equal(await page.locator(".todo-title").getAttribute("title"), "做阶段1；做阶段2；做阶段3");
  assert.equal(await page.locator(".todo-count").textContent(), "0/4");
  assert.equal(await page.locator(".todo-item.in_progress").count(), 3);
  await page.locator(".todo-toggle").click();
  await update(["completed", "completed", "completed", "in_progress"]);
  assert.equal(await page.locator(".todo-title").textContent(), "做阶段4");
  assert.equal(await page.locator(".todo-count").textContent(), "3/4");
  assert.equal(await page.locator(".todo-list").count(), 0);
  await update(["completed", "completed", "completed", "completed"]);
  assert.equal(await page.locator(".todo-title").textContent(), "全部完成");
  assert.equal(await page.locator(".todo-count").textContent(), "4/4");
  await page.evaluate(() => window.emit({ type: "state", busy: false }));
  assert.equal(await page.locator(".todo-bar").isVisible(), false);
});

test("Todo 面板：新一轮清掉旧清单，排队和本轮作答保留当前进度", async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 });
  const bar = page.locator(".todo-bar");
  for (const status of ["pending", "in_progress", "completed"]) {
    await page.evaluate((status) => {
      window.emit({ type: "state", busy: true });
      window.emit({ type: "todos", todos: [{ content: "旧任务", status }] });
    }, status);
    assert.equal(await bar.isVisible(), true);
    await page.evaluate(() => {
      window.emit({ type: "result", text: "这一轮结束", at: Date.now() });
      window.emit({ type: "state", busy: false });
      window.send("新问题");
      window.emit({ type: "state", busy: true });
    });
    assert.equal(await bar.isVisible(), false, `${status} 的旧清单不能在新一轮显示`);
    assert.equal(await page.evaluate(() => window.S.todos), null);
  }
  await page.evaluate(() => {
    window.emit({ type: "todos", todos: [{ content: "当前任务", status: "in_progress" }] });
    window.emit({ type: "step", text: "正在处理当前任务" });
    window.send("排队的问题", true);
  });
  assert.equal(await bar.isVisible(), true, "排队时当前任务仍在处理");
  await page.evaluate(() => {
    window.send("本轮提问的回答");
    window.emit({ type: "queue", id: "作答", state: "started" });
  });
  assert.equal(await bar.isVisible(), true, "同一轮中的作答不清空进度");
  await page.evaluate(() => {
    window.emit({ type: "result", text: "完成", at: Date.now() });
    window.emit({ type: "queue", id: "排队的问题", state: "started" });
  });
  assert.equal(await bar.isVisible(), false, "排队消息开始新一轮时清空");
  await page.evaluate(() => {
    window.emit({ type: "todos", todos: [{ content: "排队任务", status: "in_progress" }] });
    window.emit({ type: "turn_start" });
  });
  assert.equal(await bar.isVisible(), false, "没有用户消息的轮次也清空旧面板");
  await page.evaluate(() => window.emit({ type: "todos", todos: [{ content: "新任务", status: "in_progress" }] }));
  assert.equal(await bar.isVisible(), true, "本轮更新清单后重新显示");
  assert.equal(await bar.locator(".todo-text").textContent(), "新任务");
});

test("Todo 面板：重开会话只恢复最后一轮，实时回放恢复本轮更新", async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 });
  const oldTodos = [{ content: "旧任务", status: "in_progress" }];
  const newTodos = [{ content: "新任务", status: "pending" }];
  const messages = [
    { role: "user", text: "旧问题" },
    { role: "assistant", text: "旧回复", todos: oldTodos },
    { role: "user", text: "新问题" },
    { role: "assistant", text: "新回复没有清单" },
  ];
  const history = { info: conv, allowedAgents: [], messages, live: [], pending: [], seq: 100 };
  await page.route("**/api/conversations/*/history?limit=40", (route) => route.fulfill({ json: history }));
  const reopen = () => page.evaluate(() => window.messages.openConversation("web:1"));
  const bar = page.locator(".todo-bar");
  await reopen();
  assert.equal(await bar.isVisible(), false, "不能越过最后一条用户消息恢复旧清单");
  messages.push({ role: "assistant", text: "开始新任务", todos: newTodos, segment: true });
  messages.push({ role: "assistant", text: "同一轮的后半段" });
  await reopen();
  assert.equal(await bar.locator(".todo-text").textContent(), "新任务");
  assert.equal(await bar.isVisible(), true, "同一轮分段的回复保留最新清单");
  messages.push({ role: "assistant", text: "清空清单", todos: [] });
  await reopen();
  assert.equal(await bar.isVisible(), false);
  messages.pop();
  history.info = { ...conv, busy: true };
  history.live = [
    { key: conv.key, seq: 1, ts: Date.now(), ev: { type: "user", text: "正在处理的问题" } },
    { key: conv.key, seq: 2, ts: Date.now(), ev: { type: "turn_start" } },
  ];
  await reopen();
  assert.equal(await bar.isVisible(), false, "进行中但没有更新清单时保持隐藏");
  history.live.push({ key: conv.key, seq: 3, ts: Date.now(), ev: { type: "todos", todos: newTodos } });
  await reopen();
  assert.equal(await bar.isVisible(), true);
  assert.equal(await bar.locator(".todo-text").textContent(), "新任务");
});

for (const width of [1280, 390]) test(`闲置提示：打开历史后显示，点击继续或发送消息后撤下（${width}px）`, async (t) => {
  const page = await fixture(t, { width, height: 800 });
  const expired = { ...conv, sessionId: "old-context", idleExpired: true };
  let continued = false;
  let fail = true;
  await page.route("**/api/conversations/*/history?limit=40", (route) => route.fulfill({ json: {
    info: { ...expired, idleExpired: !continued }, allowedAgents: [],
    messages: [{ role: "user", text: "旧任务" }, { role: "assistant", text: "旧回复" }],
    live: [], pending: [], seq: 10,
  } }));
  await page.route("**/api/conversations/*/continue", async (route) => {
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(route.request().postDataJSON(), { agent: "claude", sessionId: "old-context" });
    if (fail) return route.fulfill({ status: 500, json: { error: "暂时无法继续" } });
    continued = true;
    return route.fulfill({ json: { ...expired, idleExpired: false, activeAt: Date.now() } });
  });
  await page.evaluate(() => window.messages.openConversation("web:1"));
  const notice = page.locator(".idle-session-notice");
  assert.equal(await notice.textContent(), "当前会话闲置太久，直接发送消息将开启新会话，也可以继续当前会话");
  assert.equal(await page.evaluate(() => window.ui.msgInner.lastElementChild.classList.contains("idle-session-notice")), true);
  const button = notice.getByRole("button", { name: "继续当前会话", exact: true });
  assert.match(await button.evaluate((el) => getComputedStyle(el).textDecorationLine), /underline/);
  await button.click();
  await page.getByText("暂时无法继续", { exact: true }).waitFor();
  assert.equal(await button.isEnabled(), true, "失败后能重试");
  fail = false;
  await button.click();
  await notice.waitFor({ state: "detached" });
  assert.equal(await page.getByText("旧回复", { exact: true }).count(), 1, "续接不清空历史");
  await page.evaluate(() => window.messages.openConversation("web:1"));
  assert.equal(await notice.count(), 0, "再次打开已续期的会话不提示");
  continued = false;
  await page.evaluate(() => window.messages.openConversation("web:1"));
  assert.equal(await notice.count(), 1);
  await page.evaluate(() => window.messages.renderIdleNotice({ ...window.S.convs.get("web:1"), idleExpired: false }));
  assert.equal(await notice.count(), 0, "其他页面续期时同步撤下提示");
  await page.evaluate(() => window.messages.openConversation("web:1"));
  await page.evaluate(() => window.send("直接发送"));
  assert.equal(await notice.count(), 0, "发送消息后撤下旧提示");
});

test("OpenUI ImageGallery：流式占位、列数生效、灯箱原地替换关闭、会话重绑与远程路径拦截", async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 });
  const requested = [];
  await page.route("**/api/conversations/*/file?*", (route) => {
    const url = new URL(route.request().url());
    requested.push(url.pathname + url.search);
    if (url.searchParams.get("path") === "/tmp/preview.jpg") return route.fulfill({ status: 404, body: "gone" });
    return route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=", "base64") });
  });
  await page.evaluate(async () => {
    const { renderMarkdown, patchMarkdown } = await import("/lib/markdown.js");
    const { linkReplyFiles } = await import("/views/file-preview.js");
    window.patchGallery = (text, live = false, convKey) =>
      patchMarkdown(window.galleryBox, text, { live, enhance: (box, opts) => linkReplyFiles(box, { ...opts, convKey }) });
    window.galleryBox = renderMarkdown('```openui\nroot = ImageGallery([{src: "/tmp/thumb.webp"', { live: true, enhance: linkReplyFiles });
    window.ui.msgInner.append(window.galleryBox);
  });
  await page.locator(".oui-media-wait, .oui-wait").first().waitFor();
  assert.equal(await page.locator(".oui-gallery-tile img").count(), 0);
  await page.evaluate(() => window.patchGallery(
    '```openui\nroot = ImageGallery([{src: "/tmp/thumb.webp", preview: "/tmp/preview.jpg", title: "照片"}], "<img src=x onerror=\\"alert(1)\\">")\n```',
  ));
  await page.locator(".oui-gallery-tile img").first().waitFor();
  assert.equal(await page.locator(".openui-host .oui-footer").isHidden(), true, "OpenUI 渲染完成后不再显示源码按钮或底部栏");
  assert.equal(await page.locator(".openui-host").getByRole("button", { name: "源码" }).count(), 0);
  assert.equal(await page.locator(".oui-gallery-tile img").count(), 1);
  assert.equal(await page.locator(".oui-gallery-grid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length), 1, "单张图集为 1 列");
  assert.equal(await page.locator(".oui-gallery-title img").count(), 0, "标题作为纯文字显示");
  await page.locator(".oui-gallery-tile").first().click();
  await page.waitForFunction(() => document.querySelector(".photo-status")?.textContent === "预览不可用，显示缩略图");
  assert.equal(new URL(await page.locator(".photo-stage img").getAttribute("src"), page.url()).searchParams.get("path"), "/tmp/thumb.webp");
  const tools = page.getByRole("button", { name: "更多操作" });
  await tools.click();
  assert.equal(new URL(await page.getByRole("link", { name: "下载", exact: true }).getAttribute("href"), page.url()).searchParams.get("path"), "/tmp/thumb.webp");
  // 原地替换为图集 B 时关闭旧灯箱，并校验指定 2 列与 4 列实际生效
  await page.evaluate(() => window.patchGallery('```openui\nroot = ImageGallery(["/tmp/b1.png", "/tmp/b2.png", "/tmp/b3.png", "/tmp/b4.png"], "四列", 4)\n```'));
  await page.waitForFunction(() => document.querySelectorAll(".oui-gallery-tile").length === 4);
  assert.equal(await page.locator(".photo-viewer").count(), 0, "原地替换图集后关闭旧灯箱");
  assert.equal(await page.locator(".oui-gallery-grid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length), 4, "显式 4 列生效");
  // 同 DOM 相同正文切换 convKey，图片绑定更新为新会话
  const sameText = '```openui\nroot = ImageGallery(["/tmp/b1.png", "/tmp/b2.png", "/tmp/b3.png", "/tmp/b4.png"], "四列", 4)\n```';
  await page.evaluate((t) => window.patchGallery(t, false, "web:2"), sameText);
  await page.waitForFunction(() => document.querySelector(".oui-gallery-tile img")?.getAttribute("src")?.includes("web%3A2"));
  // 正文与 convKey 同时变化时，同步渲染直接使用新会话，不再用旧会话请求新图片
  requested.length = 0;
  await page.evaluate(() => window.patchGallery('```openui\nroot = ImageGallery(["/tmp/c1.png", "/tmp/c2.png"], "两列", 2)\n```', false, "web:3"));
  await page.waitForFunction(() => document.querySelector(".oui-gallery-tile img")?.getAttribute("src")?.includes("web%3A3"));
  assert.equal(await page.locator(".oui-gallery-grid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length), 2, "显式 2 列生效");
  assert.equal(requested.some((u) => u.includes("web%3A2") && u.includes("c1.png")), false, "不以旧会话请求新图集");
  await page.evaluate(() => window.patchGallery("改为普通文字"));
  assert.equal(await page.locator(".photo-viewer").count(), 0);
  await page.evaluate(() => window.patchGallery('```openui\nroot = ImageGallery(["https://remote.example/photo.jpg"])\n```'));
  await page.locator(".oui-media-error").waitFor();
  assert.equal(await page.locator(".oui-gallery-tile").count(), 0);
  assert.equal(await page.locator(".oui-media-error").textContent(), "图片需要使用已下载的本地绝对路径");
  await page.evaluate(() => window.patchGallery('```openui\nroot = ImageGallery([])\n```'));
  await page.locator(".oui-media-empty").waitFor();
  assert.equal(await page.locator(".oui-media-empty").textContent(), "没有图片");
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`${viewport.width}px：OpenUI 多列缩略图网格、折叠展开与全屏翻页、跳转、缩放及焦点恢复`, async (t) => {
    const page = await fixture(t, viewport);
    const previews = new Set();
    await page.route("**/api/conversations/*/file?*", (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (path.startsWith("/tmp/preview")) previews.add(path);
      const colors = ["#718da3", "#748e72", "#cf966f"];
      const color = colors[Number(path.match(/\d+/)[0]) % colors.length];
      return route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1200"><rect width="100%" height="100%" fill="${color}"/></svg>` });
    });
    await page.evaluate(() => {
      const items = Array.from({ length: 29 }, (_, i) => ({
        src: `/tmp/thumb-${i}.webp`, preview: `/tmp/preview-${i}.jpg`, title: `照片 ${i + 1}`,
      }));
      window.galleryItem = window.messages.addItem({
        type: "ai", steps: [],
        committed: `\`\`\`openui\nroot = ImageGallery(${JSON.stringify(items)}, "旅行相片", 3, 120)\n\`\`\``,
        partial: "", done: true,
      });
    });
    const gallery = page.locator(".oui-gallery");
    await gallery.waitFor();
    await gallery.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll(".oui-gallery-tile img")];
      return imgs.length === 12 && imgs.every((img) => img.naturalWidth);
    });
    assert.equal(await gallery.locator(".oui-gallery-tile").count(), 12);
    assert.equal(await gallery.locator(".oui-gallery-more").textContent(), "+17");
    assert.equal(await gallery.locator(".oui-gallery-count").textContent(), "已载入 29 / 共 120 张");
    assert.equal(previews.size, 0, "打开前只取缩略图");
    await gallery.locator(".oui-gallery-toggle").click();
    assert.equal(await gallery.locator(".oui-gallery-tile").count(), 29);
    await gallery.locator(".oui-gallery-toggle").click();
    assert.equal(await gallery.locator(".oui-gallery-tile").count(), 12);
    const firstTile = gallery.locator(".oui-gallery-tile").first();
    await firstTile.click();
    const viewer = page.getByRole("dialog", { name: "照片预览" });
    const count = viewer.locator(".photo-count");
    const stage = viewer.locator(".photo-stage");
    await page.waitForFunction(() => document.querySelector(".photo-stage img")?.naturalWidth);
    assert.equal(await count.textContent(), "1 / 29");
    assert.equal(await viewer.getByRole("button", { name: "上一张照片" }).isDisabled(), true);
    await page.keyboard.press("End");
    assert.equal(await count.textContent(), "29 / 29");
    await viewer.getByRole("combobox", { name: "跳至照片" }).selectOption({ index: 12 });
    assert.equal(await count.textContent(), "13 / 29");
    const box = await stage.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.waitForFunction(() => document.querySelector(".photo-stage img").style.visibility === "");
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - 100, y }] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await touch.detach();
    assert.equal(await count.textContent(), "14 / 29");
    await page.waitForFunction(() => document.querySelector(".photo-stage img").style.visibility === "");
    await viewer.getByRole("button", { name: "更多操作" }).click();
    await viewer.getByRole("button", { name: "原始大小" }).click();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 100, y);
    await page.mouse.up();
    assert.equal(await count.textContent(), "14 / 29", "放大后拖动不翻页");
    await stage.click();
    await viewer.locator(".photo-chrome").waitFor({ state: "hidden" });
    await stage.click();
    await viewer.locator(".photo-chrome").waitFor({ state: "visible" });
    await viewer.getByRole("button", { name: "关闭照片预览" }).click();
    await viewer.waitFor({ state: "detached" });
    assert.equal(await firstTile.evaluate((el) => document.activeElement === el), true);
    await page.evaluate(() => { window.galleryItem.committed += "\n\n后续文字"; window.messages.updateItem(window.galleryItem); });
    await page.getByText("后续文字").waitFor();
    await gallery.locator(".oui-gallery-tile").nth(2).click();
    assert.equal(await count.textContent(), "3 / 29", "再次点击第 3 张可直接从第 3 张开始查看");
  });

  test(`${viewport.width}px：排队保持当前轮定位，回复继续跟随，开始下一轮才切换`, async (t) => {
    const page = await fixture(t, viewport);
    assert.ok(Math.abs(await page.evaluate(() => window.position("active"))) < 3);
    await page.evaluate(() => {
      for (let i = 0; i < 15; i++) window.send(`queued-${i}`, true);
    });
    await page.waitForTimeout(600);
    assert.ok(Math.abs(await page.evaluate(() => window.position("active"))) < 3, "队列超过一屏也保留当前用户消息在顶部");
    assert.equal(await page.evaluate(() => window.S.pinNext), false, "排队回显应消费本次发送的定位标记");

    await page.evaluate(() => window.emit({ type: "delta", text: "\n\n回复继续输出" }));
    await page.waitForTimeout(100);
    assert.ok(Math.abs(await page.evaluate(() => window.position("active"))) < 3);
    await page.setViewportSize({ ...viewport, height: viewport.height - 100 });
    await page.waitForTimeout(100);
    assert.ok(Math.abs(await page.evaluate(() => window.position("active"))) < 3, "输入区或窗口变高时仍保留当前轮定位");

    await page.evaluate(() => window.emit({ type: "delta", text: "\n\n较长的回复继续输出。".repeat(60) }));
    await page.waitForTimeout(150);
    const replyBottom = await page.evaluate(() => window.S.turnAi.el.getBoundingClientRect().bottom - window.ui.messages.getBoundingClientRect().bottom);
    assert.ok(replyBottom <= 1 && replyBottom >= -45, "长回复跟随到回复末尾，不跟到排队消息末尾");

    await page.evaluate(() => {
      window.emit({ type: "result", text: "完成" });
      window.emit({ type: "queue", id: "queued-0", state: "started" });
    });
    await page.waitForTimeout(600);
    assert.ok(Math.abs(await page.evaluate(() => window.position("queued-0"))) < 3, "轮到排队消息时才定位到它");
    await page.evaluate(() => {
      window.messages.userScrolled();
      window.ui.messages.scrollTop = 0;
      window.send("queued-manual", true);
      window.emit({ type: "result", text: "完成" });
      window.emit({ type: "queue", id: "queued-1", state: "started" });
    });
    await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => window.ui.follow), false);
    assert.equal(await page.evaluate(() => window.ui.messages.scrollTop), 0, "手动翻阅时，排队和开始回复都不抢滚动位置");
  });
}

test("输入框权限用盾牌颜色区分，计划模式和选中项使用亮暗主题", async (t) => {
  const page = await fixture(t, { width: 390, height: 850 });
  const info = { ...conv, agent: "codex", permission: "edit", permissionMax: "full" };
  await page.emulateMedia({ colorScheme: "light" });
  await page.route("**/api/conversations/*/action", (route) => {
    const { action, value } = route.request().postDataJSON();
    if (action === "permission") info.permission = value;
    if (action === "plan") info.plan = value === "on";
    return route.fulfill({ json: { info } });
  });
  await page.evaluate(async (info) => {
    window.S.convs.set(info.key, info);
    (await import("/views/topbar.js")).renderContext();
  }, info);

  const trigger = page.locator(".perm-pill");
  const pop = page.locator(".perm-pop");
  const switchPlan = pop.getByRole("switch", { name: /计划模式/ });
  const shield = trigger.locator(".perm-mark > :first-child svg");
  const shieldColor = () => shield.evaluate((el) => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = getComputedStyle(el).color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  });
  assert.equal(await trigger.textContent(), "");
  assert.equal(await trigger.locator("svg").count(), 1);
  assert.equal(await shield.evaluate((el) => getComputedStyle(el).width), "18px");
  assert.equal(await trigger.getAttribute("aria-label"), "权限：自动改文件");
  const [grayR, grayG, grayB] = await shieldColor();
  assert.equal(grayR, grayG);
  assert.equal(grayG, grayB);

  await trigger.press("Enter");
  const selected = pop.getByRole("button", { name: /自动改文件/, pressed: true });
  assert.equal(await selected.evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached" });
  assert.equal(await trigger.evaluate((el) => el === document.activeElement), true);

  await trigger.click();
  await pop.getByRole("button", { name: /逐次询问/ }).click();
  await page.getByRole("button", { name: "权限：逐次询问", exact: true }).waitFor();
  const [askR, askG, askB] = await shieldColor();
  assert.ok(askG > askR && askG > askB);

  await trigger.click();
  await pop.getByRole("button", { name: /完全允许/ }).click();
  await page.locator(".confirm-dialog").getByRole("button", { name: "完全允许" }).click();
  await page.getByRole("button", { name: "权限：完全允许", exact: true }).waitFor();
  const [fullR, fullG, fullB] = await shieldColor();
  assert.ok(fullR > fullG && fullR > fullB);

  await trigger.click();
  await switchPlan.click();
  await page.getByRole("button", { name: "权限：完全允许，计划模式已开启", exact: true }).waitFor();
  assert.equal(await trigger.textContent(), "");
  assert.equal(await trigger.locator(".perm-plan-mark svg").isVisible(), true);
  assert.deepEqual(await shieldColor(), [fullR, fullG, fullB]);
  await trigger.click();
  assert.equal(await switchPlan.getAttribute("aria-checked"), "true");
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.waitForFunction(() => {
      const track = document.querySelector(".perm-pop .perm-plan .slider");
      return getComputedStyle(track).backgroundColor === getComputedStyle(document.body).color;
    });
    const active = await pop.evaluate((el) => {
      const body = getComputedStyle(document.body);
      const track = el.querySelector(".perm-plan .slider");
      return {
        check: getComputedStyle(el.querySelector("[aria-pressed=true] .check svg")).color,
        track: getComputedStyle(track).backgroundColor,
        knob: getComputedStyle(track, "::before").backgroundColor,
        foreground: body.color,
        background: body.backgroundColor,
      };
    });
    assert.equal(active.check, active.foreground);
    assert.equal(active.track, active.foreground);
    assert.equal(active.knob, active.background);
  }
  await switchPlan.click();
  await page.getByRole("button", { name: "权限：完全允许", exact: true }).waitFor();
  assert.equal(await trigger.locator(".perm-plan-mark").count(), 0);
});

test("Codex 对话按模型显示快速开关和倍率，开关状态来自服务端", async (t) => {
  const page = await fixture(t, { width: 390, height: 850 });
  const info = { ...conv, agent: "codex", model: "sol", effort: "high" };
  const models = [
    { id: "sol", label: "Sol", fastMode: { description: "1.5x speed, increased usage" }, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
    { id: "basic", label: "Basic" },
    ...Array.from({ length: 24 }, (_, i) => ({ id: `model-${i}`, label: `Model ${i}` })),
  ];
  await page.route("**/api/agents/codex/models", (route) => route.fulfill({ json: { models } }));
  await page.route("**/api/conversations/*/models", (route) => route.fulfill({ json: {
    models, current: info.model, currentEffort: info.effort, effortSupported: true, fastModel: info.fastModel,
  } }));
  const effortsSaved = [];
  await page.route("**/api/conversations/*/action", (route) => {
    const { action, value } = route.request().postDataJSON();
    if (action === "model") info.model = value;
    if (action === "effort") { info.effort = value; effortsSaved.push(value); }
    if (action !== "effort") info.fastModel = action === "fastModel" && value ? value : undefined;
    return route.fulfill({ json: { info, text: "已保存" } });
  });
  await page.evaluate(async (info) => {
    window.S.convs.set(info.key, info);
    (await import("/views/topbar.js")).renderContext();
  }, info);
  const pill = page.locator(".model-pill");
  await pill.click();
  const dialog = page.getByRole("dialog", { name: "模型设置" });
  const toggle = dialog.getByRole("switch", { name: "快速模式" });
  const slider = dialog.getByRole("slider", { name: "思考程度" });
  const tooltip = dialog.locator('[role="tooltip"]');
  assert.equal(await slider.getAttribute("aria-valuetext"), "高");
  assert.equal(await tooltip.isVisible(), false);
  await toggle.hover();
  await tooltip.waitFor({ state: "visible" });
  assert.match(await tooltip.textContent(), /1.5 倍速度/);
  await toggle.click();
  await page.waitForFunction(() => document.querySelector(".picker-fast")?.getAttribute("aria-checked") === "true");

  const lane = await dialog.locator(".effort-lane").boundingBox();
  const x = lane.x, y = lane.y + lane.height / 2;
  await page.mouse.move(x + lane.width, y);
  await tooltip.waitFor({ state: "hidden" });
  await page.mouse.down();
  await page.mouse.move(x + lane.width * .32, y, { steps: 8 });
  assert.equal(await slider.getAttribute("aria-valuetext"), "中");
  const position = await slider.locator(".effort-handle").boundingBox();
  assert.ok(Math.abs(position.x - (x + lane.width * .32)) < 2, "滑块连续跟随指针");
  assert.deepEqual(effortsSaved, [], "拖动中仅预览");
  await page.mouse.move(x, y);
  await page.mouse.up();
  await page.waitForFunction(() => window.S.convs.get(window.S.current).effort === "low");
  assert.deepEqual(effortsSaved, ["low"]);
  const touch = await page.context().newCDPSession(page);
  const point = (type, at) => touch.send("Input.dispatchTouchEvent", {
    type, touchPoints: at === undefined ? [] : [{ x: at, y }],
  });
  await point("touchStart", x);
  await point("touchMove", x + lane.width);
  await point("touchCancel");
  assert.equal(await slider.getAttribute("aria-valuetext"), "低", "中断触摸还原到原档位");
  assert.deepEqual(effortsSaved, ["low"]);
  await point("touchStart", x);
  await point("touchMove", x + lane.width);
  await point("touchEnd");
  await page.waitForFunction(() => window.S.convs.get(window.S.current).effort === "high");
  assert.deepEqual(effortsSaved, ["low", "high"]);
  await touch.detach();
  await dialog.getByRole("button", { name: "恢复默认思考程度" }).click();
  await page.waitForFunction(() => window.S.convs.get(window.S.current).effort === "medium");
  await slider.focus();
  await page.keyboard.press("End");
  await page.waitForFunction(() => window.S.convs.get(window.S.current).effort === "high");
  await page.keyboard.press("Escape");
  assert.equal(await pill.evaluate((el) => el === document.activeElement), true);
  assert.equal(await pill.locator('[aria-label="快速模式已开启"]').isVisible(), true);
  await pill.click();
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  const pickModel = dialog.getByRole("button", { name: "选择模型" });
  const selectedModel = dialog.getByRole("button", { name: "Sol", exact: true });
  const dimensions = await page.waitForFunction(() => {
    const button = document.querySelector(".model-pop .picker-model-link");
    return button?.offsetWidth && [button.offsetWidth, button.offsetHeight];
  });
  const [width, height] = await dimensions.jsonValue();
  assert.ok(width >= 120 && height >= 54, `模型切换区域应覆盖推理档位和留白，实际尺寸 ${width} × ${height}`);
  for (const position of [{ x: 4, y: 4 }, { x: width - 4, y: height - 4 }]) {
    await pickModel.click({ position });
    await selectedModel.waitFor();
    await selectedModel.click();
  }
  await pickModel.press("Enter");
  await selectedModel.waitFor();
  assert.equal(await selectedModel.evaluate((el) => el === document.activeElement), true);
  await dialog.getByRole("button", { name: "Model 23", exact: true }).scrollIntoViewIfNeeded();
  const bounds = await dialog.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
  await dialog.getByRole("button", { name: "Basic", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await pill.locator(".sub").count(), 0);
  await pill.click();
  await dialog.getByRole("button", { name: "Basic", exact: true }).waitFor();
  assert.equal(await toggle.count(), 0);
  assert.equal(await slider.count(), 0);
});

test("已有会话先显示缓存，后台刷新只更新尚未操作的弹窗", async (t) => {
  const page = await fixture(t, { width: 390, height: 850 });
  const models = [{ id: "sol", efforts: ["low", "high"] }];
  const info = { ...conv, agent: "codex", model: "sol", runtimeEffort: "high" };
  await page.route("**/api/agents/codex/models", (route) => route.fulfill({ json: { models } }));
  let pending = Promise.withResolvers();
  await page.route("**/api/conversations/*/models", (route) => pending.resolve(route));
  await page.route("**/api/conversations/*/action", (route) => {
    const { action, value } = route.request().postDataJSON();
    assert.equal(action, "effort");
    return route.fulfill({ json: { info: { ...info, runtimeEffort: value } } });
  });
  await page.evaluate(async (info) => {
    window.S.convs.set(info.key, info);
    const { agentCatalog, renderContext } = await import("/views/topbar.js");
    await agentCatalog(info.agent);
    renderContext();
  }, info);
  const pill = page.locator(".model-pill");
  const slider = page.getByRole("slider", { name: "思考程度" });
  const live = { models, current: "sol", currentEffort: "low", effortSupported: true };
  await pill.click();
  const first = await pending.promise;
  assert.equal(await slider.getAttribute("aria-valuetext"), "高");
  await first.fulfill({ json: live });
  await page.waitForFunction(() => document.querySelector(".effort-slider")?.getAttribute("aria-valuetext") === "低");
  await pill.click();

  pending = Promise.withResolvers();
  await page.evaluate(async () => {
    const { openModelPicker } = await import("/views/composer-models.js");
    window.pickerRefresh = openModelPicker();
  });
  const second = await pending.promise;
  await slider.press("Home");
  await page.waitForFunction(() => window.S.convs.get(window.S.current).runtimeEffort === "low");
  await second.fulfill({ json: { ...live, currentEffort: "high" } });
  await page.evaluate(() => window.pickerRefresh);
  assert.equal(await slider.getAttribute("aria-valuetext"), "低");
});

test("草稿的快速模式应用于第一轮，下一条新对话默认关闭", async (t) => {
  const page = await fixture(t, { width: 1280, height: 850 });
  const model = { id: "sol", label: "Sol", isDefault: true, fastMode: { description: "2x speed" } };
  await page.route("**/api/agents/codex/models", (route) => route.fulfill({ json: { models: [model] } }));
  const info = { ...conv, key: "web:new", agent: "codex" };
  const actions = [];
  await page.route("**/api/conversations", (route) => route.fulfill({ json: info }));
  await page.route("**/api/conversations/*/action", (route) => {
    const action = route.request().postDataJSON();
    actions.push(action);
    return route.fulfill({ json: { info: { ...info, fastModel: action.value } } });
  });
  await page.evaluate(async () => {
    const { setDraftExpert } = await import("/views/experts.js");
    window.S.agents = [{ id: "codex", enabled: true }];
    setDraftExpert("codex");
    window.messages.newDraft();
  });
  const pill = page.locator(".model-pill");
  await pill.click();
  const toggle = page.getByRole("switch", { name: "快速模式" });
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await pill.click();
  await page.evaluate(async () => (await import("/views/composer.js")).ensureConversation());
  assert.deepEqual(actions, [{ action: "fastModel", value: "sol" }]);
  await page.evaluate(() => window.messages.newDraft());
  await pill.click();
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
});

test("普通会话、Bot 和群组回复只显示复制与更多，菜单操作对应当前回复", async (t) => {
  const page = await fixture(t, { width: 1280, height: 800 });
  const userActions = page.locator(".msg-user-group").filter({ has: page.getByText("active", { exact: true }) }).locator(".user-actions button");
  assert.deepEqual(await userActions.evaluateAll(els => els.map(el => el.getAttribute("aria-label"))), ["复制", "回退到此处"]);
  await page.route("**/api/memos/sources", route => route.fulfill({ json: [] }));
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: text => { window.copied = text; } } });
  });
  const channel = { id: "review", name: "讨论", icon: "#", bots: [], userCount: 1, botCount: 0 };
  await page.route("**/api/channels/review", route => route.fulfill({ json: { channel, pending: [], messages: [
    { id: "msg", authorKind: "bot", authorId: "bot", authorName: "助手", text: "群组回复", status: "done", createdAt: 1 },
  ] } }));
  for (const kind of ["普通会话", "Bot", "群组"]) {
    const text = kind + "回复";
    if (kind === "群组") {
      await page.evaluate(async () => (await import("/views/channels.js")).openChannel("review"));
    } else {
      await page.evaluate(({ text, kind }) => {
        Object.assign(S.convs.get(S.current), { canFork: kind === "普通会话", botId: kind === "Bot" ? "bot" : null });
        window.messages.addItem({ type: "ai", committed: text, steps: [], done: true, anchor: "a1", footer: "用时 2s" });
      }, { text, kind });
    }
    const reply = page.locator(".msg-ai").filter({ has: page.getByText(text, { exact: true }) });
    const bar = reply.locator(".ai-actions");
    await reply.hover();
    assert.deepEqual(await bar.locator("button").evaluateAll(els => els.map(el => el.title)), ["复制", "更多"]);
    await bar.getByRole("button", { name: "复制" }).click();
    assert.equal(await page.evaluate(() => window.copied), text);
    const more = bar.getByRole("button", { name: "更多" });
    await more.click();
    const menu = page.locator(".menu");
    assert.equal(await menu.locator("button > :first-child svg:visible").count(), kind === "Bot" ? 1 : 2);
    assert.equal(await menu.getByText("从这里分叉成新对话").count(), kind === "普通会话" ? 1 : 0);
    assert.equal(await menu.getByText("引用回复").count(), kind === "群组" ? 1 : 0);
    await menu.getByRole("button", { name: "保存到备忘录" }).click();
    const dialog = page.getByRole("dialog", { name: "保存到备忘录" });
    assert.equal(await dialog.locator("textarea").inputValue(), text);
    await dialog.getByRole("button", { name: "关闭" }).click();
    if (kind === "普通会话") {
      await more.press("Enter");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
      assert.equal(await more.evaluate(el => document.activeElement === el), true);
    }
  }
});

for (const width of [390, 1280]) test(`长会话按页加载并保持阅读位置（${width}px）`, async t => {
  const page = await fixture(t, { width, height: 800 });
  const records = Array.from({ length: 1200 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "消息 " + i }));
  let pages = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/conversations/*/history?limit=40*", async route => {
    const cursor = new URL(route.request().url()).searchParams.get("before");
    if (!cursor) return route.fulfill({ json: { info: conv, messages: records.slice(-40), before: "1160", live: [], pending: [], seq: 1 } });
    pages++;
    if (pages === 1) return route.fulfill({ status: 503, json: { error: "暂时无法加载" } });
    if (pages === 3) await pending;
    const end = Number(cursor);
    return route.fulfill({ json: { messages: records.slice(end - 40, end), before: String(end - 40) } });
  });
  await page.evaluate(() => window.messages.openConversation("web:1"));
  assert.equal(await page.locator(".msg-user-group,.msg-ai").count(), 40);
  await page.evaluate(() => {
    window.messages.userScrolled();
    window.ui.messages.scrollTop = 70;
  });
  const retry = page.getByRole("button", { name: "重试加载更早消息" });
  await retry.waitFor();
  const initial = await page.evaluate(() => {
    window.anchor = window.S.items[0].el;
    return window.anchor.getBoundingClientRect().top;
  });
  await retry.evaluate(btn => btn.click());
  await page.waitForFunction(() => window.S.items.length === 80);
  assert.ok(Math.abs(initial - await page.evaluate(() => window.anchor.getBoundingClientRect().top)) < 2);
  assert.equal(await page.evaluate(() => window.S.items[40].el === window.anchor), true);
  assert.equal(await page.evaluate(() => window.S.items[0].text), "消息 1120");
  assert.equal(pages, 2);
  const waiting = page.waitForRequest(req => req.url().includes("before=1120"));
  await page.evaluate(() => { window.ui.messages.scrollTop = 40; });
  await waiting;
  await page.evaluate(() => window.messages.newDraft());
  release();
  await page.waitForLoadState("networkidle");
  assert.equal(await page.evaluate(() => window.S.items.length), 0);
});

test("群组向上翻页保留回复节点并补上跨页引用", async t => {
  const page = await fixture(t, { width: 390, height: 800 });
  const channel = { id: "paged", name: "讨论", bots: [], userCount: 1, botCount: 0 };
  const records = Array.from({ length: 90 }, (_, i) => ({ id: "m" + i, seq: i + 1, authorKind: i % 2 ? "bot" : "user",
    authorName: i % 2 ? "助手" : "用户", status: "done", text: "群组消息 " + i, createdAt: i + 1 }));
  records[10].replyToId = "m0";
  await page.route("**/api/channels/paged", route => route.fulfill({ json: { channel, messages: records.slice(10), pending: [], hasMore: true } }));
  await page.route("**/api/channels/paged/messages?beforeSeq=11&limit=50", route => route.fulfill({ json: { messages: records.slice(0, 10), hasMore: false } }));
  await page.evaluate(async () => (await import("/views/channels.js")).openChannel("paged"));
  const area = page.locator(".ch-messages");
  await page.waitForFunction(() => document.querySelector(".ch-messages").scrollTop > 200);
  await area.evaluate(el => {
    window.channelAnchor = el.querySelector('[data-msg-id="m10"]');
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -200 }));
    el.scrollTop = 80;
  });
  await area.locator('[data-msg-id="m0"]').waitFor();
  assert.equal(await area.locator("[data-msg-id]").count(), 90);
  assert.equal(await area.locator(".history-more").count(), 0);
  assert.equal(await area.locator('[data-msg-id="m10"]').evaluate(el => el === window.channelAnchor), true);
  assert.equal(await area.locator('[data-msg-id="m10"] .ch-reply-quote').textContent(), "回复 用户：群组消息 0");
});

async function assertRightRuler(page, nav, area) {
  const bounds = await area.boundingBox();
  const ruler = await nav.boundingBox();
  assert.ok(Math.abs(bounds.x + bounds.width - ruler.x - ruler.width - 14) < 1, "定位尺在聊天区右沿");
  await nav.locator(".msg-nav-tick").first().hover();
  const panel = nav.locator(".msg-nav-panel");
  await panel.waitFor({ state: "visible" });
  const box = await panel.boundingBox();
  assert.ok(box.x >= bounds.x && box.x + box.width <= ruler.x, "列表向左展开");
  await panel.locator(".msg-nav-row").first().hover();
  assert.ok(await panel.isVisible(), "光标移到列表时保持展开");
  await page.mouse.move(bounds.x + 40, bounds.y + 120);
  await panel.waitFor({ state: "hidden" });
}

test("普通会话右侧快速定位尺：三条才出现，向左展开并可从列表跳转", async t => {
  const page = await fixture(t, { width: 1060, height: 800 });
  const nav = page.locator(".main > .msg-nav");
  const area = page.locator(".main > .messages");
  // fixture 已带有两条用户消息，中间有一条长回复。
  assert.equal(await nav.isHidden(), true);
  await page.evaluate(() => window.send("第三条消息"));
  await nav.locator(".msg-nav-tick").first().waitFor();
  await assertRightRuler(page, nav, area);
  await nav.locator(".msg-nav-tick").first().hover();
  await nav.locator(".msg-nav-row").first().click();
  await page.waitForFunction(() => document.querySelector(".main > .msg-nav .msg-nav-row.on")?.textContent === "更早的消息");
});

test("群组右侧快速定位尺：显示已加载用户消息、新对话轻分隔、跳转及向上翻页同步", async t => {
  const page = await fixture(t, { width: 1280, height: 800 });
  const channel = {
    id: "navch", name: "定位群组", userCount: 1, botCount: 2,
    bots: [
      { botId: "b1", name: "小D", busy: false },
      { botId: "b2", name: "Codex bot", busy: false },
    ],
  };
  const filler = "长回复内容\n\n".repeat(18);
  const initialMessages = [
    { id: "d0", seq: 10, authorKind: "system", authorName: "qijie", status: "divider", text: "已开启新对话", createdAt: 10 },
    { id: "u1", seq: 11, authorKind: "user", authorName: "qijie", status: "done", text: "第一个问题", createdAt: 11 },
    { id: "a1", seq: 12, authorKind: "bot", authorName: "小D", status: "done", text: filler, createdAt: 12 },
    { id: "u2", seq: 13, authorKind: "user", authorName: "qijie", status: "done", text: "第二个问题", createdAt: 13 },
    { id: "a2", seq: 14, authorKind: "bot", authorName: "小D", status: "done", text: filler, createdAt: 14 },
    { id: "d1", seq: 15, authorKind: "system", authorName: "qijie", status: "divider", text: "已开启新对话", createdAt: 15 },
    { id: "d2", seq: 16, authorKind: "system", authorName: "qijie", status: "divider", text: "已开启新对话", createdAt: 16 },
    { id: "u3", seq: 17, authorKind: "user", authorName: "qijie", status: "done", text: "新对话后的问题", createdAt: 17 },
    { id: "a3", seq: 18, authorKind: "bot", authorName: "小D", status: "done", text: filler, createdAt: 18 },
    { id: "d3", seq: 19, authorKind: "system", authorName: "qijie", status: "divider", text: "已开启新对话", createdAt: 19 },
  ];
  const olderMessages = [
    { id: "u0", seq: 1, authorKind: "user", authorName: "qijie", status: "done", text: "更早的问题", createdAt: 1 },
    { id: "a0", seq: 2, authorKind: "bot", authorName: "小D", status: "done", text: filler, createdAt: 2 },
  ];
  await page.route("**/api/channels/navch?topicId=main", route => route.fulfill({ json: { channel, messages: initialMessages, pending: [], hasMore: true } }));
  await page.route("**/api/channels/navch/messages?topicId=main&beforeSeq=10&limit=50", route => route.fulfill({ json: { messages: olderMessages, hasMore: false } }));
  await page.evaluate(async () => (await import("/views/channels.js")).openChannel("navch"));

  const nav = page.locator(".ch-stage > .msg-nav");
  await nav.locator(".msg-nav-tick").first().waitFor();
  assert.equal(await page.locator(".ch-target-bar").isHidden(), true, "多 Bot 群组不再显示重复的「发送给」栏");
  assert.equal(await nav.isVisible(), true);
  assert.equal(await nav.locator(".msg-nav-tick").count(), 3);
  assert.deepEqual(
    await nav.locator(".msg-nav-panel > *").evaluateAll(els => els.map(el => ({ cls: el.className, text: el.textContent }))),
    [
      { cls: "msg-nav-row", text: "第一个问题" },
      { cls: "msg-nav-row", text: "第二个问题" },
      { cls: "msg-nav-sep", text: "新对话" },
      { cls: "msg-nav-row on", text: "新对话后的问题" },
    ],
  );
  assert.equal(await nav.locator(".msg-nav-tick").nth(2).evaluate(el => el.classList.contains("has-sep")), true);

  // 点击第 1 条跳转到第一个问题附近
  const area = page.locator(".ch-messages");
  await page.waitForFunction(() => document.querySelector(".ch-messages").scrollTop > 200);
  await assertRightRuler(page, nav, area);
  const beforeJump = await area.evaluate(el => el.scrollTop);
  await nav.locator(".msg-nav-tick").first().click();
  await page.waitForFunction((prev) => {
    const scroller = document.querySelector(".ch-messages");
    const u1 = document.querySelector('[data-msg-id="u1"]');
    return scroller.scrollTop < prev - 100 && Math.abs(u1.getBoundingClientRect().top - scroller.getBoundingClientRect().top) < 120;
  }, beforeJump);

  // 向上翻页加载更早消息后，尺子同步纳入更早消息与轻分隔（u0 与 u1 之间本来有 d0 分隔线）
  await area.evaluate(el => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -200 }));
    el.scrollTop = 20;
  });
  await area.locator('[data-msg-id="u0"]').waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".ch-stage > .msg-nav .msg-nav-tick").length === 4);
  assert.equal(await nav.locator(".msg-nav-sep").count(), 2);

  // 离开群组后销毁群组尺子
  await page.evaluate(() => window.messages.newDraft());
  assert.equal(await page.locator(".ch-stage > .msg-nav").count(), 0);
});

test("390px 手机端：群组快速定位短轨道手动滚动唤出并支持键盘跳转", async t => {
  const page = await fixture(t, { width: 390, height: 844 });
  const channel = { id: "navmob", name: "手机群组", bots: [], userCount: 1, botCount: 0 };
  const filler = "移动端回复\n\n".repeat(16);
  const messages = [];
  for (let i = 1; i <= 5; i++) {
    messages.push(
      { id: `u${i}`, seq: i * 2 - 1, authorKind: "user", authorName: "qijie", status: "done", text: `手机问题 ${i}`, createdAt: i * 2 - 1 },
      { id: `a${i}`, seq: i * 2, authorKind: "bot", authorName: "小D", status: "done", text: filler, createdAt: i * 2 },
    );
  }
  await page.route("**/api/channels/navmob?topicId=main", route => route.fulfill({ json: { channel, messages, pending: [], hasMore: false } }));
  await page.evaluate(async () => (await import("/views/channels.js")).openChannel("navmob"));

  const nav = page.locator(".ch-stage > .msg-nav");
  const rail = nav.locator(".msg-nav-rail");
  await page.waitForFunction(() => document.querySelector(".ch-stage > .msg-nav .msg-nav-rail")?.getAttribute("aria-valuemax") === "5");
  await page.waitForFunction(() => document.querySelector(".ch-messages").scrollTop > 200);
  // 手动滚动唤出短轨道
  await page.locator(".ch-messages").evaluate(el => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    el.scrollTop = Math.max(0, el.scrollTop - 120);
  });
  await page.waitForFunction(() => document.querySelector(".ch-stage > .msg-nav")?.classList.contains("scrolling"));
  const railBox = await rail.boundingBox();
  assert.ok(Math.abs(390 - railBox.x - railBox.width) < 1, "手机短轨道在右边");
  await page.mouse.move(railBox.x + railBox.width - 14, railBox.y + railBox.height / 2);
  await page.mouse.down();
  const preview = nav.locator(".msg-nav-preview");
  await preview.waitFor({ state: "visible" });
  const previewBox = await preview.boundingBox();
  assert.ok(previewBox.x >= 0 && previewBox.x + previewBox.width <= railBox.x);
  await page.mouse.up();
  await rail.focus();
  await page.keyboard.press("Home");
  await page.waitForFunction(() => document.querySelector(".ch-stage > .msg-nav .msg-nav-rail")?.getAttribute("aria-valuenow") === "1");
  await page.waitForFunction(() => {
    const scroller = document.querySelector(".ch-messages");
    const u1 = document.querySelector('[data-msg-id="u1"]');
    return Math.abs(u1.getBoundingClientRect().top - scroller.getBoundingClientRect().top) < 120;
  });
});

test("回复中的连续 Markdown 图片组成相册，正文与链接保留各自的位置", async (t) => {
  const page = await fixture(t, { width: 390, height: 844 });
  await page.route("**/api/conversations/*/file?*", (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"/>',
  }));
  await page.evaluate(() => window.messages.addItem({
    type: "ai", steps: [], done: true, partial: "",
    committed: "![第一张](/tmp/a.png)\n\n![第二张](/tmp/b.png)\n![第三张](/tmp/c.png)\n\n照片说明\n\n![独立照片](/tmp/d.png)\n\n[![有链接的图片](/tmp/e.png)](https://example.org/)",
  }));
  const album = page.locator(".photo-album");
  assert.equal(await album.locator(".photo-print").count(), 3);
  await album.locator(".photo-cover").click();
  const viewer = page.getByRole("dialog");
  await viewer.getByRole("button", { name: "下一张照片" }).click();
  await viewer.getByRole("button", { name: "更多操作" }).click();
  assert.equal(new URL(await viewer.getByRole("link", { name: "下载" }).getAttribute("href"), page.url()).searchParams.get("path"), "/tmp/b.png");
  await viewer.getByRole("button", { name: "关闭照片预览" }).click();
  await page.getByRole("img", { name: "独立照片" }).click();
  await viewer.getByRole("button", { name: "关闭图片预览" }).click();
  assert.equal(await page.getByRole("link", { name: "有链接的图片" }).getAttribute("href"), "https://example.org/");
});

test("群组发送纯图片附件：多图封面不塌缩，桌面和窄屏都在气泡上方靠右显示", async t => {
  const page = await fixture(t, { width: 1280, height: 840 }, { drafts: true });
  const channel = { id: "album", name: "图片测试", bots: [], userCount: 1 };
  const names = ["first.png", "second.png"];
  const attachments = names.map(name => ({ kind: "image", name, path: `/tmp/${name}` }));
  const text = "请对比一下这两张图片";
  await page.route("**/api/channels/album", route => route.fulfill({ json: { channel, messages: [], pending: [] } }));
  await page.route("**/api/channels/album/upload?*", route => {
    const name = new URL(route.request().url()).searchParams.get("name");
    return route.fulfill({ json: { id: name, name, kind: "image" } });
  });
  await page.route("**/api/channels/album/messages", route => route.fulfill({ json: {} }));
  await page.route("**/api/file?*", route => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"/>',
  }));
  await page.evaluate(async () => (await import("/views/channels.js")).openChannel("album"));
  await page.locator(".ch-composer input[type=file]").setInputFiles(names.map(name =>
    ({ name, mimeType: "image/png", buffer: Buffer.from("image") })));
  await page.waitForFunction(() => document.querySelectorAll(".ch-composer .chip-img:not(.uploading)").length === 2);
  await page.locator(".ch-composer textarea").fill(text);
  const posted = page.waitForRequest("**/api/channels/album/messages");
  await page.locator(".ch-composer .send-btn").click();
  assert.deepEqual((await posted).postDataJSON().uploads, names);
  await page.evaluate(async message => (await import("/views/channels.js")).onChannelWsEvent({
    t: "ch-msg", channelId: "album", message,
  }), { id: "mine", seq: 1, authorKind: "user", authorId: "u1", authorName: "我",
    status: "completed", createdAt: Date.now(), text, attachments });
  const group = page.locator('.ch-msg-user[data-msg-id="mine"]');
  const cover = group.locator(".photo-cover");
  await cover.waitFor({ state: "attached" });
  assert.equal(await cover.locator(".photo-print").count(), 2);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 840 });
    const bounds = await group.evaluate(el => {
      const card = el.querySelector(".photo-cover").getBoundingClientRect();
      const bubble = el.querySelector(".msg-user").getBoundingClientRect();
      return { width: card.width, height: card.height, max: el.clientWidth * 0.85,
        offset: card.right - bubble.right, gap: bubble.top - card.bottom };
    });
    assert.ok(Math.abs(bounds.width - Math.min(bounds.max, 354)) < 1, `${width}px 屏幕相册宽度 ${bounds.width}`);
    assert.ok(bounds.height > 100 && Math.abs(bounds.offset) < 1 && bounds.gap >= 0);
  }
  await cover.click();
  assert.equal(await page.locator(".photo-count").textContent(), "1 / 2");
});

test("多图附件堆叠，打开后能切换并下载当前图片", async (t) => {
  const page = await fixture(t, { width: 390, height: 844 });
  await page.route("**/api/file?*", (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="600"/>',
  }));
  await page.evaluate(() => window.messages.addItem({
    type: "user", text: "附件",
    files: [...["一", "二", "三"].map((name) => ({ kind: "image", name, path: `/tmp/${name}.png` })),
      { kind: "file", name: "说明.txt", path: "/tmp/说明.txt" }],
  }));
  assert.equal(await page.locator(".msg-atts .att-file").count(), 1);
  const cover = page.locator(".msg-atts .photo-cover");
  assert.equal(await cover.locator(".photo-print").count(), 3);
  await cover.click();
  const viewer = page.getByRole("dialog");
  assert.equal(await viewer.locator(".photo-count").textContent(), "1 / 3");
  await viewer.getByRole("button", { name: "下一张照片" }).click();
  await viewer.getByRole("button", { name: "更多操作" }).click();
  assert.equal(new URL(await viewer.getByRole("link", { name: "下载" }).getAttribute("href"), page.url()).searchParams.get("path"), "/tmp/二.png");
});

async function selectMessageText(locator, end) {
  await locator.evaluate((el, end) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    if (end) range.setEnd(el.firstChild, end);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }, end);
}

async function selectionFixture(t, touch = false) {
  const page = await fixture(t, { width: touch ? 390 : 1280, height: 800 }, { drafts: true, touch });
  page.setDefaultTimeout(6000);
  await page.evaluate(() => {
    window.messages.addItem({ type: "ai", committed: "选择这段回复内容", steps: [], done: true });
  });
  return { page, message: page.locator(".msg-ai .md p"), bar: page.locator(".selection-actions") };
}

test("划词操作：拖选停顿时不显示，松开后可复制或引用，单击取消不闪现", async t => {
  const { page, message, bar } = await selectionFixture(t);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: text => { window.copied = text; } } });
  });
  const { x, y, width, height } = await message.boundingBox();
  const mid = y + height / 2;
  async function drag() {
    await page.mouse.move(x + 1, mid);
    await page.mouse.down();
    await page.mouse.move(x + 80, mid, { steps: 5 });
    const selected = await page.evaluate(() => getSelection().toString());
    assert.ok(selected.length > 1);
    await page.waitForTimeout(250);
    assert.equal(await bar.count(), 0);
    await page.mouse.up();
    await bar.waitFor();
    return selected;
  }
  const copied = await drag();
  await bar.getByText("复制").click();
  assert.equal(await page.evaluate(() => window.copied), copied);

  await message.dblclick({ position: { x: 10, y: height / 2 } });
  await bar.waitFor();
  await page.evaluate(() => {
    // 记录短暂插入后又被移除的菜单。
    window.barAdded = false;
    new MutationObserver(records => {
      if (records.some(r => [...r.addedNodes].some(n => n.matches?.(".selection-actions")))) window.barAdded = true;
    }).observe(document.body, { childList: true });
  });
  await page.mouse.click(x + width - 10, mid);
  await page.waitForTimeout(250);
  assert.ok(await page.evaluate(() => getSelection().isCollapsed && !window.barAdded));
  assert.equal(await bar.count(), 0);

  const quoted = await drag();
  await bar.getByText("引用").click();
  assert.ok((await page.locator(".ch-reply-bar-text:visible").textContent()).endsWith(quoted));
});

test("划词操作：按住 Shift 扩选时隐藏，松开后显示", async t => {
  const { page, message, bar } = await selectionFixture(t);
  await selectMessageText(message, 2);
  await bar.waitFor();
  await page.keyboard.down("Shift");
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.evaluate(() => getSelection().toString()), "选择这");
  await page.waitForTimeout(250);
  assert.equal(await bar.count(), 0);
  await page.keyboard.up("Shift");
  await bar.waitFor();
});

test("划词操作：失焦后不再等待丢失的指针和 Shift 释放事件", async t => {
  const { page, message, bar } = await selectionFixture(t);
  await message.dispatchEvent("pointerdown", { pointerType: "pen", pointerId: 7 });
  await message.dispatchEvent("keydown", { key: "Shift", code: "ShiftLeft" });
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await message.click({ clickCount: 3, position: { x: 10, y: 10 } });
  assert.equal(await page.evaluate(() => getSelection().toString().trim()), "选择这段回复内容");
  await bar.waitFor();
});

test("划词操作：跨两条回复的选区不显示菜单", async t => {
  const { page, bar } = await selectionFixture(t);
  await page.evaluate(() => {
    window.messages.addItem({ type: "ai", committed: "第二条回复", steps: [], done: true });
    const [first, second] = document.querySelectorAll(".msg-ai .md p");
    getSelection().setBaseAndExtent(first.firstChild, 0, second.firstChild, 2);
  });
  assert.match(await page.evaluate(() => getSelection().toString()), /第二/);
  await page.waitForTimeout(250);
  assert.equal(await bar.count(), 0);
});

test("划词操作：触摸全部结束且选区稳定后才显示（390px）", async t => {
  const { page, message, bar } = await selectionFixture(t, true);
  const touch = (type, count) => message.evaluate((el, { type, count }) => {
    const touches = Array.from({ length: count }, (_, identifier) => new Touch({ identifier, target: el }));
    el.dispatchEvent(new TouchEvent(type, { bubbles: true, touches }));
  }, { type, count });
  await message.dispatchEvent("pointerdown", { pointerType: "touch", pointerId: 1 });
  await touch("touchstart", 2);
  await message.dispatchEvent("pointercancel", { pointerType: "touch", pointerId: 1 });
  await selectMessageText(message, 2);
  await touch("touchend", 1);
  await page.waitForTimeout(350);
  assert.equal(await bar.count(), 0);
  await touch("touchcancel", 0);
  await bar.waitFor();
  // 系统选区手柄可能只派发 selectionchange。
  await selectMessageText(message, 3);
  await page.waitForTimeout(180);
  assert.equal(await bar.count(), 0);
  await selectMessageText(message, 4);
  await bar.getByText("引用").tap();
  assert.ok((await page.locator(".ch-reply-bar-text:visible").textContent()).endsWith("选择这段"));
});

for (const width of [1280, 390]) test(`划词操作：清理代码、追问、保留草稿并转入对话（${width}px）`, async t => {
  const page = await fixture(t, { width, height: 800 }, { drafts: true, touch: width === 390 });
  page.setDefaultTimeout(6000);
  await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light", reducedMotion: "reduce" });
  const requests = [];
  await page.route("**/api/quick-ask", route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ contentType: "text/event-stream", body:
      'event: delta\ndata: {"delta":"这是"}\n\nevent: done\ndata: {"text":"这是 **回答**","by":"测试引擎"}\n\n' });
  });
  await page.evaluate(async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: text => { window.copied = text; } } });
    const { WS } = await import("/lib/ws.js");
    WS.request = async data => { window.sent = data; return {}; };
    window.messages.addItem({ type: "ai", committed: "示例代码\n\n```js\n  const a = 1;\n```", steps: [], done: true });
  });
  const main = page.locator(".composer textarea");
  const bar = page.locator(".selection-actions");
  const code = page.locator(".msg-ai pre");
  await main.fill("原有草稿");
  await selectMessageText(code);
  await bar.waitFor();
  const rect = await bar.boundingBox();
  assert.ok(rect.x >= 8 && rect.x + rect.width <= width - 8);
  await bar.getByText("复制").click();
  assert.equal((await page.evaluate(() => window.copied)).trimEnd(), "  const a = 1;");
  await selectMessageText(code);
  await bar.getByText("快速提问").click();
  const card = page.locator(".quick-ask");
  assert.equal(await card.locator(".quick-chips button").count(), 3);
  const box = await card.boundingBox();
  if (width === 390) {
    assert.equal(box.width, width);
    assert.equal(box.y + box.height, 800);
    assert.ok(await bar.count() === 0);
  } else assert.equal(box.width, 400);
  await card.getByText("解释这段代码").click();
  await card.locator("strong").waitFor();
  assert.equal(requests[0].convKey, "web:1");
  assert.doesNotMatch(requests[0].surroundingText, /复制/);
  await page.mouse.click(4, 4);
  assert.ok(await card.isVisible());
  await card.locator("textarea").fill("能举例吗");
  await card.locator("textarea").press("Enter");
  await card.locator("strong").nth(1).waitFor();
  assert.equal(requests[1].history.length, 2);
  await card.getByText("转入当前对话").last().click();
  assert.equal(await main.inputValue(), "原有草稿\n能举例吗");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".ch-reply-bar:visible").count(), 0);
  await selectMessageText(code);
  await bar.getByText("引用").click();
  await page.locator(".composer .send-btn:visible").click();
  await page.waitForFunction(() => window.sent);
  assert.match(await page.evaluate(() => window.sent.text), /^> 【引用】.*\n>   const a = 1;[\s\S]*原有草稿\n能举例吗$/);
  await page.evaluate(() => window.messages.addItem({ type: "user", text: window.sent.text }));
  assert.match(await page.locator(".msg-quote").textContent(), /const a/);
  assert.equal(await page.locator(".msg-user").textContent(), "原有草稿\n能举例吗");
});

for (const width of [1280, 390]) test(`群组划词引用：定位源消息、恢复局部引用并携带原消息 ID（${width}px）`, async t => {
  const page = await fixture(t, { width, height: 800 }, { drafts: true, touch: width === 390 });
  page.setDefaultTimeout(6000);
  const channel = { id: "review", name: "讨论", bots: [], userCount: 1, botCount: 0 };
  await page.route("**/api/channels/review", route => route.fulfill({ json: { channel, pending: [], messages: [
    { id: "src", authorKind: "bot", authorId: "bot", authorName: "助手", text: "群组回复", status: "done", createdAt: 1 },
    { id: "ref", authorKind: "user", authorName: "小王", text: "展开说说", replyToId: "src", quoteText: "回复", status: "done", createdAt: 2 },
  ] } }));
  let sent;
  await page.route("**/api/channels/review/messages", route => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: {} });
  });
  const open = () => page.evaluate(async () => (await import("/views/channels.js")).openChannel("review"));
  await open();
  await page.getByText("回复 助手：回复", { exact: true }).click();
  await page.locator(".ch-msg-ai.quote-highlight").waitFor();
  await selectMessageText(page.locator(".ch-msg-ai .md p"), 2);
  await page.locator(".selection-actions").getByText("引用").click();
  await page.evaluate(() => window.messages.openConversation("web:1"));
  await open();
  assert.equal(await page.locator(".ch-composer .ch-reply-bar-text").textContent(), "引用 助手：群组");
  await page.locator(".ch-composer textarea").fill("请解释");
  await page.locator(".ch-composer .send-btn").click();
  assert.equal(sent.replyToId, "src");
  assert.equal(sent.quoteText, "群组");
});

test("划词浮条随滚动消失，问答卡支持拖动、停止与主动关闭", async t => {
  const page = await fixture(t, { width: 1280, height: 800 }, { drafts: true });
  page.setDefaultTimeout(6000);
  await page.evaluate(() => {
    window.messages.addItem({ type: "user", text: "测试摘录" });
    const fetch = window.fetch;
    window.fetch = (url, opts) => {
      if (url !== "/api/quick-ask") return fetch(url, opts);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: delta\ndata: {"delta":"**部分内容**"}\n\n'));
          opts.signal.addEventListener("abort", () => {
            window.stopped = true;
            controller.error(opts.signal.reason);
          });
        },
      });
      return Promise.resolve(new Response(stream));
    };
  });
  const message = page.locator(".msg-user");
  const bar = page.locator(".selection-actions");
  await selectMessageText(message);
  await bar.waitFor();
  await page.locator(".messages").dispatchEvent("scroll");
  await bar.waitFor({ state: "hidden" });
  await selectMessageText(message, 2);
  await bar.getByText("快速提问").click();
  const card = page.locator(".quick-ask");
  await page.mouse.click(4, 4);
  await card.waitFor({ state: "hidden" });
  await selectMessageText(message);
  await bar.getByText("快速提问").click();
  await card.locator("header").hover();
  const box = await card.boundingBox();
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 125, { steps: 5 });
  await page.mouse.up();
  assert.ok((await card.boundingBox()).y > box.y + 60);
  await card.getByText("解释一下").click();
  await card.locator("strong").waitFor();
  await page.mouse.click(4, 4);
  await card.getByRole("button", { name: "停止" }).click();
  await page.waitForFunction(() => window.stopped);
  await card.getByText("已停止").waitFor();
  await page.keyboard.press("Escape");
  await card.waitFor({ state: "hidden" });
});

for (const width of [1280, 390]) test(`群组协作：流式分支、最终答复、历史恢复和整单交接（${width}px）`, { timeout: 30000 }, async t => {
  const page = await fixture(t, { width, height: 840 }, { drafts: true });
  const channel = { id: "team", name: "开发", bots: [], userCount: 1 };
  const parent = { id: "p", seq: 1, authorKind: "bot", authorName: "瓦力", authorId: "w", status: "streaming",
    text: "我来核对。", introLength: 5, createdAt: Date.now() };
  const notice = { id: "n", seq: 2, authorKind: "system", authorId: "w", authorName: "瓦力", status: "queued",
    collaboration: { kind: "assign", subject: "检查昨晚的备份日志", targetName: "伊娃", parentMessageId: "p", wait: true },
    targetBotIds: ["e"], text: "派发子任务" };
  const child = { ...parent, id: "c", seq: 3, authorId: "e", authorName: "伊娃", text: "", introLength: 0, replyToId: "n" };
  let messages = [parent];
  await page.route("**/api/channels/team", route => route.fulfill({ json: { channel, messages, pending: [] } }));
  const open = () => page.evaluate(async () => (await import("/views/channels.js")).openChannel("team"));
  const send = data => page.evaluate(async data => {
    const { onChannelWsEvent } = await import("/views/channels.js");
    for (const event of data) onChannelWsEvent({ channelId: "team", ...event });
  }, data);
  const msg = message => ({ t: "ch-msg", message });
  const delta = (messageId, delta) => ({ t: "ch-delta", messageId, delta });
  const feed = page.locator(".ch-messages-inner");
  const group = feed.locator('[data-msg-id="p"] > .ch-collab-group');
  const branch = group.locator('[data-msg-id="n"]');
  const reply = branch.locator('[data-msg-id="c"]');
  await open();
  await send([msg(notice)]);
  assert.match(await branch.innerText(), /瓦力 → 伊娃/);
  assert.match(await branch.innerText(), /排队中/);
  assert.match(await feed.innerText(), /等待伊娃回复/);
  parent.status = "waiting";
  notice.taskId = "dev";
  const review = { ...notice, taskId: "review", id: "review", seq: 4, collaboration: { ...notice.collaboration, targetName: "审核员", dependsOn: ["dev"] } };
  await send([msg(parent), msg(notice), msg(review)]);
  assert.match(await feed.innerText(), /等待伊娃完成/);
  assert.doesNotMatch(await feed.innerText(), /汇总答复/);
  await send([{ t: "ch-msg-del", messageId: review.id }]);
  notice.status = "completed";
  await send([msg(child), msg(notice), delta("c", "正在读取日志")]);
  await reply.getByText("正在读取日志").waitFor();
  assert.equal(await feed.locator(':scope > [data-msg-id="c"]').count(), 0);
  assert.equal(await reply.locator(".ch-reply-quote").count(), 0);
  assert.ok(await feed.evaluate(el => el.scrollWidth <= el.clientWidth));
  child.status = "completed";
  child.text = "日志正常";
  parent.status = "streaming";
  await send([msg(child), msg(parent), delta("p", "都成功了。")]);
  assert.match(await feed.innerText(), /正在汇总/);
  await feed.getByText("都成功了。").waitFor();
  const live = await feed.innerText();
  assert.ok(live.indexOf("我来核对") < live.indexOf("日志正常") && live.indexOf("日志正常") < live.indexOf("都成功了"));
  parent.status = "completed";
  parent.text += "都成功了。";
  await send([msg(parent)]);
  assert.equal(await reply.isVisible(), false);
  assert.ok(await feed.locator(':scope > .latest[data-msg-id="p"]').isVisible());
  await branch.locator("summary").click();
  assert.equal(await reply.isVisible(), true);
  const ask = { ...notice, id: "ask", seq: 4, collaboration: { ...notice.collaboration, kind: "reply", subject: "是否需要补跑？" } };
  const failed = { ...child, id: "f", seq: 5, status: "error", replyToId: "ask", text: "核对失败" };
  messages = [parent, notice, child, ask, failed];
  await open();
  assert.equal(await reply.isVisible(), false);
  assert.match(await group.innerText(), /1\/2 已完成/);
  assert.ok(await group.getByText("核对失败").isVisible());
  await send([{ t: "ch-msg-del", messageId: "n" }]);
  assert.equal(await feed.locator(':scope > [data-msg-id="c"]').count(), 1);

  const transfer = { ...notice, collaboration: { ...notice.collaboration, kind: "transfer", wait: false } };
  messages = [{ ...parent, status: "streaming" }, transfer, child];
  await open();
  assert.match(await feed.innerText(), /整单转交/);
  assert.match(await feed.innerText(), /接手处理/);
  assert.equal(await feed.locator(':scope > [data-msg-id="c"].latest').count(), 1);
  assert.equal(await feed.locator(".thinking:visible").count(), 0);
  await send([msg({ ...parent, text: "任务已转交" })]);
  assert.doesNotMatch(await feed.innerText(), /任务已转交/);
  await feed.locator("summary").click();
  assert.match(await feed.innerText(), /任务已转交/);

  messages = [parent, { ...transfer, status: "error" }];
  await open();
  assert.match(await feed.innerText(), /执行失败/);
  assert.match(await feed.innerText(), /都成功了/);
  assert.equal(await feed.locator(':scope > [data-msg-id="p"]').count(), 1);

  // 首屏只有子回复，向上翻页补齐父消息和通知，再从用户引用跳进折叠分支。
  const quoted = { id: "u", seq: 4, authorKind: "user", authorId: "u1", text: "这条呢", replyToId: child.id, createdAt: Date.now() };
  await page.route("**/api/channels/team", route => route.fulfill({ json: { channel, messages: [child, quoted], pending: [], hasMore: true } }));
  await page.route("**/api/channels/team/messages?*", route => route.fulfill({ json: { messages: [parent, notice], hasMore: false } }));
  await open();
  await feed.locator('[data-msg-id="c"]').evaluate(el => { window.beforePaging = el; });
  await feed.locator(".history-more").click();
  await branch.waitFor();
  assert.equal(await reply.evaluate(el => el === window.beforePaging), true);
  assert.equal(await reply.isVisible(), false);
  await feed.locator('[data-msg-id="u"] .ch-reply-quote').click();
  assert.ok(await reply.isVisible());
  assert.equal(await feed.locator('[data-msg-id="c"]').count(), 1);
});

for (const width of [1280, 390]) test(`群组发送定位：排队转执行、重连与流式回复不让短消息回落（${width}px）`, { timeout: 25000 }, async t => {
  const page = await fixture(t, { width, height: 840 }, { drafts: true });
  const channel = { id: "pin", name: "群组定位", bots: [], userCount: 1 };
  const previous = { id: "old", seq: 1, authorKind: "bot", authorId: "bot", authorName: "助手",
    text: "上一轮内容\n\n".repeat(45), status: "completed", createdAt: Date.now() };
  const user = { id: "mine", seq: 2, authorKind: "user", authorId: "u1", authorName: "我",
    text: "新的一轮", status: "queued", createdAt: Date.now() };
  const answer = { ...previous, id: "answer", seq: 3, status: "streaming", text: "", replyToId: user.id };
  const messages = [previous];
  await page.route("**/api/channels/pin", route => route.fulfill({ json: { channel, messages, pending: [] } }));
  await page.route("**/api/channels/pin/messages", route => route.fulfill({ json: { userMessage: user } }));
  await page.evaluate(async () => {
    const { openChannel, onChannelWsEvent, resubscribeActiveChannel } = await import("/views/channels.js");
    window.refreshPinChannel = resubscribeActiveChannel;
    window.channelEvent = event => onChannelWsEvent({ channelId: "pin", ...event });
    window.pinPosition = () => {
      const scroller = document.querySelector(".ch-timeline");
      const top = Math.max(scroller.getBoundingClientRect().top, window.ui.topbar.getBoundingClientRect().bottom);
      return document.querySelector('[data-msg-id="mine"]').getBoundingClientRect().top - top - 12;
    };
    await openChannel("pin");
  });
  const emit = event => page.evaluate(event => window.channelEvent(event), event);
  const deliver = message => emit({ t: "ch-msg", message });
  const position = () => page.evaluate(() => window.pinPosition());
  const assertPinned = async label => {
    const offset = await position();
    assert.ok(Math.abs(offset) < 3, `${label}，偏移 ${offset}px`);
  };
  await page.locator(".ch-composer textarea").fill(user.text);
  await page.locator(".ch-composer .send-btn").click();
  messages.push(user);
  await deliver(user);
  await page.waitForFunction(() => Math.abs(window.pinPosition()) < 3, null, { timeout: 3000 });
  user.status = "completed";
  messages.push(answer);
  await deliver(user);
  await deliver(answer);
  await emit({ t: "ch-delta", messageId: answer.id, delta: "正在核对" });
  await page.getByText("正在核对", { exact: true }).waitFor();
  await assertPinned("排队开始执行");
  answer.text = "重连后的短回复";
  await page.evaluate(() => window.refreshPinChannel());
  await page.getByText(answer.text, { exact: true }).waitFor();
  await page.setViewportSize({ width, height: 780 });
  await page.waitForFunction(() => window.innerHeight === 780);
  await assertPinned("重连和窗口变化");
  const area = page.locator(".ch-timeline");
  const before = await area.evaluate(el => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -350 }));
    el.scrollTop -= 350;
    return el.scrollTop;
  });
  await deliver({ ...answer, text: "又一条短回复" });
  assert.equal(await area.evaluate(el => el.scrollTop), before, "手动上翻后不能抢回滚动位置");
  await page.locator(".ch-composer-wrap .to-bottom").click();
  await page.waitForFunction(() => Math.abs(window.pinPosition()) < 3);
  await deliver({ ...answer, text: "长回复\n\n".repeat(60) });
  assert.ok(await area.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 3), "回复超过一屏后继续跟随");
  await deliver({ ...answer, text: "已完成", status: "completed" });
  await assertPinned("长回复收起后");
});

test("群组普通发送：晚到的重连快照不能覆盖刚顶到上方的消息", { timeout: 15000 }, async t => {
  const page = await fixture(t, { width: 390, height: 800 }, { drafts: true });
  const channel = { id: "lag", name: "群组", bots: [], userCount: 1, resetSeq: 0 };
  const older = { id: "prior", seq: 1, authorKind: "bot", authorName: "助手", text: "旧消息\n\n".repeat(35), status: "completed", createdAt: 1 };
  const user = { id: "new", seq: 2, authorKind: "user", authorId: "u1", authorName: "我", text: "新消息", status: "completed", createdAt: 2 };
  const answer = { ...older, id: "ack", seq: 3, text: "最新答复", replyToId: user.id };
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  let reads = 0;
  await page.route("**/api/channels/lag?topicId=main", async route => {
    const read = ++reads;
    if (read === 2) {
      pending.resolve();
      await release.promise;
    }
    const messages = read <= 2 ? [older] : [older, user, answer];
    await route.fulfill({ json: { channel: { ...channel, latestSeq: messages.at(-1).seq }, messages, pending: [] } });
  });
  await page.route("**/api/channels/lag/messages", route => route.fulfill({ json: { userMessage: user } }));
  await page.evaluate(async () => {
    const channels = await import("/views/channels.js");
    await channels.openChannel("lag");
    channels.resubscribeActiveChannel();
  });
  await pending.promise;
  await page.locator(".ch-composer textarea").fill(user.text);
  await page.locator(".ch-composer .send-btn").click();
  await page.evaluate(async message => {
    const channels = await import("/views/channels.js");
    channels.onChannelWsEvent({ t: "ch-msg", channelId: "lag", message });
  }, user);
  const atTop = () => page.waitForFunction(() => {
    const top = Math.max(document.querySelector(".ch-timeline").getBoundingClientRect().top, window.ui.topbar.getBoundingClientRect().bottom);
    return Math.abs(document.querySelector('[data-msg-id="new"]').getBoundingClientRect().top - top - 12) < 3;
  }, null, { timeout: 3000 });
  await atTop();
  release.resolve();
  await page.getByText(answer.text, { exact: true }).waitFor({ timeout: 3000 });
  await atTop();
  assert.equal(reads, 3);
  assert.equal(await page.locator('[data-msg-id="new"]').count(), 1);
});

test("展开过程与委托：过程列表内部和外层滚动条自动跟到底，历史过程展开/折叠不突跳", { timeout: 25000 }, async t => {
  const page = await fixture(t, { width: 1080, height: 760 }, { drafts: true });
  const channel = { id: "scrollfix", name: "滚动修复", bots: [{ botId: "b1", name: "莫斯" }, { botId: "b2", name: "马文" }], userCount: 1 };
  const history = Array.from({ length: 12 }, (_, i) => ({
    id: "h_" + i,
    seq: i + 1,
    authorKind: i % 2 === 0 ? "user" : "bot",
    authorId: i % 2 === 0 ? "u1" : "b1",
    authorName: i % 2 === 0 ? "qijie" : "莫斯",
    text: `历史消息 ${i + 1}\n\n` + "填充文本。".repeat(25),
    steps: i === 5 ? Array.from({ length: 8 }, (_, k) => ({ kind: "tool", text: `历史步骤 ${k + 1}` })) : [],
    status: "completed",
    createdAt: 1000 + i,
    updatedAt: 1000 + i,
  }));
  const live = {
    id: "live_1",
    seq: 13,
    authorKind: "bot",
    authorId: "b1",
    authorName: "莫斯",
    text: "",
    steps: Array.from({ length: 24 }, (_, k) => ({ kind: "tool", text: `正在执行步骤 ${k + 1}：分析日志与代码结构` })),
    status: "streaming",
    createdAt: 2000,
    updatedAt: 2000,
  };
  await page.route("**/api/channels/scrollfix", route => route.fulfill({ json: { channel, messages: [...history, live], pending: [], schedule: [] } }));
  await page.evaluate(async () => (await import("/views/channels.js")).openChannel("scrollfix"));
  await page.waitForFunction(() => {
    const el = document.querySelector(".ch-timeline");
    return el && el.scrollHeight - el.scrollTop - el.clientHeight < 10;
  });

  // 1. 展开底部实时回复的过程：内层 .steps ol 自动滚到最后，后续新增步骤也持续滚到底
  const liveSteps = page.locator('[data-msg-id="live_1"] details.steps');
  await liveSteps.locator("summary").click();
  await page.waitForFunction(() => {
    const ol = document.querySelector('[data-msg-id="live_1"] details.steps ol');
    return ol && ol.scrollHeight - ol.scrollTop - ol.clientHeight < 8;
  });
  await page.evaluate(async () => {
    const { onChannelWsEvent } = await import("/views/channels.js");
    for (let i = 25; i <= 30; i++) {
      onChannelWsEvent({ channelId: "scrollfix", t: "ch-step", messageId: "live_1", kind: "tool", text: `新增步骤 ${i}` });
    }
  });
  await page.waitForFunction(() => {
    const ol = document.querySelector('[data-msg-id="live_1"] details.steps ol');
    const scroller = document.querySelector(".ch-timeline");
    return ol && ol.scrollHeight - ol.scrollTop - ol.clientHeight < 8
      && scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 12;
  });

  // 2. 后台刷新同一群组（如 {t:"channels"} 触发）时，原地同步不销毁 DOM 也不折叠用户已展开的过程
  await page.evaluate(() => { document.querySelector('[data-msg-id="live_1"]').dataset.inPlace = "1"; });
  await page.evaluate(async () => (await import("/views/channels.js")).resubscribeActiveChannel());
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => document.querySelector('[data-msg-id="live_1"]')?.dataset.inPlace), "1");
  assert.equal(await liveSteps.evaluate(el => el.open), true);

  // 3. 滚到历史消息展开/折叠过程：summary 视口位置保持稳定，不会突然甩回底部
  const oldSummary = page.locator('[data-msg-id="h_5"] details.steps summary');
  const beforeY = await page.evaluate(() => {
    const scroller = document.querySelector(".ch-timeline");
    const target = document.querySelector('[data-msg-id="h_5"] details.steps summary');
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -400 }));
    scroller.scrollTop = Math.max(0, target.closest("[data-msg-id]").offsetTop - 120);
    return target.getBoundingClientRect().top;
  });
  await oldSummary.click();
  await page.waitForTimeout(50);
  const afterOpenY = await oldSummary.evaluate(el => el.getBoundingClientRect().top);
  assert.ok(Math.abs(afterOpenY - beforeY) < 8, `展开历史过程跳动过大：before=${beforeY}, after=${afterOpenY}`);
  await oldSummary.click();
  await page.waitForTimeout(50);
  const afterCloseY = await oldSummary.evaluate(el => el.getBoundingClientRect().top);
  assert.ok(Math.abs(afterCloseY - beforeY) < 8, `折叠历史过程跳动过大：before=${beforeY}, after=${afterCloseY}`);
});
