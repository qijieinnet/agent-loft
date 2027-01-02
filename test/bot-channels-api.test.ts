import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { WebSocket } from "ws";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-bot-channels-api-"));
process.env.AGENT_LOFT_HOME = home;

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { createUser } = await import("../src/core/users.js");
const { createSession } = await import("../src/channels/web/auth.js");
const { resolveNoticeTarget, startWeb, stopWeb } = await import("../src/channels/web/server.js");
const { hub } = await import("../src/core/hub.js");
const { startBotChannelOrchestrator, stopBotChannelOrchestrator } = await import("../src/core/bot-channel-orchestrator.js");
loadConfig();

test("Bot 群组 REST API 端到端流程（创建、成员、消息、状态本、记忆、定时任务、共享权限与重置压缩）", { timeout: 25_000 }, async (t) => {
  const root = path.join(home, "workspace");
  fs.mkdirSync(root, { recursive: true });
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  const base = `http://127.0.0.1:${port}`;
  saveConfig({ ...structuredClone(config()), workspaceRoot: root, web: { ...config().web, host: "127.0.0.1", port, quotaEnabled: false } });

  let resolveCancel!: () => void;
  const cancelled = new Promise<void>(resolve => { resolveCancel = resolve; });
  let quickPrompt = "";
  let holdApiTurn = false;
  const steers: string[] = [];
  let onLive!: () => void;
  const live = new Promise<void>(resolve => { onLive = resolve; });
  let releaseApiTurn: (() => void) | null = null;
  hub.registerDriver({
    id: "claude",
    label: "FakeClaude",
    capabilities: { effort: false, fork: false, cost: false, streaming: true },
    start: async () => {},
    stop: async () => {},
    async quickAsk(req, delta, signal) {
      quickPrompt = req.prompt;
      const { question } = JSON.parse(quickPrompt);
      delta("第");
      if (question === "出错") throw new Error("internal details");
      if (question === "取消") await new Promise<void>(resolve => {
        signal!.addEventListener("abort", () => { resolveCancel(); resolve(); });
      });
      delta("二");
      return { text: "第二", by: "FakeClaude" };
    },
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
            events.onTextDelta("正在核实");
            if (_opts.tasks?.channelId) onLive();
          }, 5);
          return;
        }
        setTimeout(done, 10);
      },
      steer(text) { steers.push(text); },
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

  await t.test("快速提问检查登录、输入、截断、SSE 正常及失败结束、客户端取消", async () => {
    const ask = (body: unknown, cookie = adminCookie) => req("POST", "/api/quick-ask", body, cookie);
    const valid = { selectedText: "摘录", question: "解释" };
    assert.equal((await ask(valid, "")).status, 401);
    for (const body of [null, {}, { ...valid, selectedText: " " }, { ...valid, question: 42 },
      { ...valid, history: [{ role: "system", text: "恶意" }] }]) {
      assert.equal((await ask(body)).status, 400);
    }
    assert.equal((await ask({ ...valid, convKey: "missing" })).status, 403);
    const response = await ask({ ...valid, selectedText: "字".repeat(4500), surroundingText: "文".repeat(4800),
      history: Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: String(i) })) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /text\/event-stream/);
    assert.equal(await response.text(), 'event: delta\ndata: {"delta":"第"}\n\nevent: delta\ndata: {"delta":"二"}\n\nevent: done\ndata: {"text":"第二","by":"FakeClaude"}\n\n');
    const prompt = JSON.parse(quickPrompt);
    assert.equal(prompt.selectedText.length, 4000);
    assert.equal(prompt.surroundingText.length, 4000);
    assert.equal(prompt.history.length, 6);
    assert.equal(prompt.history[0].text, "2");
    const failed = await (await ask({ ...valid, question: "出错" })).text();
    assert.match(failed, /event: error/);
    assert.doesNotMatch(failed, /internal details|event: done/);
    const reader = (await ask({ ...valid, question: "取消" })).body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: delta/);
    await reader.cancel();
    await cancelled;
  });

  // 1. 先创建两个 Bot
  const b1 = ((await (await req("POST", "/api/bots", { expertId: "claude", name: "架构师" })).json()) as { bot: { id: string } }).bot;
  const b2 = ((await (await req("POST", "/api/bots", { expertId: "claude", name: "测试员" })).json()) as { bot: { id: string } }).bot;

  await t.test("私聊停止和插队请求必须匹配活动输入", async () => {
    const { getBot } = await import("../src/core/bots.js");
    const key = getBot(b1.id)!.mainConvKey;
    const endpoint = `/api/conversations/${encodeURIComponent(key)}/action`;
    holdApiTurn = true;
    hub.send(key, { text: "私聊", attachments: [] }, { channel: "web", channelId: "web" });
    const token = hub.currentInputId(key);
    assert.ok(token);
    const hist = (await (await req("GET", `/api/conversations/${encodeURIComponent(key)}/history?limit=40`)).json()) as { turnId?: string };
    assert.equal(hist.turnId, token);
    for (const action of ["stop", "jump"]) {
      assert.equal((await req("POST", endpoint, { action })).status, 409);
      assert.equal((await req("POST", endpoint, { action, expectedTurnId: "旧轮次" })).status, 409);
    }
    assert.equal((await req("POST", endpoint, { action: "stop", expectedTurnId: token })).status, 200);
    holdApiTurn = false;
  });

  // 2. 创建群组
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

  // 2.5 单人管理员群组未绑飞书群时，支持「本会话全部允许」与「本会话允许此类操作」
  {
    const { interactions } = await import("../src/core/interactions.js");
    const { listConversationToolAllows } = await import("../src/core/approval-policy.js");
    const soloKey = `ch:${channel.id}:${b1.id}`;
    const p1 = interactions.create(soloKey, { kind: "approval", title: "运行命令：ls", detail: "ls", allowSession: true }, 10000);
    const c1 = interactions.listPending(soloKey)[0]!;
    assert.equal(c1.spec.kind === "approval" && c1.spec.allowSession, true);
    assert.equal(c1.spec.kind === "approval" && c1.spec.allowToolSession, true);
    assert.ok(interactions.decide(c1.id, "allow-tool-session", "admin"));
    assert.equal((await p1).settlement, "allow-once");
    assert.equal(listConversationToolAllows(soloKey).length, 1);

    const p2 = interactions.create(soloKey, { kind: "approval", title: "写入文件：a.ts", detail: "write", allowSession: true }, 10000);
    const c2 = interactions.listPending(soloKey)[0]!;
    assert.ok(interactions.decide(c2.id, "allow-session", "admin"));
    assert.equal((await p2).settlement, "allow-session");
  }

  await t.test("只允许群组本人按 Bot、话题和工具收回放行", async () => {
    const policy = await import("../src/core/approval-policy.js");
    const key = "ch:" + channel.id + ":" + b1.id;
    const grant = { actorId: admin.id, toolKey: "device:desktop", label: "桌面控制", by: "admin", category: "normal" as const };
    policy.allowToolForConversation(key, grant);
    const url = "/api/channels/" + channel.id;
    const del = url + "/session-allows?toolKey=device:desktop&botId=" + b1.id;
    assert.deepEqual((await (await req("GET", url)).json() as any).sessionAllows,
      [{ botId: b1.id, toolKey: grant.toolKey, label: grant.label }]);
    assert.equal((await req("DELETE", del, undefined, memberCookie)).status, 404);
    assert.equal((await req("DELETE", del + "&topicId=other")).status, 404);
    assert.equal((await req("DELETE", del)).status, 200);
    assert.equal(policy.isToolAllowedForConversation(key, grant.toolKey, { actorId: admin.id }), undefined);
    assert.equal((await req("DELETE", del)).status, 404);
  });

  // 3. 未邀请时，member 无权查看或发消息
  assert.equal((await req("GET", `/api/channels/${channel.id}`, undefined, memberCookie)).status, 404);
  assert.equal((await req("POST", `/api/channels/${channel.id}/messages`, { text: "hi" }, memberCookie)).status, 400);

  assert.equal((await req("POST", "/api/quick-ask", { selectedText: "摘录", question: "解释", channelId: channel.id }, memberCookie)).status, 403);

  // 4. 添加第二个 Bot 到群组
  const addBotRes = await req("POST", `/api/channels/${channel.id}/bots`, { botId: b2.id, roleNote: "负责回归测试" });
  assert.equal(addBotRes.status, 200);
  const afterAddBot = (await addBotRes.json()) as { channel: { botCount: number } };
  assert.equal(afterAddBot.channel.botCount, 2);

  // 5. 上传附件并发送群组消息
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

  // 6. 群组状态本、专属记忆、群组定时任务
  assert.equal((await req("PUT", `/api/channels/${channel.id}/notebook`, { content: "本周目标：上线群组功能" })).status, 200);
  const memRes = await req("POST", `/api/channels/${channel.id}/memories`, { text: "使用 node:test 跑单测" });
  assert.equal(memRes.status, 201);
  const taskRes = await req("POST", `/api/channels/${channel.id}/tasks`, {
    title: "每日构建巡检",
    prompt: "跑一下测试看有没有红灯",
    schedule: { kind: "daily", time: "09:00" },
    botId: b2.id,
  });
  assert.equal(taskRes.status, 201);

  // 7. 邀请 member 加入多人共享群组，member 可访问详情与附件，也能看到 bootstrap 中的 botChannels
  assert.equal((await req("POST", `/api/channels/${channel.id}/members`, { userId: member.id })).status, 200);
  {
    const { listConversationToolAllows } = await import("../src/core/approval-policy.js");
    assert.equal(listConversationToolAllows(`ch:${channel.id}:${b1.id}`).length, 0, "升级为多人群组后应清空已有会话同类工具放行");
  }
  const memberDetailRes = await req("GET", `/api/channels/${channel.id}`, undefined, memberCookie);
  assert.equal(memberDetailRes.status, 200);
  const memberFileRes = await req("GET", `/api/file?path=${encodeURIComponent(uploaded.path)}`, undefined, memberCookie);
  assert.equal(memberFileRes.status, 200);

  const bootRes = await req("GET", "/api/bootstrap", undefined, memberCookie);
  const boot = (await bootRes.json()) as { botChannels: Array<{ id: string; bots: Array<{ convKey: string }> }> };
  const foundBootCh = boot.botChannels.find((c) => c.id === channel.id);
  assert.ok(foundBootCh);
  // 群组成员底层会话的通知目标应映射到对应群组而非底层单 Bot 会话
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
  await live;
  for (const suffix of ["", "/messages"]) {
    const res = await req("GET", `/api/channels/${channel.id}${suffix}`);
    const data = await res.json() as { messages: Array<{ status: string; text: string }> };
    assert.equal(data.messages.find(m => m.status === "streaming")?.text, "正在核实");
  }

  const first = await firstRes.json() as { userMessage: { id: string }; taskIds: string[] };
  const baseTask = `/api/channels/${channel.id}/tasks/${first.taskIds[0]}`;
  const liveState = await (await req("GET", `/api/channels/${channel.id}`)).json() as { schedule: { canSteer: boolean; replyId: string }[] };
  assert.equal(liveState.schedule[0]?.canSteer, true);
  assert.equal((await req("DELETE", `/api/channels/${channel.id}/messages/${first.userMessage.id}`)).status, 409);
  assert.equal((await req("POST", baseTask + "/steer", { text: "补充", uploads: ["attachment"] })).status, 400);
  assert.equal((await req("POST", baseTask + "/stop", {}, memberCookie)).status, 400);
  assert.equal((await req("POST", baseTask + "/steer", { text: "越权" }, memberCookie)).status, 400);
  assert.equal((await req("POST", baseTask + "/steer", { text: "改成最近一周" })).status, 200);
  assert.deepEqual(steers, ["改成最近一周"]);
  const { interactions } = await import("../src/core/interactions.js");
  const approval = interactions.create(chBotConvKey, { kind: "approval", title: "仅发起人", detail: "测试" }, 10000);
  const card = interactions.listPending(chBotConvKey)[0]!;
  assert.equal(interactions.decide(card.id, "allow-session", "测试"), undefined);
  assert.equal(interactions.decide(card.id, "allow-always", "测试"), undefined);
  const cards = async (cookie: string) => (await (await req("GET", `/api/channels/${channel.id}`, undefined, cookie)).json() as { pending: {id: string}[] }).pending;
  assert.equal((await cards(memberCookie)).length, 0);
  assert.equal((await cards(adminCookie))[0]?.id, card.id);
  const decide = async (cookie: string, op: string, id = card.id, decision = "deny") => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: base, headers: { Cookie: cookie } });
    try {
      await once(ws, "message");
      const answer = new Promise<boolean>(resolve => ws.on("message", raw => {
        const m = JSON.parse(raw.toString());
        if (m.t === "ack" && m.rid === "check") resolve(m.ok);
      }));
      ws.send(JSON.stringify({ t: "ix", rid: "check", op, id, decision }));
      return await answer;
    } finally { ws.terminate(); }
  };
  assert.equal(await decide(memberCookie, "decide"), false);
  assert.equal(await decide(memberCookie, "skip"), false);
  assert.ok(interactions.isPending(card.id));
  assert.equal(await decide(adminCookie, "decide"), true);
  assert.equal((await approval).settlement, "deny");
  const regular = { kind: "approval" as const, title: "运行命令", detail: "ls", scopedApproval: true };
  const scoped = interactions.create(chBotConvKey, regular, 10000, 33);
  const scopedId = interactions.listPending(chBotConvKey)[0]!.id;
  assert.equal(await decide(memberCookie, "decide", scopedId, "allow-actor-session"), false);
  assert.equal(await decide(adminCookie, "decide", scopedId, "allow-actor-session"), true);
  assert.equal((await scoped).settlement, "allow-once");
  assert.equal((await interactions.create(chBotConvKey, regular, 10000, 33)).settlement, "allow-once");
  assert.equal((await req("POST", `/api/channels/${channel.id}/stop`, { all: true })).status, 400);
  assert.equal((await req("POST", `/api/channels/${channel.id}/stop`, { all: true, confirm: channel.id }, memberCookie)).status, 400);
  assert.equal((await req("POST", `/api/conversations/${encodeURIComponent(chBotConvKey)}/action`, { action: "stop" }, memberCookie)).status, 403);
  const queuedUploadRes = await fetch(`${base}/api/channels/${channel.id}/upload?name=${encodeURIComponent("spec.txt")}`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "text/plain" },
    body: Buffer.from("queued attachment body"),
  });
  assert.equal(queuedUploadRes.status, 200);
  const queuedUpload = (await queuedUploadRes.json()) as { id: string; name: string };
  const cancelTargetRes = await req("POST", `/api/channels/${channel.id}/messages`, {
    text: "@架构师 待撤销排队", replyToId: first.userMessage.id, quoteText: "占位", uploads: [queuedUpload.id],
  });
  assert.equal(cancelTargetRes.status, 200);
  const cancelTarget = (await cancelTargetRes.json()) as { userMessage: { id: string; status: string; quoteText: string } };
  assert.equal(cancelTarget.userMessage.quoteText, "占位");
  assert.equal(cancelTarget.userMessage.status, "queued");

  const jumpTargetRes = await req("POST", `/api/channels/${channel.id}/messages`, { text: "@架构师 待插队执行" });
  assert.equal(jumpTargetRes.status, 200);
  const jumpTarget = (await jumpTargetRes.json()) as { userMessage: { id: string; status: string } };
  assert.equal(jumpTarget.userMessage.status, "queued");

  const canceledRes = await req("POST", `/api/channels/${channel.id}/messages/${cancelTarget.userMessage.id}/cancel-queued`, {});
  assert.equal(canceledRes.status, 200);
  const canceledBody = (await canceledRes.json()) as {
    ok: boolean;
    draft: { text: string; quoteText: string; uploads?: { id: string; name: string; kind: string; size?: number; path?: string }[]; missing?: number };
  };
  assert.equal(canceledBody.draft.quoteText, "占位");
  assert.equal(canceledBody.draft.text, "@架构师 待撤销排队");
  assert.equal(canceledBody.draft.missing, 0);
  assert.equal(canceledBody.draft.uploads?.length, 1);
  assert.equal(canceledBody.draft.uploads?.[0]?.name, "spec.txt");
  assert.ok(canceledBody.draft.uploads?.[0]?.id.startsWith("cu_"));
  assert.ok(canceledBody.draft.uploads?.[0]?.path);

  holdApiTurn = false;
  const jumpedRes = await req("POST", `/api/channels/${channel.id}/messages/${jumpTarget.userMessage.id}/jump`, { blockerIds: [liveState.schedule[0]!.replyId] });
  assert.equal(jumpedRes.status, 200);
  const jumpedBody = (await jumpedRes.json()) as { ok: boolean; jumped: boolean };
  assert.equal(jumpedBody.jumped, true);
  assert.equal((await req("POST", baseTask + "/steer", { text: "过期" })).status, 400);
  assert.equal(steers.length, 1);
  await new Promise((r) => setTimeout(r, 80));

  await t.test("群组话题 REST、消息过滤、未读汇总与通知定位", async () => {
    const path = `/api/channels/${channel.id}`;
    const get = async (suffix: string) => (await req("GET", path + suffix, undefined, memberCookie)).json() as Promise<{
      channel: { canReadOnlyTopic: boolean; archivedTopicCount: number; topics: { title: string; unreadCount: number }[] };
      messages: { topicId?: string; convKey?: string }[];
      topics: { id: string; canDelete: boolean }[];
    }>;
    const created = await req("POST", path + "/topics", { mode: "ask" });
    assert.equal(created.status, 200);
    const { topic: { id } } = await created.json() as { topic: { id: string } };
    const route = path + "/topics/" + id;
    assert.equal((await req("POST", path + "/messages", { topicId: id, text: "测试问答", targetBotIds: [b1.id] })).status, 200);
    const view = await get("?topicId=" + id);
    assert.equal(view.channel.canReadOnlyTopic, true);
    assert.equal(view.channel.topics[0]?.title, "测试问答");
    assert.ok(view.channel.topics[0]!.unreadCount > 0);
    assert.ok(view.messages.length && view.messages.every(m => m.topicId === id));
    assert.equal(resolveNoticeTarget(view.messages.find(m => m.convKey)!.convKey!).url, `/#channel/${channel.id}/${id}`);
    assert.ok((await get("/messages?topicId=main")).messages.every(m => !m.topicId));
    assert.ok((await get("?topicId=")).messages.every(m => !m.topicId));
    assert.ok((await get("/messages")).messages.some(m => m.topicId === id));
    assert.equal((await req("POST", path + "/read", { topicId: id }, memberCookie)).status, 200);
    assert.equal((await get("")).channel.topics[0]?.unreadCount, 0);
    assert.equal((await req("DELETE", route, undefined, memberCookie)).status, 400);
    assert.equal((await req("PATCH", route, { archived: true }, memberCookie)).status, 200);
    assert.equal((await get("")).channel.archivedTopicCount, 1);
    const archived = await get("/topics?archived=1");
    assert.equal(archived.topics[0]?.id, id);
    assert.equal(archived.topics[0]?.canDelete, false);
    assert.equal((await req("PATCH", route, { archived: false, title: "恢复" })).status, 200);
    assert.equal((await get("")).channel.topics[0]?.title, "恢复");
    assert.equal((await req("DELETE", route)).status, 200);
    assert.equal((await get("/topics")).topics.length, 0);
  });

  // 8. 压缩上下文 & 开启新对话 & 删除群组
  assert.equal((await req("POST", `/api/channels/${channel.id}/compact`, {})).status, 200);
  assert.equal((await req("POST", `/api/channels/${channel.id}/reset`, {})).status, 200);
  assert.equal((await req("DELETE", `/api/channels/${channel.id}`, undefined, memberCookie)).status, 400);
  assert.equal((await req("DELETE", `/api/channels/${channel.id}`)).status, 200);
});
