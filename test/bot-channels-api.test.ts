import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-bot-channels-api-"));
process.env.AGENT_LOFT_HOME = home;

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { createUser } = await import("../src/core/users.js");
const { createSession } = await import("../src/channels/web/auth.js");
const { resolveNoticeTarget, startWeb, stopWeb } = await import("../src/channels/web/server.js");
const { hub } = await import("../src/core/hub.js");
const { startBotChannelOrchestrator, stopBotChannelOrchestrator } = await import("../src/core/bot-channel-orchestrator.js");
loadConfig();

test("Bot 频道 REST API 端到端流程（创建、成员、消息、状态本、记忆、定时任务、共享权限与重置压缩）", { timeout: 25_000 }, async (t) => {
  const root = path.join(home, "workspace");
  fs.mkdirSync(root, { recursive: true });
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  const base = `http://127.0.0.1:${port}`;
  saveConfig({ ...structuredClone(config()), workspaceRoot: root, web: { ...config().web, host: "127.0.0.1", port, quotaEnabled: false } });

  let holdApiTurn = false;
  let releaseApiTurn: (() => void) | null = null;
  hub.registerDriver({
    id: "claude",
    label: "FakeClaude",
    capabilities: { effort: false, fork: false, cost: false, streaming: true },
    start: async () => {},
    stop: async () => {},
    createSession: (_opts, events) => ({
      sessionId: "fake-api-sid",
      send(input) {
        const done = () => {
          events.onSessionId("fake-api-sid");
          events.onTurnStart?.();
          events.onResult({ text: `API回复：${input.text.slice(-40)}`, durationMs: 5 });
        };
        if (holdApiTurn) {
          releaseApiTurn = done;
          setTimeout(() => {
            events.onSessionId("fake-api-sid");
            events.onTurnStart?.();
          }, 5);
          return;
        }
        setTimeout(done, 10);
      },
      async interrupt() {
        releaseApiTurn = null;
        events.onError(new Error("interrupted"));
      },
      async setModel() {},
      describeRuntime: async () => ({}),
      dispose: async () => {},
    }),
    listSessions: async () => [],
    sessionExists: async () => true,
    readHistory: async () => [],
    listModels: async () => [],
    catalog: async () => [],
    defaults: async () => ({}),
    statusLines: async () => [],
    diagnose: () => ({ kind: "x", chatMessage: "x", consoleHint: "" }),
  });

  startBotChannelOrchestrator();
  t.after(() => stopBotChannelOrchestrator());

  const admin = createUser({ name: "ch-api-admin", password: "password-1", role: "admin" });
  const member = createUser({ name: "ch-api-member", password: "password-1" });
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

  // 1. 先创建两个 Bot
  const b1 = ((await (await req("POST", "/api/bots", { expertId: "claude", name: "架构师" })).json()) as { bot: { id: string } }).bot;
  const b2 = ((await (await req("POST", "/api/bots", { expertId: "claude", name: "测试员" })).json()) as { bot: { id: string } }).bot;

  // 2. 创建频道
  const createRes = await req("POST", "/api/channels", {
    name: "核心项目组",
    title: "负责主仓迭代",
    instructions: "所有代码修改必须附带单测",
    cwd: root,
    botIds: [b1.id],
    leadBotId: b1.id,
    isolated: true,
    autoRoute: true,
  });
  assert.equal(createRes.status, 201);
  const { channel } = (await createRes.json()) as { channel: { id: string; name: string; botCount: number } };
  assert.ok(channel.id.startsWith("ch_"));
  assert.equal(channel.botCount, 1);

  // 3. 未邀请时，member 无权查看或发消息
  assert.equal((await req("GET", `/api/channels/${channel.id}`, undefined, memberCookie)).status, 404);
  assert.equal((await req("POST", `/api/channels/${channel.id}/messages`, { text: "hi" }, memberCookie)).status, 400);

  // 4. 添加第二个 Bot 到频道
  const addBotRes = await req("POST", `/api/channels/${channel.id}/bots`, { botId: b2.id, roleNote: "负责回归测试" });
  assert.equal(addBotRes.status, 200);
  const afterAddBot = (await addBotRes.json()) as { channel: { botCount: number } };
  assert.equal(afterAddBot.channel.botCount, 2);

  // 5. 上传附件并发送频道消息
  const uploadRes = await fetch(`${base}/api/channels/${channel.id}/upload?name=spec.txt`, {
    method: "POST",
    headers: { Cookie: adminCookie, Origin: base, "Content-Type": "text/plain" },
    body: "hello spec",
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = (await uploadRes.json()) as { id: string; path: string };

  const sendRes = await req("POST", `/api/channels/${channel.id}/messages`, {
    text: "@测试员 请检查这份规格",
    uploads: [uploaded.id],
  });
  assert.equal(sendRes.status, 200);
  const sent = (await sendRes.json()) as { dispatchedBotIds: string[] };
  assert.deepEqual(sent.dispatchedBotIds, [b2.id]);
  await new Promise((r) => setTimeout(r, 60));

  // 6. 频道状态本、专属记忆、频道定时任务
  assert.equal((await req("PUT", `/api/channels/${channel.id}/notebook`, { content: "本周目标：上线频道功能" })).status, 200);
  const memRes = await req("POST", `/api/channels/${channel.id}/memories`, { text: "使用 node:test 跑单测" });
  assert.equal(memRes.status, 201);
  const taskRes = await req("POST", `/api/channels/${channel.id}/tasks`, {
    title: "每日构建巡检",
    prompt: "跑一下测试看有没有红灯",
    schedule: { kind: "daily", time: "09:00" },
    botId: b2.id,
  });
  assert.equal(taskRes.status, 201);

  // 7. 邀请 member 加入多人共享频道，member 可访问详情与附件，也能看到 bootstrap 中的 botChannels
  assert.equal((await req("POST", `/api/channels/${channel.id}/members`, { userId: member.id })).status, 200);
  const memberDetailRes = await req("GET", `/api/channels/${channel.id}`, undefined, memberCookie);
  assert.equal(memberDetailRes.status, 200);
  const memberFileRes = await req("GET", `/api/file?path=${encodeURIComponent(uploaded.path)}`, undefined, memberCookie);
  assert.equal(memberFileRes.status, 200);

  const bootRes = await req("GET", "/api/bootstrap", undefined, memberCookie);
  const boot = (await bootRes.json()) as { botChannels: Array<{ id: string; bots: Array<{ convKey: string }> }> };
  const foundBootCh = boot.botChannels.find((c) => c.id === channel.id);
  assert.ok(foundBootCh);
  // 频道成员底层会话的通知目标应映射到对应频道而非底层单 Bot 会话
  const chBotConvKey = foundBootCh.bots[0]!.convKey;
  assert.deepEqual(resolveNoticeTarget(chBotConvKey), {
    key: `channel/${channel.id}`,
    url: `/#channel/${encodeURIComponent(channel.id)}`,
    channelId: channel.id,
  });
  assert.deepEqual(resolveNoticeTarget("web:normal-conv"), {
    key: "web:normal-conv",
    url: "/#web%3Anormal-conv",
  });

  // 7.5 排队、撤销排队与插队（打断并发送）REST API
  holdApiTurn = true;
  const firstRes = await req("POST", `/api/channels/${channel.id}/messages`, { text: "@架构师 第一条占位" });
  assert.equal(firstRes.status, 200);
  await new Promise((r) => setTimeout(r, 25));

  const cancelTargetRes = await req("POST", `/api/channels/${channel.id}/messages`, { text: "@架构师 待撤销排队" });
  assert.equal(cancelTargetRes.status, 200);
  const cancelTarget = (await cancelTargetRes.json()) as { userMessage: { id: string; status: string } };
  assert.equal(cancelTarget.userMessage.status, "queued");

  const jumpTargetRes = await req("POST", `/api/channels/${channel.id}/messages`, { text: "@架构师 待插队执行" });
  assert.equal(jumpTargetRes.status, 200);
  const jumpTarget = (await jumpTargetRes.json()) as { userMessage: { id: string; status: string } };
  assert.equal(jumpTarget.userMessage.status, "queued");

  const canceledRes = await req("POST", `/api/channels/${channel.id}/messages/${cancelTarget.userMessage.id}/cancel-queued`, {});
  assert.equal(canceledRes.status, 200);
  const canceledBody = (await canceledRes.json()) as { ok: boolean; draft: { text: string } };
  assert.equal(canceledBody.draft.text, "@架构师 待撤销排队");

  holdApiTurn = false;
  const jumpedRes = await req("POST", `/api/channels/${channel.id}/messages/${jumpTarget.userMessage.id}/jump`, {});
  assert.equal(jumpedRes.status, 200);
  const jumpedBody = (await jumpedRes.json()) as { ok: boolean; jumped: boolean };
  assert.equal(jumpedBody.jumped, true);
  await new Promise((r) => setTimeout(r, 80));

  // 8. 压缩上下文 & 开启新对话 & 删除频道
  assert.equal((await req("POST", `/api/channels/${channel.id}/compact`, {})).status, 200);
  assert.equal((await req("POST", `/api/channels/${channel.id}/reset`, {})).status, 200);
  assert.equal((await req("DELETE", `/api/channels/${channel.id}`, undefined, memberCookie)).status, 400);
  assert.equal((await req("DELETE", `/api/channels/${channel.id}`)).status, 200);
});
