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

  let launched: import("../src/core/types.js").SessionOptions | undefined;
  hub.registerDriver({
    id: "claude",
    label: "FakeClaude",
    capabilities: { effort: false, fork: false, cost: false, streaming: false },
    start: async () => {},
    stop: async () => {},
    createSession: opts => {
      launched = opts;
      throw new Error("测试驱动已捕获启动配置");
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
  const { createMcp } = await import("../src/core/mcp.js");
  const mcp = createMcp(admin.id, { type: "http", name: "bot_notes", url: "https://notes.example/mcp" });
  const { createSkill } = await import("../src/core/skills.js");
  const { skillScope } = await import("../src/core/skills-bridge.js");
  const skill = createSkill(admin.id, { name: "bot-notes", description: "Bot 笔记", body: "整理笔记" }, "manual");
  createSkill(admin.id, { name: "other-skill", description: "其他技能", body: "其他任务" }, "manual");
  const tools = { skills: [skill.id], mcp: [mcp.id] };
  const createdRes = await req("POST", "/api/bots", { engine: "claude", tools, name: "运维管家", soul: "先给结论", isPrimary: true });
  assert.equal(createdRes.status, 201);
  const { bot } = (await createdRes.json()) as { bot: { id: string; mainConvKey: string; isPrimary: boolean } };
  assert.ok(bot.id.startsWith("bot_"));
  assert.throws(() => hub.session(bot.mainConvKey), /测试驱动已捕获/);
  assert.deepEqual(Object.keys(launched!.builtinMcp!.mcp), ["bot_notes"]);
  assert.equal(launched!.builtinMcp!.inheritMachine, false);
  assert.equal(launched!.expert, undefined);
  assert.deepEqual(launched!.skills?.list.map(s => s.name), ["bot-notes"]);
  assert.deepEqual(skillScope(admin.id, bot.mainConvKey), new Set([skill.id]));
  assert.equal(launched!.skills?.machineSkills, false);
  assert.equal((await req("PATCH", `/api/bots/${bot.id}`, { tools: { skills: ["invalid"], mcp: [] } })).status, 400);
  assert.equal((await req("POST", "/api/bots", { engine: "unknown" })).status, 400);
  assert.equal(bot.isPrimary, true);

  // 2. 未共享时，member 看不到也不能修改 admin 的 Bot
  assert.equal((await req("GET", `/api/bots/${bot.id}`, undefined, memberCookie)).status, 404);
  assert.equal((await req("DELETE", `/api/bots/${bot.id}`, undefined, memberCookie)).status, 404);

  // 3. 邀请 member 共享：不再创建 sharedConvKey，直接为 member 创建专属私聊 dmConvKey
  const addMemRes = await req("POST", `/api/bots/${bot.id}/members`, { userId: member.id });
  assert.equal(addMemRes.status, 201);
  const added = (await addMemRes.json()) as { bot: { sharedConvKey?: string; isShared: boolean } };
  assert.equal(added.bot.isShared, true);
  assert.equal(added.bot.sharedConvKey, undefined);

  // 4. bootstrap 返回 personalBots 给双方，成员默认进入自己的私聊
  const bootMember = (await (await req("GET", "/api/bootstrap", undefined, memberCookie)).json()) as { personalBots: { id: string; isShared: boolean; dmConvKey?: string; defaultConvKey: string }[] };
  assert.equal(bootMember.personalBots.length, 1);
  assert.equal(bootMember.personalBots[0]!.id, bot.id);
  const dmKey = bootMember.personalBots[0]!.dmConvKey!;
  assert.ok(dmKey.startsWith("web:bot-dm-"));
  assert.equal(bootMember.personalBots[0]!.defaultConvKey, dmKey);

  // 5. member 读写自己的独立 Notebook（不污染 admin）、可自定义自己的工具配置且不能取得所有者私有 MCP
  const nbRes = await req("PUT", `/api/bots/${bot.id}/notebook`, { content: "成员自己的值班记录" }, memberCookie);
  assert.equal(nbRes.status, 200);
  const adminNb = (await (await req("GET", `/api/bots/${bot.id}/notebook`, undefined, adminCookie)).json()) as { notebook: { content: string } };
  assert.equal(adminNb.notebook.content, "", "成员更新状态本不得污染所有者的状态本");
  const dmRes = await req("POST", `/api/bots/${bot.id}/dm`, {}, memberCookie);
  assert.equal(dmRes.status, 200);
  assert.equal(((await dmRes.json()) as { key: string }).key, dmKey);
  assert.throws(() => hub.session(dmKey), /测试驱动已捕获/);
  assert.deepEqual(Object.keys(launched!.builtinMcp!.mcp), [], "成员私聊不能取得所有者的私有 MCP");
  assert.deepEqual(launched!.skills?.list, []);
  // member 可自定义自己的技能和 MCP（只影响成员自己，不改动所有者配置）
  const memberSkill = createSkill(member.id, { name: "member-tool", description: "成员自建技能", body: "member body" }, "manual");
  const memberMcp = createMcp(member.id, { name: "member_http", type: "http", url: "https://example.test/member-mcp" });
  const memberToolsRes = await req("PATCH", `/api/bots/${bot.id}`, { tools: { skills: [memberSkill.id], mcp: [memberMcp.id] } }, memberCookie);
  assert.equal(memberToolsRes.status, 200);
  const memberBotView = (await memberToolsRes.json()) as { bot: { tools: { skills: string[]; mcp: string[] }; memberToolsCustom: boolean } };
  assert.equal(memberBotView.bot.memberToolsCustom, true);
  assert.deepEqual(memberBotView.bot.tools, { skills: [memberSkill.id], mcp: [memberMcp.id] });
  assert.throws(() => hub.session(dmKey), /测试驱动已捕获/);
  assert.deepEqual(launched!.skills?.list.map((s: { name: string }) => s.name), ["member-tool"]);
  assert.deepEqual(Object.keys(launched!.builtinMcp!.mcp), ["member_http"]);
  // 成员恢复跟随默认后，不报错且不再加载成员自定义工具
  assert.equal((await req("PATCH", `/api/bots/${bot.id}`, { tools: null }, memberCookie)).status, 200);
  assert.throws(() => hub.session(dmKey), /测试驱动已捕获/);
  assert.deepEqual(Object.keys(launched!.builtinMcp!.mcp), []);
  // 成员仍不能改所有者专属字段（如名称/引擎）
  assert.equal((await req("PATCH", `/api/bots/${bot.id}`, { name: "越权改名" }, memberCookie)).status, 400);
  // 共享 Bot 的并行窗口仍是成员私有，主会话、其他成员均不可代操作。
  type WindowInfo = { key: string; title: string; botRole: string };
  type ThreadResponse = { key: string; info: WindowInfo; bot: { threads: WindowInfo[]; archivedThreadCount: number } };
  const threadsUrl = `/api/bots/${bot.id}/threads`;
  const create = await req("POST", threadsUrl, {}, memberCookie);
  assert.equal(create.status, 201);
  const { key, info, bot: withThread } = await create.json() as ThreadResponse;
  assert.equal(info.botRole, "thread");
  assert.equal(withThread.threads[0]?.key, key);
  const threadUrl = threadsUrl + "/" + encodeURIComponent(key);
  assert.equal((await req("POST", threadsUrl, { worktree: true }, memberCookie)).status, 403);
  assert.equal((await req("PATCH", threadUrl, { title: "越权" })).status, 404);
  assert.equal((await req("DELETE", threadUrl)).status, 404);
  assert.equal((await req("DELETE", threadsUrl + "/" + encodeURIComponent(bot.mainConvKey))).status, 404);
  assert.equal((await req("GET", "/api/conversations/" + encodeURIComponent(key) + "/history")).status, 404);
  assert.deepEqual((await (await req("GET", threadsUrl)).json() as { threads: WindowInfo[] }).threads, []);
  const boot = await (await req("GET", "/api/bootstrap", undefined, memberCookie)).json() as { conversations: WindowInfo[] };
  assert.ok(boot.conversations.some((c) => c.key === key));
  assert.throws(() => hub.session(key), /测试驱动已捕获/);
  assert.deepEqual(Object.keys(launched!.builtinMcp!.mcp), []);
  hub.send(key, { text: "检查告警", attachments: [] }, { channel: "web", channelId: "web" });
  assert.equal(hub.info(key)?.title, "检查告警");
  const closed = await (await req("PATCH", threadUrl, { title: "告警", archived: true }, memberCookie)).json() as ThreadResponse;
  assert.equal(closed.bot.archivedThreadCount, 1);
  assert.deepEqual(closed.bot.threads, []);
  const archived = await (await req("GET", threadsUrl + "?archived=1", undefined, memberCookie)).json() as { threads: WindowInfo[]; worktreeProbe: { eligible: boolean } };
  assert.equal(archived.threads[0]?.title, "告警");
  assert.equal(archived.worktreeProbe.eligible, false);
  const restored = await (await req("PATCH", threadUrl, { archived: false }, memberCookie)).json() as ThreadResponse;
  assert.equal(restored.bot.threads[0]?.key, key);
  assert.equal(restored.bot.archivedThreadCount, 0);
  assert.equal((await req("DELETE", threadUrl, undefined, memberCookie)).status, 200);
  assert.equal(hub.info(key), undefined);
  const changeTools = (tools: unknown) => req("PATCH", `/api/bots/${bot.id}`, { tools });
  assert.equal((await changeTools({ skills: [], mcp: [] })).status, 200);
  assert.throws(() => hub.session(bot.mainConvKey), /测试驱动已捕获/);
  assert.equal(launched!.builtinMcp!.inheritMachine, false);
  assert.deepEqual(skillScope(admin.id, bot.mainConvKey), new Set());
  assert.equal((await changeTools(null)).status, 200);
  assert.throws(() => hub.session(bot.mainConvKey), /测试驱动已捕获/);
  assert.equal(launched!.builtinMcp!.inheritMachine, true);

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

  // 7. Bot 专属记忆按人隔离：admin 和 member 各自只能查看/增删自己的条目
  const memAdd = await req("POST", `/api/bots/${bot.id}/memories`, { text: "主数据库位于 10.0.0.5" });
  assert.equal(memAdd.status, 201);
  const { item } = (await memAdd.json()) as { item: { id: string } };
  // member 看不到也不能删 admin 的记忆
  const memberMemList = (await (await req("GET", `/api/bots/${bot.id}/memories`, undefined, memberCookie)).json()) as { items: { id: string }[] };
  assert.equal(memberMemList.items.length, 0);
  assert.equal((await req("DELETE", `/api/bots/${bot.id}/memories/${item.id}`, undefined, memberCookie)).status, 404);
  // member 可自由新增和删除自己的 Bot 专属记忆
  const memberMemAdd = await req("POST", `/api/bots/${bot.id}/memories`, { text: "成员自己的偏好" }, memberCookie);
  assert.equal(memberMemAdd.status, 201);
  const { item: memberItem } = (await memberMemAdd.json()) as { item: { id: string } };
  assert.equal((await req("DELETE", `/api/bots/${bot.id}/memories/${memberItem.id}`, undefined, memberCookie)).status, 200);
  assert.equal((await req("DELETE", `/api/bots/${bot.id}/memories/${item.id}`, undefined, adminCookie)).status, 200);

  // 7.5 微信 ClawBot 绑定 Bot API 与权限边界
  const { bindWeixinAccount, removeWeixinAccount } = await import("../src/core/weixin-accounts.js");
  const privateBotRes = await req("POST", "/api/bots", { expertId: "claude", name: "管理员私密 Bot" });
  assert.equal(privateBotRes.status, 201);
  const { bot: privateBot } = (await privateBotRes.json()) as { bot: { id: string; mainConvKey: string } };
  bindWeixinAccount({ userId: admin.id, botId: "wx-b1", botToken: "t1", baseUrl: "https://example.test", ilinkUserId: "u1@im.wechat" });
  bindWeixinAccount({ userId: member.id, botId: "wx-b2", botToken: "t2", baseUrl: "https://example.test", ilinkUserId: "u2@im.wechat" });
  try {
    // admin 查询 /api/account/weixin 可见自己的 Bot 列表
    const wxInfo0 = (await (await req("GET", "/api/account/weixin")).json()) as { linked: boolean; boundBotId: string | null; bots: { botId: string; convKey: string }[] };
    assert.equal(wxInfo0.linked, true);
    assert.equal(wxInfo0.boundBotId, null);
    assert.ok(wxInfo0.bots.some((b) => b.botId === privateBot.id));

    // admin 绑定到私有 Bot
    const bindOk = await req("PATCH", "/api/account/weixin", { botId: privateBot.id, convKey: privateBot.mainConvKey });
    assert.equal(bindOk.status, 200);
    const boundView = (await bindOk.json()) as { boundBotId: string | null; boundConvKey: string | null };
    assert.equal(boundView.boundBotId, privateBot.id);
    assert.equal(boundView.boundConvKey, privateBot.mainConvKey);

    // GET /api/bots/:id 反映当前用户的微信绑定状态
    const botDetail = (await (await req("GET", `/api/bots/${privateBot.id}`)).json()) as { weixinBinding: { linked: boolean; bound: boolean } };
    assert.equal(botDetail.weixinBinding.linked, true);
    assert.equal(botDetail.weixinBinding.bound, true);

    // member 无法把自己的微信绑定到未共享的管理员私有 Bot
    const forbiddenBind = await req("PATCH", "/api/account/weixin", { botId: privateBot.id }, memberCookie);
    assert.equal(forbiddenBind.status, 404);

    // member 可以绑定到已共享的 Bot（共享对话或个人私聊）
    const memberBind = await req("PATCH", "/api/account/weixin", { botId: bot.id, convKey: dmKey }, memberCookie);
    assert.equal(memberBind.status, 200);
    const memberBoundView = (await memberBind.json()) as { boundBotId: string | null; boundConvKey: string | null };
    assert.equal(memberBoundView.boundBotId, bot.id);
    assert.equal(memberBoundView.boundConvKey, dmKey);

    // admin 解除绑定
    const unbind = await req("PATCH", "/api/account/weixin", { botId: null });
    assert.equal(unbind.status, 200);
    assert.equal(((await unbind.json()) as { boundBotId: string | null }).boundBotId, null);
  } finally {
    removeWeixinAccount(admin.id);
    removeWeixinAccount(member.id);
  }

  // 8. member 退出共享后无法再访问
  assert.equal((await req("DELETE", `/api/bots/${bot.id}/members/${member.id}`, undefined, memberCookie)).status, 200);
  assert.equal((await req("GET", `/api/bots/${bot.id}`, undefined, memberCookie)).status, 404);

  // 9. AGY Bot 接口层校验：返回 sharingBlocked / analysisBlocked 并拒绝共享与高频监控分析
  const agyCfg = structuredClone(config());
  agyCfg.agents.agy = { ...agyCfg.agents.agy, enabled: true, owner: admin.id };
  saveConfig(agyCfg);
  hub.registerDriver({
    id: "agy",
    label: "Antigravity",
    capabilities: { effort: true, fork: false, cost: false, streaming: true },
    start: async () => {},
    stop: async () => {},
    createSession: () => {
      throw new Error("不该在此测试中拉起真实 AGY");
    },
    listSessions: async () => [],
    sessionExists: async () => true,
    readHistory: async () => [],
    listModels: async () => [],
    catalog: async () => [],
    defaults: async () => ({}),
    statusLines: async () => [],
    diagnose: () => ({ kind: "agy", chatMessage: "agy", consoleHint: "" }),
  });

  const agyBotRes = await req("POST", "/api/bots", { expertId: "agy", name: "我的 AGY Bot" });
  assert.equal(agyBotRes.status, 201);
  const { bot: agyBot } = (await agyBotRes.json()) as {
    bot: { id: string; sharingBlocked: boolean; analysisBlocked: boolean };
  };
  assert.equal(agyBot.sharingBlocked, true);
  assert.equal(agyBot.analysisBlocked, true);

  const agyDetail = (await (await req("GET", `/api/bots/${agyBot.id}`)).json()) as { shareableUsers: unknown[] };
  assert.deepEqual(agyDetail.shareableUsers, []);

  // 拒绝共享成员、拒绝开启 Heartbeat、拒绝 AI 分析推送，允许 0-Token 规则直推
  assert.equal((await req("POST", `/api/bots/${agyBot.id}/members`, { userId: member.id })).status, 400);
  assert.equal((await req("PATCH", `/api/bots/${agyBot.id}`, { heartbeat: { enabled: true, intervalMin: 30 } })).status, 400);
  assert.equal(
    (await req("POST", `/api/bots/${agyBot.id}/triggers`, { name: "高频 AI 分析", kind: "webhook", mode: "analyze_and_notify" })).status,
    400,
  );
  assert.equal(
    (await req("POST", `/api/bots/${agyBot.id}/triggers`, { name: "0-Token 直推", kind: "webhook", mode: "notify_direct" })).status,
    201,
  );
});
