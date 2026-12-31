import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { WebSocket } from "ws";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-native-"));
process.env.AGENT_LOFT_HOME = home;
const { loadConfig, config, saveConfig } = await import("../src/core/config.js");
const { dataDir } = await import("../src/home.js");
const { sql, database, closeDatabaseForTest } = await import("../src/core/db.js");
const { createUser, removeUser, getUser } = await import("../src/core/users.js");
const { serverIdentity } = await import("../src/core/server-identity.js");
const { ensureConversation, updateAgentBinding } = await import("../src/core/store.js");
const { appendConvMessage } = await import("../src/core/conv-messages.js");
const { claimMessage, pruneIdempotency } = await import("../src/core/idempotency.js");
const { cleanServers } = await import("../src/core/servers.js");
const { patchUser, createSession } = await import("../src/channels/web/auth.js");
const { startWeb, stopWeb } = await import("../src/channels/web/server.js");
const { hub } = await import("../src/core/hub.js");
const { createBotChannel, listChannelMessages } = await import("../src/core/bot-channels.js");
const { createBot } = await import("../src/core/bots.js");
const { startBotChannelOrchestrator, stopBotChannelOrchestrator } = await import("../src/core/bot-channel-orchestrator.js");
loadConfig();

async function listen(s: net.Server) {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return (s.address() as net.AddressInfo).port;
}

function frame(ws: WebSocket, type: string, rid?: number) {
  return new Promise<Record<string, any>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待帧超时 " + type)), 5000);
    function receive(raw: Buffer) {
      const msg = JSON.parse(raw.toString());
      if (msg.t !== type || (rid !== undefined && msg.rid !== rid)) return;
      ws.off("message", receive);
      clearTimeout(timer);
      resolve(msg);
    }
    ws.on("message", receive);
  });
}

test("原生协议 v1：迁移、HTTP、WebSocket 与 SQLite", { timeout: 40_000 }, async t => {
  const root = path.join(home, "project");
  fs.mkdirSync(root);
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const vnc = net.createServer(s => s.resume());
  const vncPort = await listen(vnc);
  t.after(() => { vnc.close(); });
  saveConfig({ ...structuredClone(config()), workspaceRoot: root,
    remote: { ...config().remote, desktopSource: "vnc", vncHost: "127.0.0.1", vncPort },
    web: { ...config().web, host: "127.0.0.1", port, quotaEnabled: false } });

  await t.test("旧库首次升级和重复开库均保留历史数据", () => {
    appendConvMessage("web:old", { role: "user", agent: "claude", text: "existing" });
    database().exec("DROP TABLE device_refresh_history; DROP TABLE device_sessions; DROP TABLE client_idempotency");
    closeDatabaseForTest();
    for (let i = 0; i < 2; i++) {
      for (const table of ["device_sessions", "device_refresh_history", "client_idempotency"]) {
        assert.equal(sql("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)?.name, table);
      }
      assert.equal(sql("SELECT text FROM conv_messages WHERE conv_key=?").get("web:old")?.text, "existing");
      closeDatabaseForTest();
    }
  });

  const runs: string[] = [];
  let holdStream: (() => void) | null = null;
  hub.registerDriver({
    id: "claude", label: "FakeClaude",
    capabilities: { effort: false, fork: false, cost: false, streaming: true },
    start: async () => {}, stop: async () => {},
    createSession: (_opts, events) => ({
      sessionId: "test-session",
      send(input) {
        runs.push(input.text);
        if (input.text.includes("__HOLD_STREAM__")) {
          setTimeout(() => {
            events.onTurnStart?.();
            events.onTextDelta("前半段流式回复内容");
            events.onStep("tool", "swift test");
            holdStream = () => events.onResult({ text: "前半段流式回复内容\n最终完整回复", durationMs: 10 });
          }, 5);
          return;
        }
        setTimeout(() => {
          events.onTurnStart?.();
          events.onResult({ text: "收到", durationMs: 5 });
        }, 5);
      },
      async interrupt() {}, async setModel() {}, describeRuntime: async () => ({}), dispose: async () => {},
    }),
    listSessions: async () => [], sessionExists: async () => true,
    readHistory: async () => [{ role: "assistant", text: "旧会话" }],
    listModels: async () => [], catalog: async () => [], defaults: async () => ({}), statusLines: async () => [],
    diagnose: () => ({ kind: "x", chatMessage: "x", consoleHint: "" }),
  });
  startBotChannelOrchestrator();
  const password = "sample-password";
  const admin = createUser({ name: "admin", password, role: "admin" });
  const member = createUser({ name: "member", password });
  const cookie = "aim_session=" + createSession(admin.id, "127.0.0.1", "test");
  const base = "http://127.0.0.1:" + port;
  const wsBase = base.replace("http:", "ws:");
  const otherOrigin = "https://other.example";
  const headers = (token: string) => token ? { Authorization: "Bearer " + token } : {} as Record<string, string>;
  const request = (url: string, token = "", body?: unknown, method = body === undefined ? "GET" : "POST", extra = {}) =>
    fetch(base + url, { method, headers: { "Content-Type": "application/json", ...headers(token), ...extra }, body: JSON.stringify(body) });
  async function json(response: Promise<Response>) {
    const res = await response;
    const body = await res.json() as Record<string, any>;
    assert.equal(res.status, 200, body.error);
    return body;
  }
  const login = (name = "admin") => json(request("/api/auth/device/login", "", { name, password, deviceName: "Mac", platform: "macos" }));
  const refresh = (refreshToken: string) => request("/api/auth/device/refresh", "", { refreshToken });
  const sockets = new Set<WebSocket>();
  function connect(access: string, url = "/ws", extra = {}) {
    const ws = new WebSocket(wsBase + url, { headers: { ...headers(access), Origin: otherOrigin, ...extra } });
    sockets.add(ws);
    return ws;
  }

  await startWeb();
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await stopWeb();
    stopBotChannelOrchestrator();
  });
  const identity = serverIdentity();
  await t.test("身份探针公开且不含密钥，文件权限和跨进程指纹稳定", async () => {
    const file = path.join(dataDir, "server-identity.json");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const disk = JSON.parse(fs.readFileSync(file, "utf8"));
    const key = createPrivateKey({ key: Buffer.from(disk.privateKey, "base64"), type: "pkcs8", format: "der" });
    assert.equal(key.asymmetricKeyType, "ed25519");
    const pub = createPublicKey(key).export({ type: "spki", format: "der" });
    assert.equal(identity.fingerprint, "sha256:" + createHash("sha256").update(pub).digest("hex"));
    assert.match(identity.serverId, /^srv_[a-f0-9]{32}$/);
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      'import { serverIdentity } from "./src/core/server-identity.ts"; console.log(JSON.stringify(serverIdentity()))'], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(output), identity);
    const info = await json(request("/api/server/identity"));
    assert.deepEqual(info, { ...identity, name: info.name, icon: info.icon, version: info.version, authModes: ["cookie", "device-token"] });
    assert.deepEqual((await json(request("/api/me"))).serverIdentity, identity);
  });

  const a = await login();
  const b = await login("member");
  await t.test("设备登录、管理员查询、Cookie 回退和跨站隔离", async () => {
    assert.deepEqual(a.serverIdentity, identity);
    assert.match(a.deviceId, /^dev_/);
    const row = sql("SELECT * FROM device_sessions WHERE id=?").get(a.deviceId)!;
    for (const [kind, token] of [["access", a.accessToken], ["refresh", a.refreshToken]]) {
      assert.equal(row[kind + "_token_hash"], createHash("sha256").update(token).digest("hex"));
      assert.ok(!JSON.stringify(row).includes(token));
    }
    assert.equal(a.expiresAt - Number(row.created_at), 86400000);
    assert.equal(a.refreshExpiresAt - Number(row.created_at), 90 * 86400000);
    assert.equal((await json(request("/api/me", b.accessToken, undefined, "GET", { Cookie: cookie }))).user.id, member.id);
    assert.equal((await json(request("/api/me", "bad", undefined, "GET", { Cookie: cookie }))).user.id, admin.id);
    const mixed = { Origin: otherOrigin, Cookie: cookie };
    for (const token of ["", "aloft_at_invalid"]) {
      assert.equal((await request("/api/server/self-probe", token, {}, "POST", mixed)).status, 403);
    }
    assert.equal((await request("/api/server/self-probe", a.accessToken, {}, "POST", mixed)).status, 200);
    assert.equal((await request("/api/auth/device/logout", "", {}, "POST", { Cookie: cookie })).status, 401);
    assert.deepEqual((await json(request("/api/push", b.accessToken))).subscriptions, []);
    assert.equal((await request("/api/push/subscribe", b.accessToken, {})).status, 401);
    assert.equal((await request("/api/push")).status, 401);
    assert.equal((await request("/api/auth/devices/" + a.deviceId, b.accessToken, undefined, "DELETE")).status, 404);
    const devices = (await json(request("/api/auth/devices", b.accessToken))).devices;
    assert.equal(devices.length, 1);
    assert.equal(devices[0].current, true);
    assert.doesNotMatch(JSON.stringify(devices), /hash|Token/);
    assert.equal((await json(request("/api/auth/devices", a.accessToken))).devices.length, 2);
    assert.equal((await json(request("/api/auth/devices?userId=" + member.id, a.accessToken))).devices.length, 1);
    assert.deepEqual((await json(request("/api/bootstrap", a.accessToken))).serverIdentity, identity);
    const self = (await json(request("/api/servers/directory", a.accessToken))).self;
    assert.deepEqual(self.serverIdentity, identity);
    assert.ok(self.instanceId && self.instanceId !== identity.serverId);
  });

  await t.test("访问凭据与刷新凭据隔离，过期后可刷新，设备 ID 不可跨账号复用", async () => {
    const original = await json(request("/api/auth/device/login", "", {
      name: "admin", password, deviceId: b.deviceId, deviceName: "笔记本", platform: "macos",
    }));
    assert.notEqual(original.deviceId, b.deviceId);
    assert.equal((await request("/api/bootstrap", original.refreshToken)).status, 401);
    assert.equal((await request("/api/bootstrap", "", undefined, "GET", { Cookie: "aim_session=" + original.accessToken })).status, 401);
    assert.equal((await refresh(original.accessToken)).status, 401);
    sql("UPDATE device_sessions SET access_expires_at=0 WHERE id=?").run(original.deviceId);
    assert.equal((await request("/api/bootstrap", original.accessToken)).status, 401);
    const rotated = await json(refresh(original.refreshToken));
    assert.equal(rotated.deviceId, original.deviceId);
    sql("UPDATE device_sessions SET refresh_expires_at=0 WHERE id=?").run(original.deviceId);
    assert.equal((await refresh(rotated.refreshToken)).status, 401);
  });

  await t.test("多代刷新、旧令牌重放吊销整个设备，其他会话不受影响", async () => {
    const first = await login();
    const second = await json(refresh(first.refreshToken));
    const third = await json(refresh(second.refreshToken));
    assert.equal(third.deviceId, first.deviceId);
    assert.notEqual(first.refreshToken, second.refreshToken);
    assert.equal((await request("/api/bootstrap", first.accessToken)).status, 401);
    const ws = connect(third.accessToken);
    await frame(ws, "hello");
    const closed = once(ws, "close");
    assert.equal((await refresh(first.refreshToken)).status, 401);
    assert.equal((await closed)[0], 4401);
    assert.equal((await refresh(third.refreshToken)).status, 401);
    assert.equal((await request("/api/bootstrap", third.accessToken)).status, 401);
    assert.equal((await request("/api/bootstrap", a.accessToken)).status, 200);
    const race = await login();
    const responses = await Promise.all([refresh(race.refreshToken), refresh(race.refreshToken)]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 401]);
    const winner = await json(Promise.resolve(responses.find(r => r.ok)!));
    assert.equal((await request("/api/bootstrap", winner.accessToken)).status, 401);
  });

  await t.test("踢设备立即断开聊天、终端、模拟 VNC 转发，Cookie 连接保留", async () => {
    const session = await login();
    const legacy = connect("", "/ws", { Cookie: cookie, Origin: base });
    await frame(legacy, "hello");
    const chat = connect(session.accessToken);
    await frame(chat, "hello");
    const desktop = connect(session.accessToken, "/ws/desktop?mode=vnc");
    await once(desktop, "open");
    const open = [chat, desktop];
    const { loadNodePty } = await import("../src/core/pty.js");
    if (loadNodePty().pty) {
      const { createTerminal } = await import("../src/core/terminals.js");
      const term = createTerminal(getUser(admin.id)!, { cwd: root });
      const terminal = connect(session.accessToken, "/ws/term?id=" + term.id);
      await once(terminal, "open");
      open.push(terminal);
    }
    const closes = open.map(ws => once(ws, "close"));
    await json(request("/api/auth/devices/" + session.deviceId, a.accessToken, undefined, "DELETE"));
    for (const closed of closes) assert.equal((await closed)[0], 4401);
    assert.equal(legacy.readyState, WebSocket.OPEN);
    legacy.close();
    for (const route of ["/ws", "/ws/term", "/ws/desktop"]) {
      const invalid = connect(session.accessToken, route, { Cookie: cookie });
      const [, response] = await once(invalid, "unexpected-response");
      assert.equal(response.statusCode, 401);
      response.resume();
      sockets.delete(invalid);
    }
  });

  const conv = (key: string) => ensureConversation({ key, owner: admin.id, channel: "web", channelId: "web", agent: "claude" });
  const key = conv("web:native").key;
  await t.test("私聊持久游标、翻页、旧会话回填、越权拒绝、失效 epoch", async () => {
    for (const text of ["a","b","c"]) appendConvMessage(key, { role: "assistant", agent: "claude", text });
    const url = "/api/sync/delta?convKey=" + key;
    const first = await json(request(url + "&limit=2", a.accessToken));
    assert.deepEqual(first.messages.map((m: { seq: number }) => m.seq), [1,2]);
    assert.equal(first.latestSeq, 3);
    assert.equal(first.hasMore, true);
    assert.equal((await request(url, b.accessToken)).status, 404);
    assert.equal((await request(url + "&afterSeq=-1", a.accessToken)).status, 400);
    closeDatabaseForTest();
    const last = await json(request(url + "&afterSeq=2", a.accessToken));
    assert.equal(last.messages[0].text, "c");
    assert.equal(last.hasMore, false);
    const empty = conv("web:seed");
    updateAgentBinding(empty.key, "claude", { sessionId: "legacy" });
    const seeded = await json(request("/api/sync/delta?convKey=web:seed&afterSeq=0", a.accessToken));
    assert.equal(seeded.messages[0].text, "旧会话");
    assert.equal(seeded.latestSeq, 1);
    const ws = connect(a.accessToken);
    const hello = await frame(ws, "hello");
    assert.deepEqual(hello.serverIdentity, identity);
    assert.equal(first.epoch, hello.epoch);
    const replay = frame(ws, "replay");
    ws.send(JSON.stringify({ t: "sub", key, epoch: "previous", since: 1 }));
    assert.equal((await replay).reset, true);
    assert.equal((await replay).latestConvSeq, 3);
    ws.close();
  });

  await t.test("WS 重发只派发一次，格式不合法被拒绝，失败可修正重试", async () => {
    const ws = connect(a.accessToken);
    await frame(ws, "hello");
    let rid = 0;
    function send(clientMsgId: unknown, text = "test-send") {
      const result = frame(ws, "ack", ++rid);
      ws.send(JSON.stringify({ t: "send", key, text, clientMsgId, rid }));
      return result;
    }
    for (const bad of ["", "bad/name", "a".repeat(129), null, 2]) assert.equal((await send(bad)).ok, false);
    const id = "mac.1:msg-1";
    assert.equal((await send(id, "")).ok, false);
    const [one, two] = await Promise.all([send(id), send(id)]);
    assert.equal(one.clientMsgId, id);
    assert.equal(one.ok, true);
    assert.equal(two.deduplicated, true);
    await waitFor(() => runs.length > 0 && !hub.isBusy(key));
    assert.equal(runs.length, 1);
    assert.equal((await send(id)).deduplicated, true);
    ws.close();
  });

  await t.test("群聊幂等返回原消息和任务，增量分页与话题隔离", async () => {
    const bot = createBot(admin.id, { expertId: "claude", name: "测试", soul: "测试助手" }, ["claude"]);
    const channel = createBotChannel(admin.id, { name: "原生群", cwd: root, botIds: [bot.id] }, ["claude"]);
    const url = "/api/channels/" + channel.id + "/messages";
    const body = { text: "群组消息", clientMsgId: "mac.1:msg-1" };
    assert.equal((await request(url, a.accessToken, { ...body, clientMsgId: "a b" })).status, 400);
    const [first, second] = await Promise.all([json(request(url, a.accessToken, body)), json(request(url, a.accessToken, body))]);
    assert.equal(first.userMessage.id, second.userMessage.id);
    assert.deepEqual(first.taskIds, second.taskIds);
    assert.equal([first, second].filter(x => x.deduplicated).length, 1);
    assert.equal((await request(url, b.accessToken, body)).status, 403);
    await waitFor(() => listChannelMessages(channel.id).some(m => m.authorKind === "bot" && m.status === "completed"));
    assert.equal(runs.length, 2);
    const delta = "/api/sync/channels/" + channel.id + "/delta";
    assert.equal((await request(delta, b.accessToken)).status, 403);
    const messages = await json(request(delta + "?afterSeq=0&limit=1", a.accessToken));
    assert.equal(messages.hasMore, true);
    const last = await json(request(delta + "?afterSeq=" + messages.messages[0].seq + "&topicId=main", a.accessToken));
    assert.equal(last.hasMore, false);
    assert.equal(last.messages.at(-1).seq, last.latestSeq);
    assert.deepEqual((await json(request(delta + "?topicId=other", a.accessToken))).messages, []);

    // Streaming message overlay: /api/sync/channels/:id/delta MUST return live in-memory text & steps
    // while status === "streaming", never an empty SQLite placeholder row.
    holdStream = null;
    await json(request(url, a.accessToken, { text: "__HOLD_STREAM__", clientMsgId: "mac.1:msg-stream" }));
    await waitFor(() => holdStream !== null);
    const liveDelta = await json(request(delta + "?afterSeq=0&limit=50", a.accessToken));
    const streamingMsg = liveDelta.messages.find((m: any) => m.authorKind === "bot" && m.status === "streaming");
    assert.ok(streamingMsg, "expected active streaming message in channel delta");
    assert.equal(streamingMsg.text, "前半段流式回复内容");
    assert.deepEqual(streamingMsg.steps, [{ kind: "tool", text: "swift test" }]);
    const release = holdStream as (() => void) | null;
    holdStream = null;
    release?.();
    await waitFor(() => listChannelMessages(channel.id).some(m => m.id === streamingMsg.id && m.status === "completed"));
    const doneDelta = await json(request(delta + "?afterSeq=0&limit=50", a.accessToken));
    const doneMsg = doneDelta.messages.find((m: any) => m.id === streamingMsg.id);
    assert.equal(doneMsg.status, "completed");
    assert.equal(doneMsg.text, "前半段流式回复内容\n最终完整回复");
  });

  await t.test("登录失效、退出、改密、停用及删除用户立即断连", async () => {
    for (const op of ["logout", "password", "disabled", "remove"]) {
      const user = createUser({ name: "test-" + op, password });
      const session = await login(user.name);
      const ws = connect(session.accessToken);
      await frame(ws, "hello");
      const close = once(ws, "close");
      if (op === "logout") await json(request("/api/auth/device/logout", session.accessToken, {}));
      if (op === "password") patchUser(user.id, { password: "new-password" });
      if (op === "disabled") patchUser(user.id, { disabled: true });
      if (op === "remove") removeUser(user.id);
      assert.equal((await close)[0], 4401);
      assert.ok(sql("SELECT revoked_at FROM device_sessions WHERE id=?").get(session.deviceId)?.revoked_at);
      assert.equal((await refresh(session.refreshToken)).status, 401);
    }
  });

  await t.test("多端点规范化、落盘、目录透传及单地址兼容", async () => {
    const endpoints = [{ kind: "lan", url: "http://192.168.1.2:8800/", label: "内网", priority: 1 }];
    const fields = { url: "nas.example.com", serverId: identity.serverId };
    const clean = (value: unknown) => cleanServers({ list: [{ ...fields, endpoints: value }, { url: "legacy.example.com" }] }, config().servers);
    for (const url of ["file:///home", "https://a:b@example.com", "https://example.com/path", "http://"]) {
      assert.throws(() => clean([{ kind: "lan", url }]));
    }
    assert.throws(() => clean([{ kind: "bad", url: fields.url }]));
    assert.throws(() => clean([...endpoints, ...endpoints]));
    const servers = clean(endpoints);
    saveConfig({ ...structuredClone(config()), servers });
    loadConfig();
    const list = (await json(request("/api/servers/directory", a.accessToken))).list;
    assert.deepEqual(list[0].endpoints, [{ ...endpoints[0], url: "http://192.168.1.2:8800" }]);
    assert.equal(list[0].serverId, identity.serverId);
    assert.equal(list[1].endpoints[0].url, list[1].url);
  });

  await t.test("设备登录与网页登录共用失败限流", async () => {
    const body = { name: "admin", password: "incorrect", deviceName: "test", platform: "ios" };
    for (let i = 0; i < 5; i++) {
      assert.equal((await request("/api/auth/device/login", "", body)).status, 403);
    }
    assert.equal((await request("/api/login", "", { name: "admin", password })).status, 429);
    assert.equal((await request("/api/auth/device/login", "", body)).status, 429);
  });

  await t.test("幂等占位按账号和作用域隔离，过期自动清理", () => {
    claimMessage("u", "c", "msg").complete({ id: "saved" });
    assert.equal(claimMessage("u", "c", "msg").duplicate?.id, "saved");
    assert.equal(claimMessage("u2", "c", "msg").duplicate, undefined);
    assert.equal(claimMessage("u", "c2", "msg").duplicate, undefined);
    pruneIdempotency(Date.now() + 86400001);
    assert.equal(claimMessage("u", "c", "msg").duplicate, undefined);
  });
});

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("等待消息完成超时");
}
