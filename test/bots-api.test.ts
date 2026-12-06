import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-bots-api-"));
process.env.AGENT_LOFT_HOME = home;

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { createUser } = await import("../src/core/users.js");
const { createSession } = await import("../src/channels/web/auth.js");
const { startWeb, stopWeb } = await import("../src/channels/web/server.js");
const { hub } = await import("../src/core/hub.js");
loadConfig();

test("Bot REST API + Webhook 端到端流程（个人 + 多人共享）", { timeout: 25_000 }, async (t) => {
  const root = path.join(home, "workspace");
  fs.mkdirSync(root, { recursive: true });
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  const base = `http://127.0.0.1:${port}`;
  saveConfig({ ...structuredClone(config()), workspaceRoot: root, web: { ...config().web, host: "127.0.0.1", port, quotaEnabled: false } });

  hub.registerDriver({
    id: "claude",
    label: "FakeClaude",
    capabilities: { effort: false, fork: false, cost: false, streaming: false },
    start: async () => {},
    stop: async () => {},
    createSession: () => {
      throw new Error("不该在此测试中拉起真实引擎");
    },
    listSessions: async () => [],
    sessionExists: async () => true,
    readHistory: async () => [],
    listModels: async () => [],
    catalog: async () => [],
    defaults: async () => ({}),
    statusLines: async () => [],
    diagnose: () => ({ kind: "x", chatMessage: "x", consoleHint: "" }),
  });

  const admin = createUser({ name: "api-admin", password: "password-1", role: "admin" });
  const member = createUser({ name: "api-member", password: "password-1" });
  const adminCookie = `aim_session=${createSession(admin.id, "127.0.0.1", "test")}`;
  const memberCookie = `aim_session=${createSession(member.id, "127.0.0.1", "test")}`;

  await startWeb();
  t.after(() => stopWeb());

  const req = (method: string, url: string, body?: unknown, cookie = adminCookie) =>
    fetch(`${base}${url}`, {
      method,
      headers: { Cookie: cookie, Origin: base, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // 1. 创建个人 Bot
  const createdRes = await req("POST", "/api/bots", { expertId: "claude", name: "运维管家", soul: "先给结论", isPrimary: true });
  assert.equal(createdRes.status, 201);
  const { bot } = (await createdRes.json()) as { bot: { id: string; mainConvKey: string; isPrimary: boolean } };
  assert.ok(bot.id.startsWith("bot_"));
  assert.equal(bot.isPrimary, true);

  // 2. 未共享时，member 看不到也不能修改 admin 的 Bot
  assert.equal((await req("GET", `/api/bots/${bot.id}`, undefined, memberCookie)).status, 404);
  assert.equal((await req("DELETE", `/api/bots/${bot.id}`, undefined, memberCookie)).status, 404);

  // 3. 邀请 member 共享，自动创建 sharedConvKey
  const addMemRes = await req("POST", `/api/bots/${bot.id}/members`, { userId: member.id });
  assert.equal(addMemRes.status, 201);
  const added = (await addMemRes.json()) as { bot: { sharedConvKey?: string; isShared: boolean } };
  assert.equal(added.bot.isShared, true);
  assert.ok(added.bot.sharedConvKey);

  // 4. bootstrap 返回 personalBots 给双方
  const bootMember = (await (await req("GET", "/api/bootstrap", undefined, memberCookie)).json()) as { personalBots: { id: string; isShared: boolean }[] };
  assert.equal(bootMember.personalBots.length, 1);
  assert.equal(bootMember.personalBots[0]!.id, bot.id);

  // 5. member 可以读写 Notebook 和开启个人私聊
  const nbRes = await req("PUT", `/api/bots/${bot.id}/notebook`, { content: "已接手今晚值班" }, memberCookie);
  assert.equal(nbRes.status, 200);
  const dmRes = await req("POST", `/api/bots/${bot.id}/dm`, {}, memberCookie);
  assert.equal(dmRes.status, 200);
  const { key: dmKey } = (await dmRes.json()) as { key: string };
  assert.ok(dmKey.startsWith("web:bot-dm-"));

  // 6. 创建 Webhook Trigger 并测试 Bearer 鉴权 + 幂等去重
  const trgRes = await req("POST", `/api/bots/${bot.id}/triggers`, {
    name: "告警接入",
    kind: "webhook",
    mode: "record_only",
    config: { dedupPath: "id", statusPath: "status", matchOp: "equals", matchValue: "down" },
  });
  assert.equal(trgRes.status, 201);
  const { trigger, secret } = (await trgRes.json()) as { trigger: { id: string }; secret: string };
  assert.ok(secret);

  // 错误 token -> 401
  const badHook = await fetch(`${base}/api/bot-hooks/${trigger.id}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${"a".repeat(64)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "e1", status: "down" }),
  });
  assert.equal(badHook.status, 401);

  // 正确 token -> 200 accepted
  const okHook = await fetch(`${base}/api/bot-hooks/${trigger.id}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "e1", status: "down", message: "节点失联" }),
  });
  assert.equal(okHook.status, 200);
  assert.equal(((await okHook.json()) as { accepted: boolean }).accepted, true);

  // 重复事件 -> 200 accepted:false duplicate
  const dupHook = await fetch(`${base}/api/bot-hooks/${trigger.id}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "e1", status: "down", message: "节点失联" }),
  });
  assert.equal(dupHook.status, 200);
  assert.deepEqual(await dupHook.json(), { accepted: false, reason: "duplicate" });

  // 7. Bot 专属记忆增删
  const memAdd = await req("POST", `/api/bots/${bot.id}/memories`, { text: "主数据库位于 10.0.0.5" });
  assert.equal(memAdd.status, 201);
  const { item } = (await memAdd.json()) as { item: { id: string } };
  // 普通成员不能删共享记忆
  assert.equal((await req("DELETE", `/api/bots/${bot.id}/memories/${item.id}`, undefined, memberCookie)).status, 403);
  assert.equal((await req("DELETE", `/api/bots/${bot.id}/memories/${item.id}`, undefined, adminCookie)).status, 200);

  // 8. member 退出共享后无法再访问
  assert.equal((await req("DELETE", `/api/bots/${bot.id}/members/${member.id}`, undefined, memberCookie)).status, 200);
  assert.equal((await req("GET", `/api/bots/${bot.id}`, undefined, memberCookie)).status, 404);
});
