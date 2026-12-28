import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { WebSocket } from "ws";

process.env.AGENT_LOFT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "aim-push-presence-"));
const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { createUser } = await import("../src/core/users.js");
const { createBot } = await import("../src/core/bots.js");
const { createBotChannel, getChannelBot } = await import("../src/core/bot-channels.js");
const { createSession } = await import("../src/channels/web/auth.js");
const { startWeb, stopWeb, shouldNotifyWeb } = await import("../src/channels/web/server.js");
const { addSubscription, pushToAll, setPushRetryDelaysForTest } = await import("../src/channels/web/push.js");
const { hub } = await import("../src/core/hub.js");
const { interactions } = await import("../src/core/interactions.js");
const { weixinEvents } = await import("../src/channels/weixin/events.js");
const { updateConversation, getConversation } = await import("../src/core/store.js");
loadConfig();

async function serverFixture(t: TestContext) {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => probe.close((err) => err ? reject(err) : resolve()));
  saveConfig({ ...structuredClone(config()), web: { ...config().web, host: "127.0.0.1", port, quotaEnabled: false } });
  await startWeb();
  t.after(() => stopWeb());
  const base = `http://127.0.0.1:${port}`;
  const cookie = (userId: string) => `aim_session=${createSession(userId, "127.0.0.1", "test")}`;
  async function connect(userId: string, expectedApprovals?: string[]) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: base, headers: { Cookie: cookie(userId) } });
    t.after(() => ws.terminate());
    const [hello] = await once(ws, "message");
    if (expectedApprovals) assert.deepEqual(JSON.parse(String(hello)).approvalIds, expectedApprovals);
    return ws;
  }
  return { base, connect, cookie };
}

async function ping(socket: WebSocket) {
  const pong = new Promise<void>((resolve) => {
    const listener = (raw: Buffer) => {
      if (JSON.parse(raw.toString()).t !== "pong") return;
      socket.off("message", listener);
      resolve();
    };
    socket.on("message", listener);
  });
  socket.send(JSON.stringify({ t: "ping" }));
  await pong;
}

test("跨会话授权只对可见账号同步，同账号另一设备无需订阅会话即可处理", { timeout: 15000 }, async (t) => {
  const owner = createUser({ name: "approver", password: "password-1" });
  const other = createUser({ name: "other-approver", password: "password-2" });
  const key = "web:background-approval";
  hub.ensure({ key, channel: "web", channelId: "web", defaultAgent: "claude", owner: owner.id });
  const result = interactions.create(key, { kind: "approval", title: "检查目录", detail: "列出文件" }, 30000);
  const { id } = interactions.listPending(key)[0]!;
  const { connect } = await serverFixture(t);
  const first = await connect(owner.id, [id]);
  const second = await connect(owner.id, [id]);
  await connect(other.id, []);
  const received = once(first, "message");
  second.send(JSON.stringify({ t: "ix", op: "decide", id, decision: "allow-once", rid: 1 }));
  const msg = JSON.parse(String((await received)[0]));
  assert.equal(msg.t, "ix");
  assert.equal(msg.interaction.id, id);
  assert.equal(msg.interaction.settled.settlement, "allow-once");
  assert.equal((await result).settlement, "allow-once");
  await connect(owner.id, []);
});

test("回复已读同步到同账号的设备，旧回执不能清除更新的结果", { timeout: 15000 }, async (t) => {
  const alice = createUser({ name: "reader", password: "password-1" });
  const bob = createUser({ name: "another-reader", password: "password-2" });
  const key = "web:read-result";
  hub.ensure({ key, channel: "web", channelId: "web", defaultAgent: "claude", owner: alice.id });
  updateConversation(key, { resultAt: 102 });
  const { base, connect, cookie } = await serverFixture(t);
  const first = await connect(alice.id);
  const second = await connect(alice.id);
  const other = await connect(bob.id);
  other.send(JSON.stringify({ t: "read-result", key, at: 102 }));
  other.send(JSON.stringify({ t: "ping" }));
  await once(other, "message");
  assert.equal(getConversation(key)?.resultReadAt, undefined);
  for (const at of [101, 102]) {
    const received = once(second, "message");
    first.send(JSON.stringify({ t: "read-result", key, at }));
    assert.deepEqual(JSON.parse(String((await received)[0])), { t: "result-read", key, at });
    assert.equal(getConversation(key)?.resultReadAt?.[alice.id], at);
    assert.equal(hub.info(key)?.resultAt, 102);
  }
  first.send(JSON.stringify({ t: "read-result", key, at: 101 }));
  const response = await fetch(`${base}/api/bootstrap`, { headers: { Cookie: cookie(alice.id) } });
  assert.equal((await response.json() as { resultReads: Record<string, number> }).resultReads[key], 102);
});

test("前台推送按设备且按当前会话精准免打扰，电脑端打开不屏蔽手机，后台/过期/断开自动恢复", { timeout: 15000 }, async (t) => {
  const { connect } = await serverFixture(t);
  const alice = createUser({ name: "alice", password: "password-1" });
  const bob = createUser({ name: "bob", password: "password-2" });
  const phone = "https://web.push.apple.com/phone";
  const tablet = "https://web.push.apple.com/tablet";
  for (const endpoint of [phone, tablet]) {
    const ua = crypto.createECDH("prime256v1");
    ua.generateKeys();
    addSubscription({ endpoint, keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") } }, "", alice.id);
  }
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.ok([phone, tablet].includes(String(url)), "测试不向外部推送服务发请求");
    sent.push(String(url));
    return new Response(null, { status: 201 });
  });
  const key = "web:push-presence";
  hub.ensure({ key, channel: "web", channelId: "web", defaultAgent: "claude", owner: alice.id });
  const ws = await connect(alice.id);
  const desktopWs = await connect(alice.id);
  const other = await connect(bob.id);
  async function presence(socket: WebSocket, foreground: boolean, pushEndpoint: string | null = phone, viewing = "") {
    socket.send(JSON.stringify({ t: "presence", visible: !!viewing, key: viewing, foreground, pushEndpoint }));
    // 等服务端处理完 presence，避免依赖定时等待。
    await ping(socket);
  }
  async function notify() {
    sent.length = 0;
    hub.emit("event", { key, seq: 1, ts: Date.now(), ev: { type: "result", text: "完成", footer: "", at: Date.now() } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    return [...sent].sort();
  }
  // 电脑桌面端（无 pushEndpoint）正看着这条会话，不应屏蔽手机与平板推送
  await presence(desktopWs, true, null, key);
  assert.deepEqual(await notify(), [phone, tablet], "电脑桌面端看着会话时，手机与平板仍正常收到推送");
  // 手机在前台但看着其他会话（或未打开该会话）时，仍应提醒
  await presence(ws, true, phone, "web:another-chat");
  assert.deepEqual(await notify(), [phone, tablet], "手机在看别的对话时仍应收到本会话提醒");
  // 只有手机前台且正看着同一会话时，才跳过该手机，不影响平板
  await presence(ws, true, phone, key);
  assert.deepEqual(await notify(), [tablet], "手机正看着这条会话时仅跳过本机，不影响其它设备");
  await presence(ws, false, phone, key);
  assert.deepEqual(await notify(), [phone, tablet], "切到后台即恢复");
  await presence(other, true, phone, key);
  assert.deepEqual(await notify(), [phone, tablet], "其他账号不能冒用订阅来拦截通知");
  await presence(ws, true, phone, key);
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 41_000);
  assert.deepEqual(await notify(), [phone, tablet], "40 秒未更新的前台状态失效");
  clock.mock.restore();
  await presence(ws, true, phone, key);
  ws.close();
  await once(ws, "close");
  // 客户端 close 可能先于服务端清理连接，等服务端再处理一轮消息。
  await ping(other);
  assert.deepEqual(await notify(), [phone, tablet], "断开后不再免打扰");
});

test("APNs 推送遇到瞬时网络错误或 5xx 时自动重试并成功投递", { timeout: 10000 }, async (t) => {
  setPushRetryDelaysForTest([0, 0]);
  t.after(() => setPushRetryDelaysForTest());
  const owner = createUser({ name: "retry-owner", password: "password-1" });
  const endpoint = "https://web.push.apple.com/retry-phone";
  const ua = crypto.createECDH("prime256v1");
  ua.generateKeys();
  addSubscription({ endpoint, keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") } }, "iPhone", owner.id);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (String(url) !== endpoint) return new Response(null, { status: 404 });
    calls += 1;
    if (calls === 1) throw new TypeError("fetch failed");
    if (calls === 2) return new Response("busy", { status: 503 });
    return new Response(null, { status: 201 });
  });
  const sent = await pushToAll({ title: "测试", body: "重试恢复", tag: "retry:1", url: "/" }, (u) => u === owner.id);
  assert.equal(sent, 1);
  assert.equal(calls, 3);
});

async function noticeFixture(t: TestContext, name: string) {
  const { connect } = await serverFixture(t);
  const alice = createUser({ name, password: "password-1" });
  const endpoint = `https://web.push.apple.com/${name}-phone`;
  const ua = crypto.createECDH("prime256v1");
  ua.generateKeys();
  addSubscription(
    { endpoint, keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") } },
    "",
    alice.id,
  );
  const pushed: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    pushed.push(String(url));
    return new Response(null, { status: 201 });
  });

  const ws = await connect(alice.id);
  const notices: Array<{ key: string; title: string; body: string }> = [];
  const noticeWaiters: { count: number; resolve: () => void }[] = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as { t: string; key?: string; title?: string; body?: string };
    if (msg.t !== "notice" || !msg.key) return;
    notices.push({ key: msg.key, title: msg.title ?? "", body: msg.body ?? "" });
    for (const w of [...noticeWaiters]) {
      if (notices.length < w.count) continue;
      noticeWaiters.splice(noticeWaiters.indexOf(w), 1);
      w.resolve();
    }
  });
  async function flush() {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await ping(ws);
  }
  /** 常规授权提醒按会话防抖合并后才送达，直接等待足够数量的 notice 事件而非固定时长 */
  async function waitNotices(count: number) {
    if (notices.length >= count) return;
    await new Promise<void>((resolve) => noticeWaiters.push({ count, resolve }));
    await flush();
  }
  return { alice, notices, pushed, endpoint, flush, waitNotices };
}

test("Bot 委托只提醒待处理的授权和提问，汇总完成后由主 Bot 通知", { timeout: 15000 }, async t => {
  const { alice, notices, pushed, endpoint, flush, waitNotices } = await noticeFixture(t, "delegate-owner");
  const bot = createBot(alice.id, { expertId: "claude", name: "协作成员" }, ["claude"]);
  const channel = createBotChannel(alice.id, { name: "协作", botIds: [bot.id] }, ["claude"]);
  const channelKey = getChannelBot(channel.id, bot.id)!.convKey;
  const { startBotChannelOrchestrator, stopBotChannelOrchestrator } = await import("../src/core/bot-channel-orchestrator.js");
  startBotChannelOrchestrator();
  t.after(stopBotChannelOrchestrator);
  const origin = { channel: "bot-delegate", channelId: `channel:${channel.id}` };
  t.mock.method(hub, "currentTurnOrigin", () => origin);

  for (const key of [bot.mainConvKey, channelKey]) {
    notices.length = pushed.length = 0;
    assert.equal(shouldNotifyWeb(key, origin), false);
    hub.emit("event", { key, seq: 1, ts: Date.now(), ev: { type: "result", text: "子任务完成", footer: "", at: Date.now(), origin } });
    hub.emit("event", { key, seq: 2, ts: Date.now(), ev: { type: "error", message: "子任务失败", origin } });
    await flush();
    assert.equal(notices.length, 0);
    assert.equal(pushed.length, 0);

    if (key === channelKey) hub.emitEvent(channelKey, { type: "turn_start" });
    void interactions.create(key, { kind: "approval", title: "读取文件", detail: "a.txt" }, 60_000);
    void interactions.create(key, {
      kind: "question", title: "确认范围",
      questions: [{ id: "scope", header: "范围", question: "检查哪些文件？", options: [], multiSelect: false, allowOther: true }],
    }, 60_000);
    await waitNotices(2);
    const target = key === channelKey ? `channel/${channel.id}` : key;
    assert.deepEqual(
      notices.map(n => [n.key, n.body]).sort(),
      [[target, "读取文件"], [target, "检查哪些文件？"]].sort(),
    );
    assert.deepEqual(pushed, [endpoint, endpoint]);
    interactions.cancelAll(key, "test");
  }

  notices.length = pushed.length = 0;
  const wxKey = `weixin:${alice.id}`;
  hub.ensure({ key: wxKey, channel: "weixin", channelId: alice.id, defaultAgent: "claude", owner: alice.id });
  void interactions.create(wxKey, { kind: "approval", title: "微信授权", detail: "检查文件" }, 60_000);
  interactions.cancelAll(wxKey, "test");
  await flush();
  assert.equal(notices.length, 0, "非 Web 会话的委托授权不应推送到 Web");
  assert.equal(pushed.length, 0);

  hub.emit("event", { key: channelKey, seq: 3, ts: Date.now(), ev: {
    type: "result", text: "主 Bot 汇总", footer: "", at: Date.now(), origin: { channel: "web", channelId: origin.channelId },
  } });
  await flush();
  assert.deepEqual(notices.map(n => [n.key, n.body]), [[`channel/${channel.id}`, "主 Bot 汇总"]]);
  assert.deepEqual(pushed, [endpoint]);
});

test("按发起渠道隔离 Web 提醒：微信/飞书发给 Bot 的消息不向 Web 推送，Web 发起与兜底告警照常提醒", { timeout: 15000 }, async (t) => {
  const { alice, notices, pushed, flush, waitNotices } = await noticeFixture(t, "bot-owner");
  const botKey = "web:bot-main-origin";
  const wxKey = `weixin:${alice.id}`;
  hub.ensure({ key: botKey, channel: "web", channelId: "web", defaultAgent: "claude", owner: alice.id });
  hub.ensure({ key: wxKey, channel: "weixin", channelId: alice.id, defaultAgent: "claude", owner: alice.id });

  // 1. 微信 / 飞书 / Bot 后台触发发到 Bot（channel: "web"）会话：回复、报错都不推 Web
  hub.emit("event", {
    key: botKey,
    seq: 1,
    ts: Date.now(),
    ev: { type: "result", text: "微信回复", footer: "", at: Date.now(), origin: { channel: "weixin", channelId: alice.id, name: "微信" } },
  });
  hub.emit("event", {
    key: botKey,
    seq: 2,
    ts: Date.now(),
    ev: { type: "error", message: "微信报错", origin: { channel: "weixin", channelId: alice.id, name: "微信" } },
  });
  hub.emit("event", {
    key: botKey,
    seq: 3,
    ts: Date.now(),
    ev: { type: "result", text: "飞书回复", footer: "", at: Date.now(), origin: { channel: "feishu", channelId: "fs1", name: "飞书" } },
  });
  hub.emit("event", {
    key: botKey,
    seq: 4,
    ts: Date.now(),
    ev: { type: "result", text: "后台巡检", footer: "", at: Date.now(), origin: { channel: "bot-trigger", channelId: "hb", name: "Bot 巡检" } },
  });
  await flush();
  assert.equal(notices.length, 0, "微信/飞书/后台触发不应向 Web 发送 notice");
  assert.equal(pushed.length, 0, "微信/飞书/后台触发不应向 Web 发送 Push");

  // 2. 微信发起的轮次中弹出的授权卡，也不应推给 Web
  let activeOrigin: { channel: string; channelId: string; name?: string } | undefined = { channel: "weixin", channelId: alice.id, name: "微信" };
  t.mock.method(hub, "currentTurnOrigin", () => activeOrigin);
  void interactions.create(botKey, { kind: "approval", title: "执行命令", detail: "ls" }, 60_000);
  const wxApproval = interactions.listPending(botKey)[0]!;
  await flush();
  assert.equal(notices.length, 0, "微信发起轮次的授权请求不应推送到 Web");
  assert.equal(pushed.length, 0);
  interactions.decide(wxApproval.id, "deny", "test");

  // 3. Web 发起的轮次：回复与授权卡都照常推送到 Web
  activeOrigin = { channel: "web", channelId: "web", name: "Web" };
  hub.emit("event", {
    key: botKey,
    seq: 5,
    ts: Date.now(),
    ev: { type: "result", text: "网页回复", footer: "", at: Date.now(), origin: activeOrigin },
  });
  void interactions.create(botKey, { kind: "approval", title: "读取文件", detail: "a.txt" }, 60_000);
  const webApproval = interactions.listPending(botKey)[0]!;
  await waitNotices(2);
  assert.equal(notices.length, 2, "Web 发起的回复和授权请求应推送到 Web");
  assert.ok(notices.some((n) => n.body.includes("网页回复")));
  assert.ok(notices.some((n) => n.title.includes("需要授权")));
  assert.ok(pushed.length >= 2);
  interactions.decide(webApproval.id, "deny", "test");

  // 4. 在微信会话里通过 Web 发消息，回复也应提醒 Web；微信投递失败告警同样保留
  notices.length = 0;
  pushed.length = 0;
  hub.emit("event", {
    key: wxKey,
    seq: 1,
    ts: Date.now(),
    ev: { type: "result", text: "从网页问微信会话", footer: "", at: Date.now(), origin: { channel: "web", channelId: "web", name: "Web" } },
  });
  weixinEvents.emit("undelivered", { key: wxKey, userId: alice.id, body: "发送失败兜底" });
  await flush();
  assert.equal(notices.length, 2);
  assert.ok(notices.some((n) => n.body.includes("从网页问微信会话")));
  assert.ok(notices.some((n) => n.title.includes("微信 · 消息没发出去")));

  // 5. shouldNotifyWeb 边界检查
  assert.equal(shouldNotifyWeb(botKey, { channel: "voice", channelId: "voice" }), true);
  assert.equal(shouldNotifyWeb(botKey, { channel: "schedule", channelId: "schedule" }), true);
  assert.equal(shouldNotifyWeb(wxKey, { channel: "weixin", channelId: alice.id }), false);
  assert.equal(shouldNotifyWeb(botKey, { channel: "weixin", channelId: alice.id }), false);
});
