import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvents, InteractionSpec, SessionOptions, TokenUsage, TurnResult } from "../src/core/types.js";

process.env.AGENT_LOFT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "aim-claude-session-"));
const { ClaudeSession, expertOptions } = await import("../src/agents/claude/session.js");
const { recordUsage, usageOf } = await import("../src/core/usage.js");
const { closeDatabaseForTest } = await import("../src/core/db.js");
after(() => closeDatabaseForTest());

function modelUsage(overrides: Partial<ModelUsage> = {}): ModelUsage {
  return {
    inputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0,
    webSearchRequests: 0, costUSD: 0, contextWindow: 200000, maxOutputTokens: 32000,
    ...overrides,
  };
}

function makeSession(opts: Partial<SessionOptions> = {}) {
  const results: TurnResult[] = [];
  const usages: TokenUsage[] = [];
  const errors: unknown[] = [];
  const cumulativeFlags: (boolean | undefined)[] = [];
  const events: AgentEvents = {
    onStep: () => {}, onTextDelta: () => {}, onText: () => {}, onSessionId: () => {},
    onResult: (r) => results.push(r),
    onError: (e) => errors.push(e),
    onUsage: (u, cumulative) => { usages.push(u); cumulativeFlags.push(cumulative); },
  };
  const session = new ClaudeSession({ cwd: "/tmp", uploadsDir: "/tmp", ...opts }, events, async () => ({ settlement: "deny", answers: {} }));
  // 直接投递 SDK 结果，验证会话到回复页脚的事件，不启动 Claude CLI。
  const result = (usage: Record<string, ModelUsage> | undefined, subtype = "success") => (session as any).handle({
    type: "result", subtype, result: "完成", duration_ms: 1000, total_cost_usd: 0.1, modelUsage: usage,
  });
  return { results, usages, errors, cumulativeFlags, result };
}

test("Claude 专家的外接 MCP 走网关，保留机器 MCP 和子智能体 MCP", () => {
  const remote = { type: "sse" as const, url: "https://example.com/sse", headers: {} };
  const local = { type: "stdio" as const, command: "node", args: ["mcp.js"], env: {} };
  const opts: SessionOptions = {
    cwd: "/tmp", uploadsDir: "/tmp", tasks: { userId: "u1", convKey: "web:claude" },
    expert: {
      id: "e1", rev: 1, name: "测试专家", prompt: "", basePrompt: "lean", access: "web", webSearch: false, webFetch: false,
      skills: [], mcp: { remote }, mcpDescriptions: { remote: "外接工具" }, askMcp: ["remote"], machineMcp: [], codexTools: [], memory: false,
      subagents: [{ name: "子智能体", key: "sub", description: "测试", prompt: "", access: "web", webSearch: false, webFetch: false, skills: [], mcp: { sub_mcp: local } }],
    },
  };
  const active = expertOptions(opts);
  assert.ok(active.mcpServers?.agent_loft_mcp_hub);
  assert.equal(active.mcpServers?.remote, undefined);
  assert.ok(Array.isArray(active.tools) && !active.tools.includes("ToolSearch"));
  assert.match(JSON.stringify(active.systemPrompt), /remote · 外接工具（调用前需确认）/);
  assert.deepEqual(active.agents?.sub?.mcpServers, [{ sub_mcp: local }]);

  const builtin = expertOptions({ ...opts, expert: undefined, builtinMcp: {
    mcp: { machine: local, remote }, mcpDescriptions: { remote: "外接工具" }, askMcp: [], machineMcp: [], inheritMachine: false,
  } });
  assert.deepEqual(builtin.mcpServers?.machine, local);
  assert.ok(builtin.mcpServers?.agent_loft_mcp_hub);
  assert.equal(builtin.strictMcpConfig, true);
  assert.deepEqual(expertOptions({ ...opts, tasks: undefined }).mcpServers?.remote, remote);
});

test("Claude 回复同时保留费用和本轮 Token，包含全部模型及缓存，推理不重复算", () => {
  const s = makeSession();
  const helper = modelUsage({ inputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 20, outputTokens: 15 });
  s.result({
    main: modelUsage({ inputTokens: 100, cacheReadInputTokens: 200, cacheCreationInputTokens: 10, outputTokens: 50, thinkingTokens: 20 }),
    helper,
  });
  assert.equal(s.results[0]?.tokens, 500);
  assert.equal(s.results[0]?.costUsd, 0.1);
  assert.equal(s.results[0]?.durationMs, 1000);
  assert.deepEqual(s.usages[0], { input: 105, cacheRead: 300, cacheWrite: 30, output: 65, reasoning: 20, costUsd: 0 });
  s.result({
    main: modelUsage({ inputTokens: 200, cacheReadInputTokens: 500, cacheCreationInputTokens: 20, outputTokens: 100, thinkingTokens: 40 }),
    helper,
  });
  assert.equal(s.results[1]?.tokens, 460, "第二轮取累计差额，不把上一轮再算一次");
  assert.deepEqual(s.cumulativeFlags, [true, true], "会话汇总仍接收累计值");
});

test("恢复或分叉 Claude 会话时，用已保存的累计统计扣除历史 Token", () => {
  for (const fork of [false, true]) {
    const resumeId = `saved-${fork}`;
    recordUsage(resumeId, { input: 100, cacheRead: 1000, cacheWrite: 200, output: 50, reasoning: 20 }, true);
    const s = makeSession({ resumeId, fork });
    s.result({ main: modelUsage({ inputTokens: 110, cacheReadInputTokens: 1200, cacheCreationInputTokens: 220, outputTokens: 70 }) });
    assert.equal(s.results[0]?.tokens, 250);
    assert.equal(usageOf(resumeId)?.input, 100, "读基线时不改历史统计");
  }
});

test("恢复时缺少历史统计或累计值倒退，先建立起点，后续正常计算本轮 Token", () => {
  const s = makeSession({ resumeId: "unknown-session" });
  s.result({ main: modelUsage({ inputTokens: 1500 }) });
  assert.equal(s.results[0]?.tokens, undefined);
  s.result({ main: modelUsage({ inputTokens: 1800 }) });
  assert.equal(s.results[1]?.tokens, 300);
  s.result({ main: modelUsage({ inputTokens: 500 }) });
  assert.equal(s.results[2]?.tokens, undefined);
  s.result({ main: modelUsage({ inputTokens: 600 }) });
  assert.equal(s.results[3]?.tokens, 100);
});

test("空用量不显示虚假的零值，错误结果有用量时也更新起点", () => {
  const s = makeSession();
  s.result({ main: modelUsage({ inputTokens: 100 }) });
  s.result({}, "error_during_execution");
  s.result({ main: modelUsage({ inputTokens: 150 }) });
  assert.equal(s.results[1]?.tokens, 50, "崩溃时的零用量不覆盖起点");
  s.result({ main: modelUsage({ inputTokens: 175 }) }, "error_during_execution");
  s.result({ main: modelUsage({ inputTokens: 200 }) });
  assert.equal(s.results[2]?.tokens, 25, "报错轮次的消耗不算到下一轮");
  s.result(undefined);
  assert.equal(s.results[3]?.tokens, undefined);
  assert.equal(s.errors.length, 2);
  assert.equal(s.usages.length, 4);
});

function permissionSession(opts: Partial<SessionOptions> = {}, settlement: "deny" | "allow-session" | "allow-once" = "deny") {
  const asked: InteractionSpec[] = [];
  const events: AgentEvents = { onStep: () => {}, onTextDelta: () => {}, onText: () => {}, onSessionId: () => {}, onResult: () => {}, onError: () => {} };
  const session = new ClaudeSession({ cwd: "/tmp", uploadsDir: "/tmp", ...opts }, events, async (spec) => {
    asked.push(spec);
    return { settlement, answers: spec.kind === "question" ? { [spec.questions[0]!.id]: ["甲"] } : {} };
  }) as any;
  return { session, asked, use: (tool: string, input: Record<string, unknown> = {}) => session.canUseTool(tool, input) as Promise<{ behavior: string }> };
}

const askMcpConfig = { mcp: { guarded: { type: "http" as const, url: "https://x.example", headers: {} } }, askMcp: ["guarded"], machineMcp: [], inheritMachine: false };

test("Claude 的网关工具由主进程审批", async () => {
  const s = permissionSession({ builtinMcp: askMcpConfig, tasks: { userId: "u1", convKey: "web:claude" } });
  assert.equal((await s.use("mcp__agent_loft_mcp_hub__call_mcp_tool")).behavior, "allow");
  assert.equal(s.asked.length, 0);
});

test("完全允许：不弹授权；提问和标了「调用前询问」的 MCP 照常问", async () => {
  const s = permissionSession({ permission: "full", builtinMcp: askMcpConfig }, "deny");
  assert.equal((await s.use("Bash", { command: "rm -rf /tmp/x" })).behavior, "allow");
  assert.equal((await s.use("Write", { file_path: "/etc/x" })).behavior, "allow");
  assert.equal(s.asked.length, 0);
  assert.equal((await s.use("mcp__guarded__run")).behavior, "deny");
  assert.equal(s.asked.length, 1);
  const questions = [{ question: "选哪个", options: [{ label: "甲" }] }];
  assert.equal((await s.use("AskUserQuestion", { questions })).behavior, "allow");
  assert.equal(s.asked[1]!.kind, "question");
});

test("「调用前询问」的 MCP：点过全部允许也问，也不给全部允许、总是允许的按钮", async () => {
  const s = permissionSession({ builtinMcp: askMcpConfig }, "allow-session");
  assert.equal((await s.use("Bash", { command: "npm test" })).behavior, "allow");
  s.asked.length = 0;
  assert.equal((await s.use("Bash", { command: "npm run other" })).behavior, "allow");
  assert.equal(s.asked.length, 0, "点过全部允许，普通工具不再问");
  await s.use("mcp__guarded__run");
  assert.equal(s.asked.length, 1);
  const spec = s.asked[0]!;
  assert.ok(spec.kind === "approval" && !spec.allowSession && !spec.alwaysLabel);
});

test("成员的对话不给「本会话全部允许」按钮", async () => {
  const s = permissionSession({ noSessionGrant: true }, "allow-once");
  await s.use("Bash", { command: "npm test" });
  const spec = s.asked[0]!;
  assert.ok(spec.kind === "approval" && !spec.allowSession);
});

test("切换级别：调低后马上恢复询问，点过的全部允许也作废；调高马上放行", async () => {
  const s = permissionSession({ permission: "full" }, "deny");
  assert.equal((await s.use("Bash", { command: "a" })).behavior, "allow");
  await s.session.setPermission("ask");
  assert.equal((await s.use("Bash", { command: "a" })).behavior, "deny");
  await s.session.setPermission("full");
  assert.equal((await s.use("Bash", { command: "a" })).behavior, "allow");

  const clicked = permissionSession({}, "allow-session");
  await clicked.use("Bash", { command: "a" });
  assert.equal(clicked.session.allowAll, true);
  await clicked.session.setPermission("edit");
  assert.equal(clicked.session.allowAll, false);
});

test("计划模式：批准方案切回对话的级别并告诉核心；不批留在计划模式；完全允许也不替用户批，计划模式下不沿用全部放行", async () => {
  const planModes: boolean[] = [];
  const approved = permissionSession({ plan: true, permission: "auto" }, "allow-once");
  approved.session.events.onPlanMode = (on: boolean) => planModes.push(on);
  const res = (await approved.use("ExitPlanMode", { plan: "1. 改 a.ts" })) as any;
  assert.equal(res.behavior, "allow");
  assert.deepEqual(res.updatedPermissions, [{ type: "setMode", mode: "auto", destination: "session" }]);
  const spec = approved.asked[0]!;
  assert.ok(spec.kind === "approval" && spec.detail === "1. 改 a.ts" && spec.allowLabel === "开始执行" && !spec.allowSession);
  assert.deepEqual(planModes, [false]);
  assert.equal(approved.session.opts.plan, false);

  const rejected = permissionSession({ plan: true, permission: "full" }, "deny");
  assert.equal((await rejected.use("ExitPlanMode", { plan: "x" })).behavior, "deny");
  assert.equal(rejected.asked.length, 1, "完全允许也要用户自己批方案");
  assert.equal(rejected.session.opts.plan, true);
  assert.equal((await rejected.use("Bash", { command: "echo hi > a" })).behavior, "deny", "计划模式下不沿用全部放行");
  rejected.session.handle({ type: "system", subtype: "status", status: null, permissionMode: "default", uuid: "u", session_id: "s" });
  assert.equal(rejected.session.opts.plan, false, "CLI 报模式变了就跟着走");
  assert.equal((await rejected.use("Bash", { command: "echo hi > a" })).behavior, "allow");
});
