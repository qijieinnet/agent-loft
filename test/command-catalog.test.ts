import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCatalog,
  buildScopedCatalog,
  cleanCustomCommands,
  cleanScopedCommands,
  expandChannelCommand,
  expandCustomCommand,
  expandScopedCommand,
} from "../src/core/command-catalog.js";
import { parseCommand } from "../src/core/commands.js";

const native = [
  { name: "compact", description: "压缩上下文" },
  { name: "model", description: "Claude 自己的 /model，会被 agent-loft 拦下" },
  { name: "review", description: "审查", args: "<pr>" },
  { name: "compact", description: "重复的" },
];

test("只发一个斜杠（含全角）列出命令；其它照旧", () => {
  assert.deepEqual(parseCommand("/"), { kind: "commands" });
  assert.deepEqual(parseCommand(" ／ "), { kind: "commands" });
  assert.deepEqual(parseCommand("/compact"), { kind: "chat", text: "/compact" });
});

test("合并内置与原生命令：重名丢弃、去重、必填参数不可一键执行", () => {
  const list = buildCatalog({ allowedAgents: ["claude"], native, prefs: undefined });
  const names = list.map((c) => c.name);
  assert.equal(names.filter((n) => n === "model").length, 1);
  assert.equal(list.find((c) => c.name === "model")!.source, "agent-loft");
  assert.equal(names.filter((n) => n === "compact").length, 1);
  // 单 agent：不列切换命令
  assert.ok(!names.includes("agent") && !names.includes("codex") && !names.includes("claude"));
  assert.equal(list.find((c) => c.name === "review")!.runnable, false);
  assert.equal(list.find((c) => c.name === "compact")!.runnable, true);
  assert.equal(list.find((c) => c.name === "new")!.runnable, true, "可选参数不挡一键执行");
  assert.equal(list.find((c) => c.name === "cd")!.runnable, false);
});

test("按配置排序：排过的在前，没排过的按默认顺序接在后面；隐藏只打标记", () => {
  const list = buildCatalog({
    allowedAgents: ["claude", "codex"],
    native,
    prefs: { order: ["compact", "status", "gone-skill"], hidden: ["help"] },
  });
  assert.deepEqual(
    list.slice(0, 3).map((c) => c.name),
    ["compact", "status", "new"],
  );
  assert.ok(list.some((c) => c.name === "codex"));
  assert.equal(list.find((c) => c.name === "help")!.hidden, true);
  assert.ok(!list.some((c) => c.name === "gone-skill"), "配置里有但已经不存在的命令不凭空出现");
  assert.equal(list.find((c) => c.name === "compact")!.hidden, false, "保存过的原生命令照用户的选择");
  assert.equal(list.find((c) => c.name === "review")!.hidden, true, "没保存过的原生命令默认不勾");
});

test("默认：内置命令按常用程度排在最前，agent 原生命令排在后面且默认不勾", () => {
  const list = buildCatalog({ allowedAgents: ["claude"], native, prefs: undefined });
  assert.deepEqual(
    list.slice(0, 3).map((c) => c.name),
    ["new", "stop", "model"],
  );
  const firstNative = list.findIndex((c) => c.source === "agent");
  assert.ok(firstNative > 0 && list.slice(0, firstNative).every((c) => c.source === "agent-loft"));
  assert.ok(list.slice(firstNative).every((c) => c.source === "agent" && c.hidden));
  assert.ok(list.filter((c) => c.source === "agent-loft").every((c) => !c.hidden));
});

const { toFeishuCommands, planSync } = await import("../src/channels/feishu/slash-sync.js");

const entry = (name: string, extra: Partial<{ args: string; description: string; hidden: boolean }> = {}) => ({
  name,
  description: extra.description ?? `说明 ${name}`,
  source: "agent-loft" as const,
  runnable: true,
  hidden: extra.hidden ?? false,
  ...(extra.args ? { args: extra.args } : {}),
});

test("转成飞书指令：名字不合规的跳过、隐藏的不注册、参数并进说明、说明截到 100 字", () => {
  const { commands, skipped } = toFeishuCommands([
    entry("new", { args: "[模型]", description: "开一条新会话" }),
    entry("plugin:skill"),
    entry("Upper"),
    entry("help", { hidden: true }),
    entry("long", { description: "长".repeat(300) }),
    entry("new"),
  ]);
  assert.deepEqual(commands.map((c) => c.command), ["new", "long"]);
  assert.equal(commands[0]!.description, "[模型] 开一条新会话");
  assert.equal(Array.from(commands[1]!.description).length, 100);
  assert.deepEqual(skipped, ["plugin:skill", "Upper"]);
});

test("同步计划：顺序一致只改说明，不一致整体重建", () => {
  const desired = [
    { command: "new", description: "a" },
    { command: "status", description: "b" },
  ];
  const remote = (names: string[], desc: (n: string) => string = (n) => (n === "new" ? "a" : "b")) =>
    names.map((n, i) => ({ command_id: String(i), command: n, description: { default_value: desc(n) } }));
  assert.deepEqual(planSync(remote(["new", "status"]), desired), { action: "none" });
  assert.deepEqual(planSync(remote(["new", "status"], () => "旧"), desired), {
    action: "patch",
    updates: [
      { id: "0", description: "a" },
      { id: "1", description: "b" },
    ],
  });
  assert.deepEqual(planSync(remote(["status", "new"]), desired), { action: "rebuild" });
  assert.deepEqual(planSync(remote(["new"]), desired), { action: "rebuild" });
});

test("/autoedit 解析：不带参数是切换，认 on/off/开/关，其它当聊天", () => {
  assert.deepEqual(parseCommand("/autoedit"), { kind: "autoedit" });
  assert.deepEqual(parseCommand("/autoedit on"), { kind: "autoedit", on: true });
  assert.deepEqual(parseCommand("/autoedit 关"), { kind: "autoedit", on: false });
  assert.deepEqual(parseCommand("/autoedit maybe"), { kind: "chat", text: "/autoedit maybe" });
});

test("自定义命令：展开提示词，$ARGUMENTS 换成参数，没写就把参数接在后面", () => {
  const custom = [
    { name: "review", description: "审查", prompt: "请审查这些改动：$ARGUMENTS" },
    { name: "plan", description: "", prompt: "先列计划，不要动代码" },
  ];
  assert.equal(expandCustomCommand("/review src/a.ts", custom), "请审查这些改动：src/a.ts");
  assert.equal(expandCustomCommand("/review", custom), "请审查这些改动：");
  assert.equal(expandCustomCommand("/plan", custom), "先列计划，不要动代码");
  assert.equal(expandCustomCommand("／PLAN 登录页", custom), "先列计划，不要动代码\n\n登录页");
  // 不是整条命令、不认识的名字：不展开
  assert.equal(expandCustomCommand("看下 /plan", custom), null);
  assert.equal(expandCustomCommand("/plan\n第二行", custom), null);
  assert.equal(expandCustomCommand("/compact", custom), null);
  assert.equal(expandCustomCommand("/plan", undefined), null);
});

test("自定义命令进命令表：排在内置后面、原生前面，和原生重名时盖过原生", () => {
  const list = buildCatalog({
    allowedAgents: ["claude"],
    native,
    prefs: { order: [], hidden: [], custom: [{ name: "compact", description: "我的压缩", prompt: "总结一下：$ARGUMENTS" }] },
  });
  const compact = list.filter((c) => c.name === "compact");
  assert.equal(compact.length, 1);
  assert.equal(compact[0]!.source, "custom");
  assert.equal(compact[0]!.args, "[参数]");
  assert.equal(compact[0]!.runnable, true);
  const idx = (n: string) => list.findIndex((c) => c.name === n);
  assert.ok(idx("help") < idx("compact") && idx("compact") < idx("review"));
});

test("整理自定义命令：保存时不合规直接报错，读配置时悄悄丢掉", () => {
  assert.deepEqual(cleanCustomCommands([{ name: " /Plan ", description: " d ", prompt: " p " }], true), [
    { name: "plan", description: "d", prompt: "p" },
  ]);
  assert.throws(() => cleanCustomCommands([{ name: "new", description: "", prompt: "x" }], true), /内置命令/);
  assert.throws(() => cleanCustomCommands([{ name: "a b", description: "", prompt: "x" }], true), /不合规/);
  assert.throws(() => cleanCustomCommands([{ name: "x", description: "", prompt: " " }], true), /不能为空/);
  assert.throws(
    () => cleanCustomCommands([{ name: "x", description: "", prompt: "1" }, { name: "x", description: "", prompt: "2" }], true),
    /重复/,
  );
  assert.deepEqual(cleanCustomCommands([{ name: "new", prompt: "x" }, { name: "ok", prompt: "y" }, null, "junk"]), [
    { name: "ok", description: "", prompt: "y" },
  ]);
  assert.deepEqual(cleanCustomCommands(undefined), []);
});

test("Bot / 群组专属快捷指令：允许中文和原引擎同名指令，支持直接展开与群内 @点名 + 指令展开", () => {
  const cleaned = cleanScopedCommands(
    [
      { name: " /Status ", description: " 进度汇总 ", prompt: "汇报当前进度" },
      { name: "发布", description: "走发布流程", prompt: "按规范发布：$ARGUMENTS" },
      { name: "Review-PR", description: "", prompt: "审查改动" },
    ],
    true,
  );
  assert.deepEqual(cleaned, [
    { name: "status", description: "进度汇总", prompt: "汇报当前进度" },
    { name: "发布", description: "走发布流程", prompt: "按规范发布：$ARGUMENTS" },
    { name: "review-pr", description: "", prompt: "审查改动" },
  ]);
  assert.throws(() => cleanScopedCommands([{ name: "bad name", description: "", prompt: "x" }], true), /不合规/);
  assert.throws(
    () => cleanScopedCommands([{ name: "发布", description: "", prompt: "1" }, { name: "发布", description: "", prompt: "2" }], true),
    /重复/,
  );

  // Bot 展开
  assert.equal(expandScopedCommand("/status", cleaned), "汇报当前进度");
  assert.equal(expandScopedCommand("／发布 desktop-v0.1.41", cleaned), "按规范发布：desktop-v0.1.41");
  assert.equal(expandScopedCommand("/review-pr auth.ts", cleaned), "审查改动\n\nauth.ts");
  assert.equal(expandScopedCommand("/unknown", cleaned), null);

  // 群组展开：同时支持纯指令与前置 @提及 + 指令
  assert.equal(expandChannelCommand("/发布 v0.2.272", cleaned), "按规范发布：v0.2.272");
  assert.equal(expandChannelCommand("@马文 /review-pr 登录页", cleaned), "@马文 审查改动\n\n登录页");
  assert.equal(expandChannelCommand("@全体 ／status", cleaned), "@全体 汇报当前进度");
  assert.equal(expandChannelCommand("请 @马文 看下 /status", cleaned), null);

  // 命令目录仅包含专属指令，带 $ARGUMENTS 的不可一键直发
  const catalog = buildScopedCatalog(cleaned);
  assert.deepEqual(
    catalog.map((c) => ({ name: c.name, args: c.args, runnable: c.runnable, source: c.source })),
    [
      { name: "status", args: undefined, runnable: true, source: "custom" },
      { name: "发布", args: "<参数>", runnable: false, source: "custom" },
      { name: "review-pr", args: undefined, runnable: true, source: "custom" },
    ],
  );
});
