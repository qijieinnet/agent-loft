// 飞书机器人的收发流程：用假的 agent 驱动 + 假的飞书客户端，不连真飞书。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-test-"));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aim-ws-"));
process.env.AGENT_LOFT_HOME = home;
fs.writeFileSync(
  path.join(home, "config.json"),
  JSON.stringify({
    workspaceRoot: workspace,
    agents: { claude: { enabled: true }, codex: { enabled: true } },
    web: { enabled: false },
    feishu: {
      bots: [
        {
          id: "b1",
          name: "测试",
          appId: "cli_x",
          appSecret: "s",
          allowFrom: ["ou_owner"],
          agents: ["codex", "claude"],
          defaultAgent: "codex",
        },
      ],
    },
  }),
);

const { hub } = await import("../src/core/hub.js");
const { interactions } = await import("../src/core/interactions.js");
const { loadConfig } = await import("../src/core/config.js");
const { FeishuBot } = await import("../src/channels/feishu/bot.js");
import type { AgentDriver, AgentEvents, InteractionHost, InteractionOutcome, SessionOptions } from "../src/core/types.js";

loadConfig();

/** 假 agent：普通消息直接回一句；带「授权」两个字的先发起一次审批 */
const outcomes: InteractionOutcome[] = [];
/** 每次拉起会话时给的选项（看模式、记忆有没有带对） */
const created: SessionOptions[] = [];
function fakeDriver(id: string): AgentDriver {
  return {
    id,
    label: id === "codex" ? "Codex" : "Claude Code",
    capabilities: { effort: true, fork: true, cost: false, streaming: true },
    start: async () => {},
    stop: async () => {},
    createSession(opts, events: AgentEvents, host: InteractionHost) {
      created.push(opts);
      return {
        sessionId: undefined,
        send(input) {
          void (async () => {
            events.onSessionId(`${id}-session`);
            events.onStep("tool", "🔧 做点什么");
            if (input.text.includes("授权")) {
              const outcome = await host({ kind: "approval", title: "需要授权：Bash",
                detail: input.text.includes("群组授权测试") ? "git status" : "rm -rf x", scopedApproval: true, alwaysLabel: "总是允许" });
              outcomes.push(outcome);
            }
            let reply = `${id} 收到：${input.text}`;
            if (id === "agy" && input.text === "AGY 测试选择题") {
              const { answerForm } = await import("../src/agents/agy/questions.js");
              const response = await answerForm({ mode: "form", requestedSchema: { type: "object", properties: {
                fruit: { type: "string", title: "选一种水果", oneOf: [{ title: "梨", const: "pear-2" }] },
              } } }, host);
              reply = JSON.stringify(response);
            }
            events.onText(reply);
            events.onResult({ text: reply, durationMs: 10 });
          })();
        },
        interrupt: async () => {},
        setModel: async () => {},
        describeRuntime: async () => ({ model: "m1" }),
        dispose: async () => {},
      };
    },
    listSessions: async () => [],
    sessionExists: async () => true,
    readHistory: async () => [],
    listModels: async () => [{ id: "m1", label: "M1" }],
    catalog: async () => [{ id: "m1", label: "M1" }],
    defaults: async () => ({}),
    statusLines: async () => [],
    diagnose: (err) => ({ kind: "x", chatMessage: String(err), consoleHint: "" }),
  };
}
hub.registerDriver(fakeDriver("codex"));
hub.registerDriver(fakeDriver("claude"));

type Sent = { kind: "text" | "card" | "update"; chatId?: string; body: any; messageId?: string };
const sent: Sent[] = [];
let nextId = 0;
const bot = new FeishuBot(loadConfig().feishu.bots[0]!);
Object.assign(bot.client, {
  sendText: async (chatId: string, text: string) => (sent.push({ kind: "text", chatId, body: text }), `m${++nextId}`),
  sendCard: async (chatId: string, card: unknown) => {
    const messageId = `m${++nextId}`;
    sent.push({ kind: "card", chatId, body: card, messageId });
    return messageId;
  },
  updateCard: async (messageId: string, card: unknown) => (sent.push({ kind: "update", messageId, body: card }), true),
  addTypingReaction: async () => "r1",
  removeReaction: async () => {},
});
// 不连真飞书
Object.assign(bot as any, { connect() {}, startWatchdog() {} });
bot.start();

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const cardText = (card: any) => JSON.stringify(card);
let msgSeq = 0;
function message(openId: string, text: string, chatId = "oc_chat") {
  return (bot as any).handleMessage({
    sender: { sender_id: { open_id: openId } },
    message: {
      message_id: `om_${++msgSeq}`,
      chat_id: chatId,
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text }),
    },
  });
}

test("陌生人只拿到配对码，消息不被处理", async () => {
  sent.length = 0;
  await message("ou_stranger", "你好", "oc_stranger");
  await tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.body, /配对码：[A-Z2-9]{8}/);
  assert.equal(hub.conversation("feishu:b1:oc_stranger"), undefined);
});

test("主人说话：默认 agent 回复，以卡片发出", async () => {
  sent.length = 0;
  await message("ou_owner", "你好");
  await tick(200);
  const reply = sent.find((s) => s.kind === "card" && cardText(s.body).includes("codex 收到：你好"));
  assert.ok(reply, `没收到回复：${JSON.stringify(sent).slice(0, 500)}`);
  assert.equal(hub.conversation("feishu:b1:oc_chat")?.perAgent.codex?.sessionId, "codex-session");
  assert.equal(hub.info("feishu:b1:oc_chat")?.title, "你好");
  assert.equal(hub.conversation("feishu:b1:oc_chat")?.titleAuto, true);
});

test("/expert 弹选择卡，/claude 换过去开新会话，换回来也是新会话", async () => {
  sent.length = 0;
  await message("ou_owner", "/expert");
  await tick();
  assert.ok(cardText(sent.at(-1)!.body).includes("换专家"));
  await message("ou_owner", "/claude");
  await tick();
  assert.ok(cardText(sent.at(-1)!.body).includes("已换成专家「Claude Code」"));
  assert.equal(hub.conversation("feishu:b1:oc_chat")?.agent, "claude");
  await message("ou_owner", "/claude");
  await tick();
  assert.ok(cardText(sent.at(-1)!.body).includes("当前已经是"));
  await message("ou_owner", "/codex");
  await tick();
  assert.ok(cardText(sent.at(-1)!.body).includes("开了新会话"));
  assert.equal(hub.conversation("feishu:b1:oc_chat")?.perAgent.codex?.sessionId, undefined);
});

test("飞书设备授权卡优先显示范围按钮，仅可单次确认时保留原主按钮", async () => {
  const { approvalCard } = await import("../src/channels/feishu/cards.js");
  for (const mode of ["allow-tool-session", "allow-task", "allow-once"]) {
    const card = approvalCard({
      id: "qa", convKey: "web:qa", createdAt: 1, expiresAt: 100, selections: [], freeText: {},
      spec: {
        kind: "approval", title: "桌面控制", detail: "apps", scopedToolTask: true,
        toolKey: "device:desktop", toolLabel: "桌面控制",
        allowToolSession: mode === "allow-tool-session", allowTask: mode === "allow-task",
      },
    }, { expiresAt: 100 });
    const buttons = card.body.elements.flatMap((e: any) => e.columns ?? []).map(c => c.elements[0]);
    assert.deepEqual(buttons.map(b => [b.behaviors[0].value.d, b.type]), [
      [mode, "primary"], ...(mode === "allow-once" ? [] : [["allow-once", "default"]]), ["deny", "danger"],
    ]);
  }
});

test("飞书上点授权卡：agent 收到允许，卡片换成结果卡", async () => {
  sent.length = 0;
  outcomes.length = 0;
  await message("ou_owner", "需要授权的事");
  await tick(200);
  const card = sent.find((s) => s.kind === "card" && cardText(s.body).includes("允许一次"));
  assert.ok(card, "没发授权卡");
  const allowButton = (card!.body as any).body.elements
    .flatMap((e: any) => e.columns ?? [])
    .flatMap((c: any) => c.elements)
    .find((b: any) => b.text?.content === "允许一次");
  const value = allowButton.behaviors[0].value;
  const res = await (bot as any).handleCardAction({
    token: "t1",
    operator: { open_id: "ou_owner" },
    context: { open_chat_id: "oc_chat", open_message_id: card!.messageId },
    action: { value },
  });
  assert.equal(res.toast.type, "success");
  assert.ok(cardText(res.card.data).includes("已允许"));
  await tick(200);
  assert.equal(outcomes[0]?.settlement, "allow-once");
  // 重投同一个回调：被去重挡掉，不会误报失效
  const again = await (bot as any).handleCardAction({
    token: "t1",
    operator: { open_id: "ou_owner" },
    context: { open_chat_id: "oc_chat" },
    action: { value },
  });
  assert.deepEqual(again, {});
});

test("别人点不动发给主人的卡", async () => {
  sent.length = 0;
  await message("ou_owner", "再来一次授权");
  await tick(200);
  const pending = interactions.listPending("feishu:b1:oc_chat")[0]!;
  const card = sent.find((s) => s.kind === "card" && cardText(s.body).includes("允许一次"))!;
  const value = JSON.parse(cardText(card.body).match(/"value":(\{[^}]*"d":"allow-once"[^}]*\})/)![1]!);
  const res = await (bot as any).handleCardAction({
    token: "t2",
    operator: { open_id: "ou_other" },
    context: { open_chat_id: "oc_chat" },
    action: { value },
  });
  assert.equal(res.toast.type, "error");
  assert.ok(interactions.isPending(pending.id));
  // Web 上处理掉：飞书那张卡自动改成结果卡
  sent.length = 0;
  interactions.decide(pending.id, "deny", "已在 Web 处理");
  await tick(100);
  const update = sent.find((s) => s.kind === "update" && s.messageId === card.messageId);
  assert.ok(update, "飞书卡片没有同步更新");
  assert.ok(cardText(update!.body).includes("已拒绝"));
  await tick(200);
  assert.equal(outcomes.at(-1)?.settlement, "deny");
});

test("Web 上说的话同步到飞书", async () => {
  sent.length = 0;
  hub.send("feishu:b1:oc_chat", { text: "从网页发的", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
  await tick(200);
  assert.ok(sent.some((s) => cardText(s.body).includes("💻 **Web**：从网页发的")));
  assert.ok(sent.some((s) => cardText(s.body).includes("codex 收到：从网页发的")));
});

test("提问挂着时，下一条消息被当成作答", async () => {
  const key = "feishu:b1:oc_chat";
  const answer = interactions.create(key, {
    kind: "question",
    title: "确认一下",
    questions: [{ id: "q1", header: "颜色", question: "哪个？", options: [{ label: "红" }], multiSelect: false, allowOther: true }],
  }, 60_000, hub.liveSessionId(key));
  await tick();
  await message("ou_owner", "蓝色");
  const outcome = await answer;
  assert.equal(outcome.settlement, "answered");
  assert.deepEqual(outcome.answers, { q1: ["蓝色"] });
});

/** 在卡片里按按钮文字找回调数据 */
function buttonValue(card: any, label: string): any {
  let found: any;
  JSON.stringify(card, (_k, v) => {
    if (!found && v && v.tag === "button" && v.text?.content === label) found = v.behaviors[0].value;
    return v;
  });
  return found;
}
let cardToken = 100;
const click = (value: any, chatId = "oc_chat", openId = "ou_owner") =>
  (bot as any).handleCardAction({
    token: `t${++cardToken}`,
    operator: { open_id: openId },
    context: { open_chat_id: chatId },
    action: { value },
  });

test("/web 接上 Web 会话：仅同步来源为飞书的轮次（回复与授权卡），Web 发起的轮次不打扰飞书；/detach 回来", async () => {
  const web = "web:t1";
  hub.ensure({ key: web, channel: "web", channelId: "web", defaultAgent: "claude", title: "网页上的活" });
  sent.length = 0;
  await message("ou_owner", "/web");
  await tick();
  const list = sent.at(-1)!;
  assert.ok(cardText(list.body).includes("网页上的活"));
  const attachValue = buttonValue(list.body, "接上");
  assert.equal(attachValue.w, web);

  // 别的聊天拿这张卡点不动
  const wrong = await click(attachValue, "oc_other");
  assert.equal(wrong.toast.type, "error");

  sent.length = 0;
  const res = await click(attachValue);
  assert.equal(res.toast.type, "success");
  await tick(100);
  assert.ok(sent.some((s) => cardText(s.body).includes("已接上 Web 会话")));
  assert.equal((bot as any).attachedWeb("feishu:b1:oc_chat"), web);

  sent.length = 0;
  await message("ou_owner", "飞书里接着说");
  await tick(200);
  assert.equal(hub.conversation(web)?.perAgent.claude?.sessionId, "claude-session", "消息没进 Web 会话");
  assert.ok(sent.some((s) => s.chatId === "oc_chat" && cardText(s.body).includes("claude 收到：飞书里接着说")));
  // 自己在飞书说的话不回显
  assert.ok(!sent.some((s) => cardText(s.body).includes("**飞书**：飞书里接着说")));

  // Web 端发起的普通对话与授权不再同步到飞书，避免在 Web 操作时飞书一直弹提醒
  sent.length = 0;
  hub.send(web, { text: "网页上补一句", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
  await tick(200);
  assert.equal(sent.filter((s) => s.chatId === "oc_chat").length, 0, "Web 端发起的轮次不应同步到飞书");

  sent.length = 0;
  outcomes.length = 0;
  hub.send(web, { text: "需要授权", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
  await tick(200);
  assert.equal(sent.filter((s) => s.chatId === "oc_chat").length, 0, "Web 端发起的授权卡不应推到飞书");
  const webPending = interactions.listPending(web)[0];
  assert.ok(webPending, "Web 授权应正常挂起等待 Web 端处理");
  interactions.decide(webPending!.id, "allow-once", "web");
  await tick(200);
  assert.equal(sent.filter((s) => s.chatId === "oc_chat").length, 0, "Web 端授权后的回复也不应推到飞书");

  // 飞书端发起的轮次触发授权：授权卡正常发到飞书并可点击通过
  sent.length = 0;
  outcomes.length = 0;
  await message("ou_owner", "需要授权");
  await tick(200);
  const approval = sent.find((s) => s.chatId === "oc_chat" && cardText(s.body).includes("允许一次"));
  assert.ok(approval, "飞书发起轮次的授权卡没发到飞书");
  const allowed = await click(buttonValue(approval!.body, "允许一次"));
  assert.equal(allowed.toast.type, "success");
  await tick(200);
  assert.equal(outcomes[0]?.settlement, "allow-once");

  // 命令也作用在 Web 会话上
  sent.length = 0;
  await message("ou_owner", "/pwd");
  await tick();
  assert.ok(cardText(sent.at(-1)!.body).includes(hub.conversation(web)!.cwd));

  sent.length = 0;
  await message("ou_owner", "/detach");
  await tick();
  assert.ok(cardText(sent.at(-1)!.body).includes("已回到这个聊天自己的会话"));
  assert.equal((bot as any).attachedWeb("feishu:b1:oc_chat"), undefined);
  sent.length = 0;
  hub.send(web, { text: "回来之后网页说的", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
  await tick(200);
  assert.equal(sent.filter((s) => s.chatId === "oc_chat").length, 0, "退回来之后不该再收到 Web 会话的消息");
});

test("接着的 Web 会话被删了：自动退回来并提示", async () => {
  const web = "web:t2";
  hub.ensure({ key: web, channel: "web", channelId: "web", defaultAgent: "codex", title: "要删的" });
  await (bot as any).attachTo("feishu:b1:oc_chat", web);
  sent.length = 0;
  const { updateConversation } = await import("../src/core/store.js");
  updateConversation(web, { hidden: true });
  hub.emitEvent(web, { type: "meta" });
  await tick();
  assert.ok(sent.some((s) => cardText(s.body).includes("已经被删除")));
  assert.equal((bot as any).attachedWeb("feishu:b1:oc_chat"), undefined);
});

function groupMessage(openId: string, text: string, chatId = "oc_group") {
  return (bot as any).handleMessage({
    sender: { sender_id: { open_id: openId } },
    message: {
      message_id: `om_${++msgSeq}`,
      chat_id: chatId,
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: `@_user_1 ${text}` }),
      mentions: [{ key: "@_user_1" }],
    },
  });
}

test("/bind：私聊归绑定的人、用他的记忆、/web 只列他的；群里不让绑；解绑后交还管理员", async () => {
  const users = await import("../src/core/users.js");
  const memory = await import("../src/core/memory.js");
  const links = await import("../src/core/feishu-links.js");
  users.createUser({ name: "boss", password: "password-1", role: "admin" });
  const alice = users.createUser({ name: "alice", password: "password-2" });
  memory.setMemoryOptions(alice.id, { enabled: true, about: "alice 的自我介绍" });
  const p2p = "feishu:b1:oc_alice";

  // 先没绑定：私聊没主人，不用记忆
  sent.length = 0;
  await message("ou_owner", "你好", "oc_alice");
  await tick(100);
  assert.equal(hub.conversation(p2p)?.owner, undefined);
  assert.equal(created.at(-1)?.memory, undefined);
  const before = hub.conversation(p2p)?.perAgent.codex?.sessionId;
  assert.ok(before);

  // 群里发绑定码：不绑
  const code = links.createLinkCode(alice.id).code;
  sent.length = 0;
  await groupMessage("ou_owner", `/bind ${code}`);
  await tick();
  assert.match(cardText(sent.at(-1)!.body), /私聊里发/);
  assert.equal(links.linkedUser("b1", "ou_owner"), undefined);

  // 私聊里绑：归 alice，旧的会话不带过去，下一条消息带上她的记忆
  sent.length = 0;
  await message("ou_owner", `/bind ${code}`, "oc_alice");
  await tick();
  assert.match(cardText(sent.at(-1)!.body), /已绑定到 agent-loft 用户/);
  assert.equal(hub.conversation(p2p)?.owner, alice.id);
  assert.equal(hub.conversation(p2p)?.perAgent.codex?.sessionId, undefined, "管理员地盘里的旧会话不交给成员");
  await message("ou_owner", "现在呢", "oc_alice");
  await tick(100);
  assert.equal(created.at(-1)?.memory?.userId, alice.id);
  assert.match(created.at(-1)?.memory?.prompt ?? "", /alice 的自我介绍/);

  // 群聊不受影响：没主人、不用记忆
  await groupMessage("ou_owner", "群里说话");
  await tick(100);
  assert.equal(hub.conversation("feishu:b1:oc_group")?.owner, undefined);
  assert.equal(created.at(-1)?.memory, undefined);

  // /expert：换成 alice 自己的专家 = 开新会话，下次拉起的会话按专家来
  const experts = await import("../src/core/experts.js");
  const helper = experts.createExpert(alice.id, { name: "查资料助手", engine: "codex", access: "web", prompt: "只查资料" });
  await message("ou_owner", "/expert 查资料", "oc_alice");
  await tick();
  assert.equal(hub.conversation(p2p)?.expert, helper.id);
  assert.equal(hub.conversation(p2p)?.perAgent.codex?.sessionId, undefined, "换专家开新会话");
  await message("ou_owner", "专家在吗", "oc_alice");
  await tick(100);
  assert.equal(created.at(-1)?.expert?.name, "查资料助手");
  assert.equal(created.at(-1)?.expert?.access, "web");
  // 换回内置专家
  await message("ou_owner", "/codex", "oc_alice");
  await tick();
  assert.equal(hub.conversation(p2p)?.expert, undefined);

  // /web：只列 alice 自己的 Web 会话
  hub.ensure({ key: "web:alice1", channel: "web", channelId: "web", defaultAgent: "codex", owner: alice.id, title: "alice 的会话" });
  hub.ensure({ key: "web:boss1", channel: "web", channelId: "web", defaultAgent: "codex", title: "管理员的会话" });
  sent.length = 0;
  await message("ou_owner", "/web", "oc_alice");
  await tick();
  const list = cardText(sent.at(-1)!.body);
  assert.ok(list.includes("alice 的会话"));
  assert.ok(!list.includes("管理员的会话"));

  // 解绑：下一条消息时交还给管理员，alice 的会话不留给别人
  links.unlink("b1", "ou_owner");
  await message("ou_owner", "解绑之后", "oc_alice");
  await tick(100);
  assert.equal(hub.conversation(p2p)?.owner, undefined);
  assert.equal(created.at(-1)?.memory, undefined);
});

test("同一个机器人里的共享专家：两个账号私聊各用自己的记忆与 MCP，未绑定和群聊不可选", async () => {
  const users = await import("../src/core/users.js");
  const memory = await import("../src/core/memory.js");
  const links = await import("../src/core/feishu-links.js");
  const experts = await import("../src/core/experts.js");
  const mcp = await import("../src/core/mcp.js");
  const a = users.createUser({ name: "family-a", password: "password-1" });
  const b = users.createUser({ name: "family-b", password: "password-1" });
  // 测试机器人已有 ou_owner 白名单；第二个家人也先经过配对。
  bot.cfg.allowFrom.push("ou_family_b");
  const helper = experts.createExpert(a.id, { name: "全家共用", engine: "codex", access: "web", prompt: "共同人设", shared: true });
  for (const [user, openId, chat] of [[a, "ou_owner", "oc_family_a"], [b, "ou_family_b", "oc_family_b"]] as const) {
    memory.setMemoryOptions(user.id, { enabled: true, about: `personal-${user.name}` });
    const server = mcp.createMcp(user.id, { name: "calendar", type: "http", url: "https://calendar.example/mcp", headers: [{ name: "Authorization", value: `token-${user.name}`, secret: true }] });
    experts.setExpertTools(user.id, helper.id, { skills: [], mcp: [server.id] });
    await message(openId, `/bind ${links.createLinkCode(user.id).code}`, chat);
    await message(openId, "/expert 全家共用", chat);
    assert.equal(hub.conversation(`feishu:b1:${chat}`)?.expert, helper.id);
  }
  const before = created.length;
  await Promise.all([message("ou_owner", "家人 A 的问题", "oc_family_a"), message("ou_family_b", "家人 B 的问题", "oc_family_b")]);
  await tick(100);
  for (const user of [a, b]) {
    const session = created.slice(before).find((s) => s.memory?.userId === user.id)!;
    assert.ok(session);
    assert.equal(session.expert?.id, helper.id);
    assert.equal(session.expert?.prompt, "共同人设");
    assert.match(session.memory!.prompt, new RegExp(`personal-${user.name}`));
    assert.match(JSON.stringify(session.expert?.mcp), new RegExp(`token-${user.name}`));
    assert.doesNotMatch(JSON.stringify(session), new RegExp(`token-${user.id === a.id ? b.name : a.name}`));
  }
  await groupMessage("ou_owner", "/expert 全家共用");
  assert.equal(hub.conversation("feishu:b1:oc_group")?.expert, undefined);
  links.unlink("b1", "ou_owner");
  await message("ou_owner", "/expert 全家共用", "oc_unbound_family");
  assert.equal(hub.conversation("feishu:b1:oc_unbound_family")?.expert, undefined);
});

test("机器人直接勾选共享专家：绑定后默认使用、限制命令和旧卡片、配置撤回不退回 Agent", async () => {
  const users = await import("../src/core/users.js");
  const links = await import("../src/core/feishu-links.js");
  const experts = await import("../src/core/experts.js");
  const { createEnvelope } = await import("../src/channels/feishu/envelope.js");
  const a = users.createUser({ name: "bot-default-a", password: "password-1" });
  const b = users.createUser({ name: "bot-default-b", password: "password-1" });
  const helper = experts.createExpert(a.id, { name: "机器人默认专家", shared: true, engine: "claude", access: "web", prompt: "共同人设" });
  const another = experts.createExpert(a.id, { name: "另一位共享专家", shared: true, engine: "claude", access: "web" });
  const legacy = structuredClone(bot.cfg);
  Object.assign(bot.cfg, { agents: ["codex"], defaultAgent: "codex", experts: [helper.id], defaultExpert: helper.id });
  try {
    assert.deepEqual(bot.allowedAgents(), ["claude"], "只勾共享专家，不用另外勾底层引擎");
    links.unlink("b1", "ou_owner");
    const before = created.length;
    sent.length = 0;
    await message("ou_owner", "未绑定的问题", "oc_default_a"); await tick();
    assert.equal(created.length, before);
    assert.ok(sent.some((s) => s.kind === "text" && s.body.includes("/bind")));
    for (const [user, openId, chat] of [[a, "ou_owner", "oc_default_a"], [b, "ou_family_b", "oc_default_b"]] as const) {
      await message(openId, `/bind ${links.createLinkCode(user.id).code}`, chat);
      assert.equal(hub.conversation(`feishu:b1:${chat}`)?.expert, helper.id, "绑定即选择默认共享专家");
      await message(openId, "直接说话，不发 /expert", chat); await tick();
      assert.equal(created.at(-1)?.expert?.id, helper.id);
      assert.equal(created.at(-1)?.tasks?.userId, user.id);
    }
    const key = "feishu:b1:oc_default_a";
    await message("ou_owner", "/claude", "oc_default_a");
    assert.equal(hub.conversation(key)?.expert, helper.id, "同引擎的内置专家也不能越过勾选列表");
    await (bot as any).handleCardAction({ token: "old-agent-card", operator: { open_id: "ou_owner" }, context: { open_chat_id: "oc_default_a" }, action: { value: createEnvelope({ a: "agent", g: "claude", k: key }, { operatorOpenId: "ou_owner", chatId: "oc_default_a", expiresAt: Date.now() + 60000 }) } });
    await tick();
    assert.equal(hub.conversation(key)?.expert, helper.id, "旧卡片也受最新的机器人专家列表约束");
    sent.length = 0;
    await message("ou_owner", "/expert", "oc_default_a");
    assert.ok(cardText(sent.at(-1)!.body).includes("机器人默认专家"));
    assert.ok(!cardText(sent.at(-1)!.body).includes("另一位共享专家"));
    bot.cfg.experts = [helper.id, another.id];
    bot.cfg.defaultExpert = another.id;
    await message("ou_owner", "/expert 另一位共享专家", "oc_default_a");
    await message("ou_owner", "继续使用手动选择", "oc_default_a"); await tick();
    assert.equal(hub.conversation(key)?.expert, another.id);
    bot.cfg.experts = [helper.id];
    bot.cfg.defaultExpert = helper.id;
    await message("ou_owner", "配置收回另一个专家后", "oc_default_a"); await tick();
    assert.equal(hub.conversation(key)?.expert, helper.id);
    experts.updateExpert(a.id, helper.id, { shared: false });
    const n = created.length;
    await message("ou_family_b", "共享已撤回", "oc_default_b"); await tick();
    assert.equal(created.length, n, "默认专家不可用时不悄悄启动底层 Agent");
    assert.equal(hub.conversation("feishu:b1:oc_default_b")?.expert, helper.id);
  } finally {
    delete bot.cfg.experts;
    delete bot.cfg.defaultExpert;
    Object.assign(bot.cfg, legacy);
  }
});

test("Antigravity 允许绑定人私聊，群聊不能挂载他的 Web 对话", async () => {
  const { config, saveConfig } = await import("../src/core/config.js");
  const { createUser } = await import("../src/core/users.js");
  const { createLinkCode } = await import("../src/core/feishu-links.js");
  hub.registerDriver(fakeDriver("agy"));
  const user = createUser({ name: "agy-owner", role: "admin", password: "password-agy" });
  const original = structuredClone(config());
  const selection = bot.cfg.experts;
  const cfg = structuredClone(original);
  Object.assign(cfg.agents.agy, { enabled: true, owner: user.id });
  saveConfig(cfg);
  const dm = "oc_agy_dm";
  try {
    bot.cfg.experts = ["agy"];
    await message("ou_owner", "/bind " + createLinkCode(user.id).code, dm);
    await message("ou_owner", "AGY 测试消息", dm);
    await tick();
    assert.ok(sent.some(e => cardText(e.body).includes("agy 收到：AGY 测试消息")));
    await message("ou_owner", "AGY 测试选择题", dm);
    await tick();
    const question = sent.find(e => e.chatId === dm && e.kind === "card" && cardText(e.body).includes("选一种水果"));
    assert.ok(question);
    const option = (question.body as any).body.elements.flatMap((e: any) => e.columns ?? [])
      .flatMap((c: any) => c.elements).find((b: any) => b.text?.content === "梨");
    const response = await (bot as any).handleCardAction({ token: "agy-question", operator: { open_id: "ou_owner" },
      context: { open_chat_id: dm, open_message_id: question.messageId }, action: { value: option.behaviors[0].value } });
    assert.equal(response.toast.type, "success");
    await tick();
    assert.ok(sent.some(e => e.chatId === dm && cardText(e.body).includes("pear-2")));
    const web = "web:agy-test";
    hub.ensure({ key: web, channel: "web", channelId: "web", defaultAgent: "agy", owner: user.id });
    await bot.attachTo(bot.keyOf(dm), web, "ou_owner");
    const group = "oc_agy_group";
    await groupMessage("ou_owner", "/web", group);
    await assert.rejects(bot.attachTo(bot.keyOf(group), web));
    assert.deepEqual(bot.chatsOf(web), [dm]);
  } finally {
    bot.cfg.experts = selection;
    saveConfig(original);
  }
});

test("旧版私人会话和已有任务可继续使用，解绑后停止续聊和转发", { timeout: 10_000 }, async () => {
  const { createUser } = await import("../src/core/users.js");
  const { createLinkCode, unlink } = await import("../src/core/feishu-links.js");
  const owner = createUser({ name: "bot-contact-owner", role: "admin", password: "password1" });
  const key = "web:assistant-private";
  hub.ensure({ key, defaultAgent: "codex", channel: "web", channelId: "web", title: "NAS 管家", owner: owner.id });
  const { updateConversation } = await import("../src/core/store.js");
  updateConversation(key, { assistant: "active" });
  const dm = "oc_assistant_personal";
  const dmKey = bot.keyOf(dm);
  const group = "oc_assistant_group";
  await message("ou_owner", "/bind " + createLinkCode(owner.id).code, dm);
  await bot.attachTo(dmKey, key, "ou_owner");
  assert.equal(bot.attachedWeb(dmKey), key);
  assert.equal(bot.deliversAssistantReply(key, "ou_owner"), false);
  assert.deepEqual(bot.chatsOf(key), [dm]);
  const runner = await import("../src/core/task-runner.js");
  const { createTask } = await import("../src/core/tasks.js");
  const task = createTask(owner.id, { expert: "codex", title: "bot 例行检查", prompt: "检查备份",
    target: { kind: "conv", key }, schedule: { kind: "daily", time: "10:00" }, notify: "always" }, "user");
  runner.startTaskRunner();
  try {
    sent.length = 0;
    const done = new Promise<void>((resolve) => hub.once("task", () => resolve()));
    assert.equal(runner.runTaskNow(task), undefined);
    await done;
    await tick();
    assert.equal(task.runs[0]?.status, "notified");
    assert.equal(sent.some((entry) => entry.chatId === dm && cardText(entry.body).includes("bot 例行检查")), false, "未开启飞书推送的定时任务不经挂接镜像发到飞书");
  } finally {
    runner.stopTaskRunner();
  }
  sent.length = 0;
  await groupMessage("ou_owner", "/web", group);
  assert.equal(cardText(sent).includes("NAS 管家"), false);
  await assert.rejects(bot.attachTo(bot.keyOf(group), key));
  const answer = interactions.create(key, { kind: "approval", title: "bot 任务", detail: "确认" }, 60_000);
  const pending = interactions.listPending(key)[0]!;
  const { createEnvelope } = await import("../src/channels/feishu/envelope.js");
  const value = createEnvelope({ a: "approval", d: "allow-once", r: pending.id }, { operatorOpenId: "ou_owner", chatId: dm, expiresAt: Date.now() + 60_000 });
  assert.equal(unlink("b1", "ou_owner", owner.id), true);
  const stale = await (bot as any).handleCardAction({ token: "assistant-unbound", operator: { open_id: "ou_owner" }, context: { open_chat_id: dm }, action: { value } });
  assert.equal(stale.toast.type, "error");
  assert.equal(interactions.isPending(pending.id), true);
  interactions.decide(pending.id, "deny", "test");
  await answer;
  assert.equal(bot.attachedWeb(dmKey), undefined);
  assert.equal(bot.deliversAssistantReply(key, "ou_owner"), false);
  assert.deepEqual(bot.chatsOf(key), []);
});

test("飞书绑定私聊可用 /trae 切换企业版，群聊不能接管其 Web 对话", async () => {
  const { config, saveConfig } = await import("../src/core/config.js");
  const { createUser } = await import("../src/core/users.js");
  const { createLinkCode } = await import("../src/core/feishu-links.js");
  const original = structuredClone(config());
  const experts = bot.cfg.experts;
  const owner = createUser({ name: "trae-owner", role: "admin", password: "test-password" });
  hub.registerDriver(fakeDriver("trae"));
  const cfg = structuredClone(original);
  Object.assign(cfg.agents.trae, { enabled: true, owner: owner.id });
  saveConfig(cfg);
  try {
    bot.cfg.experts = ["codex", "trae"];
    const dm = "oc_trae_private";
    await message("ou_owner", "/bind " + createLinkCode(owner.id).code, dm);
    await message("ou_owner", "/trae", dm);
    await message("ou_owner", "TRAE 接入测试", dm);
    await tick();
    assert.equal(hub.conversation(bot.keyOf(dm))?.agent, "trae");
    const reply = sent.find(e => cardText(e.body).includes("trae 收到：TRAE 接入测试"));
    assert.ok(reply, JSON.stringify(sent.slice(-5)));
    assert.equal(reply.chatId ?? sent.find(e => e.kind === "card" && e.messageId === reply.messageId)?.chatId, dm);
    const web = "web:trae-private";
    hub.ensure({ key: web, channel: "web", channelId: "web", defaultAgent: "trae", owner: owner.id });
    await assert.rejects(bot.attachTo(bot.keyOf("oc_trae_group"), web));
  } finally {
    bot.cfg.experts = experts;
    saveConfig(original);
  }
});

test("飞书 /bot 选 Bot 与 1:1 专属绑定（boundBotId）权限隔离", { timeout: 10_000 }, async () => {
  const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
  const { createUser } = await import("../src/core/users.js");
  const { createLinkCode } = await import("../src/core/feishu-links.js");
  const { createBot } = await import("../src/core/bots.js");
  const original = structuredClone(config());
  const prevBound = bot.cfg.boundBotId;
  const owner = createUser({ name: "feishu-1to1-owner", role: "admin", password: "test-password" });
  const outsider = createUser({ name: "feishu-1to1-outsider", role: "member", password: "test-password" });
  const personalBot = createBot(owner.id, { expertId: "codex", name: "专属账本 Bot" }, ["claude", "codex"]);

  // 配置保存与重新加载保留 boundBotId
  const nextCfg = structuredClone(original);
  nextCfg.feishu.bots = [{ ...bot.cfg, boundBotId: personalBot.id }];
  saveConfig(nextCfg);
  assert.equal(loadConfig().feishu.bots[0]?.boundBotId, personalBot.id);

  try {
    bot.cfg.boundBotId = personalBot.id;
    const ownerDm = "oc_bot_1to1_owner";
    const outsiderDm = "oc_bot_1to1_outsider";

    // 1. 绑定所有者私聊后直接发消息（无需 /bot），自动挂接到专属 Bot 主对话
    await message("ou_owner", "/bind " + createLinkCode(owner.id).code, ownerDm);
    sent.length = 0;
    await message("ou_owner", "查本月账单", ownerDm);
    await tick();
    assert.equal(bot.attachedWeb(bot.keyOf(ownerDm)), personalBot.mainConvKey);
    assert.ok(sent.some((e) => cardText(e.body).includes("codex 收到：查本月账单")));

    // 1b. 已绑定专属 Bot 后，在 Web 端往该 Bot 发送任务不再向飞书发消息提醒
    sent.length = 0;
    hub.send(personalBot.mainConvKey, { text: "在网页端发一个任务", attachments: [] }, { channel: "web", channelId: "web", name: "Web" });
    await tick(200);
    assert.equal(sent.filter((e) => e.chatId === ownerDm).length, 0, "Web 端发送给 Bot 的任务不应同步到绑定的飞书聊天");

    // 2. /bot 命令也能列出自己的 Bot
    sent.length = 0;
    await message("ou_owner", "/bot", ownerDm);
    assert.ok(sent.some((e) => cardText(e.body).includes("专属账本 Bot")));

    // 3. 未被共享的其他成员私聊这个 1:1 专属机器人时，明确拒绝且绝不挂接到所有者的私人 Bot
    const prevAllow = [...bot.cfg.allowFrom];
    bot.cfg.allowFrom.push("ou_outsider");
    try {
      await message("ou_outsider", "/bind " + createLinkCode(outsider.id).code, outsiderDm);
      sent.length = 0;
      await message("ou_outsider", "偷看账本", outsiderDm);
      await tick();
      assert.equal(bot.attachedWeb(bot.keyOf(outsiderDm)), undefined);
      assert.ok(sent.some((e) => cardText(e.body).includes("仅对所属成员开放")));
    } finally {
      bot.cfg.allowFrom = prevAllow;
    }

    // 4. Bot 主动通知卡片自带「接上此 Bot 追问」一键按钮（先解除当前挂接以免被去重跳过）
    await message("ou_owner", "/detach", ownerDm);
    sent.length = 0;
    const noticeOk = await bot.sendBotNotice("ou_owner", {
      title: "专属账本 Bot · 月末异常",
      body: "检测到本月餐饮支出超预算 20%",
      convKey: personalBot.mainConvKey,
    });
    assert.equal(noticeOk, true);
    const noticeCard = sent.find((e) => e.chatId === ownerDm && e.kind === "card" && cardText(e.body).includes("月末异常"));
    assert.ok(noticeCard, "应向已有私聊会话发送带交互按钮的通知卡片");
    const noticeJson = JSON.stringify(noticeCard.body);
    assert.ok(noticeJson.includes("接上此 Bot 追问"), "卡片应包含一键接上追问按钮");
  } finally {
    bot.cfg.boundBotId = prevBound;
    saveConfig(original);
  }
});

test("绑定群审批私发本人，核对原卡与当前绑定，未绑定成员不沿用创建者身份", async () => {
  const { createUser } = await import("../src/core/users.js");
  const { createLinkCode, redeemLinkCode, unlink } = await import("../src/core/feishu-links.js");
  const { createBot } = await import("../src/core/bots.js");
  const { createBotChannel, deleteBotChannel, getChannelBot } = await import("../src/core/bot-channels.js");
  const { startBotChannelOrchestrator, stopBotChannelOrchestrator } = await import("../src/core/bot-channel-orchestrator.js");
  const owner = createUser({ name: "fs-approval", password: "password-1", role: "admin" });
  const member = createBot(owner.id, { engine: "codex", name: "群内测试" }, ["codex"]);
  const channel = createBotChannel(owner.id, { name: "群审批", botIds: [member.id], feishuBotId: "b1", feishuChatId: "oc_approve" }, ["codex"]);
  const key = getChannelBot(channel.id, member.id)!.convKey;
  const allowed = bot.cfg.allowFrom;
  bot.cfg.allowFrom = [...allowed, "ou_approved", "ou_unlinked"];
  const bind = () => redeemLinkCode(createLinkCode(owner.id).code, "b1", "ou_approved");
  startBotChannelOrchestrator();
  try {
    bind();
    sent.length = 0;
    await groupMessage("ou_approved", "群组授权测试", "oc_approve");
    for (let i = 0; i < 100 && !sent.some(s => s.chatId === "ou_approved"); i++) await tick(20);
    const card = sent.find(s => s.chatId === "ou_approved" && s.kind === "card")!;
    assert.ok(card);
    assert.match(cardText(card.body), /群审批.*群内测试/);
    assert.ok(!sent.some(s => s.chatId === "oc_approve" && buttonValue(s.body, "允许一次")));
    const value = buttonValue(card.body, "我的本会话全部允许");
    assert.ok(value && buttonValue(card.body, "本次任务全部允许"));
    const respond = (id: string, messageId = card.messageId) => (bot as any).handleCardAction({
      token: "t" + ++cardToken, operator: { open_id: id }, context: { open_chat_id: "oc_dm", open_message_id: messageId },
      action: { value: { ...value, u: id } },
    });
    assert.equal((await respond("ou_unlinked")).toast.type, "error");
    assert.equal((await respond("ou_approved", "other")).toast.type, "error");
    unlink("b1", "ou_approved");
    assert.equal((await respond("ou_approved")).toast.type, "error");
    bind();
    assert.equal((await respond("ou_approved")).toast.type, "success");
    await tick();
    assert.equal(outcomes.at(-1)?.settlement, "allow-once");
    await groupMessage("ou_unlinked", "群组授权测试", "oc_approve");
    for (let i = 0; i < 100 && !interactions.listPending(key).length; i++) await tick(20);
    const ix = interactions.listPending(key)[0]!;
    assert.ok(ix.spec.kind === "approval" && ix.spec.allowTask && !ix.spec.allowActorSession);
    assert.ok(!sent.some(s => s.chatId === "ou_unlinked" && buttonValue(s.body, "允许一次")));
    assert.ok(interactions.decide(ix.id, "allow-task", "代审", owner.id));
    await tick();
  } finally {
    bot.cfg.allowFrom = allowed;
    unlink("b1", "ou_approved");
    deleteBotChannel(owner.id, channel.id);
    stopBotChannelOrchestrator();
  }
});

test("收尾", () => {
  bot.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});
