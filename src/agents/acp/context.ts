import { RICH_REPLY_LINES, today } from "../../core/expert-prompt.js";
import { MEMORY_MCP_NAME, memoryMcpSpawn } from "../../core/memory-mcp.js";
import { codexSkillLines } from "../../core/skill-runtime.js";
import { directMcpOf, MCP_HUB_NAME, mcpHubPrompt, mcpHubSpawn, shouldUseMcpHub, MEMOS_MCP_NAME, memosMcpSpawn, SKILLS_MCP_NAME, skillsMcpSpawn, TASKS_MCP_NAME, tasksMcpSpawn } from "../../core/tasks-mcp.js";
import { resolveCommand } from "./which.js";
import type { SessionOptions } from "../../core/types.js";
import type { McpServer } from "./connection.js";

/** 计划模式：dsh 的计划模式 ACP 切不了，用只读沙箱 + 提示词代替 */
const PLAN_LINES = [
  "## 计划模式（agent-loft）",
  "",
  "现在是计划模式：只读、只出方案。可以读文件、搜索、跑只读命令来摸清情况，但不要改任何文件、不要提交，也不要申请越过沙箱。",
  "把完整方案（目标、要改哪些地方、步骤、风险、怎么验证）写在回复里，然后停下来等用户批准；用户关掉计划模式后才动手。",
];

/** 两个 ACP 客户端共用的 Loft 回复格式、个人记忆和技能说明。 */
export function appendPrompt(opts: SessionOptions, engine: "dsh" | "agy" | "trae" | "omp" = "dsh"): string {
  return [
    RICH_REPLY_LINES.join("\n"),
    `今天是 ${today()}。`,
    engine === "agy" ? "需要用户在几个选项中选择时，使用 ask_question 工具，等待用户作答。" : engine === "trae" || engine === "omp" ? "需要用户选择时，在回复中提问并等待下一条消息。" : "ask_user_question 工具在这里用不了（没有提问界面）：需要用户拿主意时，直接在回复里问，然后结束这一轮。",
    opts.memory?.prompt,
    opts.memoPrompt,
    opts.devicePrompt,
    codexSkillLines(opts.skills).join("\n"),
    engine === "trae" ? undefined : mcpHubPrompt(opts),
    opts.plan ? PLAN_LINES.join("\n") : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function pairs(rec: Record<string, string> | undefined): { name: string; value: string }[] {
  return Object.entries(rec ?? {}).map(([name, value]) => ({ name, value }));
}

/** 记忆 / 定时任务 / 技能 MCP，加上个人选的 MCP。返回挂上的和没挂的（「调用前询问」、SSE、找不到命令） */
export function mcpServersOf(opts: SessionOptions, engine: "agy" | "dsh" | "omp" = "dsh"): { servers: McpServer[]; skipped: string[] } {
  const servers: McpServer[] = [];
  const skipped: string[] = [];
  const stdio = (name: string, spec: { command: string; args: string[]; env?: Record<string, string> }) =>
    servers.push({ name, command: spec.command, args: spec.args, env: pairs(spec.env) });
  if (opts.memory) stdio(MEMORY_MCP_NAME, memoryMcpSpawn(opts.memory.userId, engine, { search: !!opts.memory.search, ...(opts.memory.convKey ? { convKey: opts.memory.convKey } : {}), ...(opts.memory.botId ? { botId: opts.memory.botId } : {}), ...(opts.memory.sharedBot ? { sharedBot: true } : {}) }));
  if (opts.tasks) {
    stdio(
      TASKS_MCP_NAME,
      tasksMcpSpawn(opts.tasks.userId, opts.tasks.convKey, engine, {
        ...(opts.tasks.botId ? { botId: opts.tasks.botId } : {}),
        ...(opts.tasks.channelId ? { channelId: opts.tasks.channelId } : {}),
      }),
    );
    stdio(SKILLS_MCP_NAME, skillsMcpSpawn(opts.tasks.userId, opts.tasks.convKey, engine));
    stdio(MEMOS_MCP_NAME, memosMcpSpawn(opts.tasks.userId, opts.tasks.convKey, engine));
    if (shouldUseMcpHub(opts)) stdio(MCP_HUB_NAME, mcpHubSpawn(opts.tasks.userId, opts.tasks.convKey, engine));
  }
  const builtin = opts.builtinMcp;
  for (const [name, spec] of Object.entries(directMcpOf(opts))) {
    if ((opts.expert ?? builtin)?.askMcp.includes(name) || spec.type === "sse") {
      skipped.push(name);
      continue;
    }
    if (spec.type === "http") {
      servers.push({ type: "http", name, url: spec.url, headers: pairs(spec.headers) });
      continue;
    }
    // ACP 要求绝对路径
    const command = resolveCommand(spec.command, spec.env?.PATH);
    if (!command) {
      skipped.push(name);
      continue;
    }
    stdio(name, { command, args: spec.args, env: spec.env });
  }
  return { servers, skipped };
}
