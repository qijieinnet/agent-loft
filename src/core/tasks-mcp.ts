// 定时任务工具的 MCP 服务（mcp/tasks-server.ts）怎么拉起：Claude 和 Codex 的配置共用这一份。
//
// 和记忆工具不同，它自己不碰数据文件：每次工具调用都经本机的 unix socket 转给主进程（tasks-bridge.ts）——
// 调度器在主进程里（新建的任务要马上排进去），创建 / 修改前要弹授权卡，也只有主进程弹得出来。
//
// 是谁、在哪条对话里，由拉起时的环境变量定死，并带着主进程签的名：工具参数里没有用户，
// 子进程也伪造不了别人的身份（密钥只在主进程内存里，每次启动换一个）。
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { taskTimeZone } from "./task-schedule.js";
import { home } from "../home.js";
import { MCP_HUB_DEFINITIONS } from "../mcp/hub-tools.js";
import { tsxLoader, type StdioSpawn } from "./memory-mcp.js";
import type { SessionOptions } from "./types.js";

export const TASKS_MCP_NAME = "agent_loft_tasks";
export const MCP_HUB_NAME = "agent_loft_mcp_hub";
export const MCP_HUB_TOOL_NAMES = MCP_HUB_DEFINITIONS.map(({ name }) => name);
export const MCP_HUB_TOOLS = new Set(MCP_HUB_TOOL_NAMES.map((name) => `mcp__${MCP_HUB_NAME}__${name}`));

const serverPath = fileURLToPath(new URL("../mcp/tasks-server.ts", import.meta.url));

/** unix socket 路径有长度限制（macOS 104 字节）：家目录太深就放到临时目录 */
export const tasksSocketPath = (() => {
  if (process.platform === "win32") return "\\\\.\\pipe\\agent-loft-tasks-" + crypto.randomUUID();
  const inHome = path.join(home, "run", "tasks.sock");
  if (inHome.length < 100) return inHome;
  const tag = crypto.createHash("sha256").update(home).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), `agent-loft-${tag}.sock`);
})();

const secret = crypto.randomBytes(32);

export function signTaskCaller(userId: string, convKey: string): string {
  return crypto.createHmac("sha256", secret).update(`${userId}\n${convKey}`).digest("hex");
}

export function verifyTaskCaller(userId: string, convKey: string, sig: string): boolean {
  const want = Buffer.from(signTaskCaller(userId, convKey), "hex");
  const got = Buffer.from(String(sig), "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/**
 * 技能工具（让 agent 帮用户建、改技能）也走这条通道：同一个服务脚本，AGENT_LOFT_TOOLSET=skills 时
 * 只报技能那几个工具，主进程按工具名分给 skills-bridge.ts。单独挂成一个 MCP 服务，工具名才叫得顺。
 */
export const SKILLS_MCP_NAME = "agent_loft_skills";

export const MEMOS_MCP_NAME = "agent_loft_memos";

export function memosMcpSpawn(userId: string, convKey: string, via: string): StdioSpawn {
  const base = tasksMcpSpawn(userId, convKey, via);
  return { ...base, env: { ...base.env, AGENT_LOFT_TOOLSET: "memos" } };
}

export function skillsMcpSpawn(userId: string, convKey: string, via: string): StdioSpawn {
  const base = tasksMcpSpawn(userId, convKey, via);
  return { ...base, env: { ...base.env, AGENT_LOFT_TOOLSET: "skills" } };
}

export function mcpHubSpawn(userId: string, convKey: string, via: string): StdioSpawn {
  const base = tasksMcpSpawn(userId, convKey, via);
  return { ...base, env: { ...base.env, AGENT_LOFT_TOOLSET: "mcp_hub" } };
}

function externalNames(opts: SessionOptions): string[] {
  const selected = opts.expert ?? opts.builtinMcp;
  return Object.keys(selected?.mcp ?? {}).filter((name) => !selected?.mcpDescriptions || Object.hasOwn(selected.mcpDescriptions, name));
}

export function shouldUseMcpHub(opts: SessionOptions): boolean {
  return process.env.AGENT_LOFT_MCP_HUB !== "0" && !!opts.tasks && externalNames(opts).length > 0;
}

export function directMcpOf(opts: SessionOptions) {
  const selected = opts.expert ?? opts.builtinMcp;
  const mcp = selected?.mcp ?? {};
  if (!shouldUseMcpHub(opts)) return mcp;
  const descriptions = selected?.mcpDescriptions;
  return descriptions ? Object.fromEntries(Object.entries(mcp).filter(([name]) => !Object.hasOwn(descriptions, name))) : {};
}

export function mcpHubPrompt(opts: SessionOptions): string | undefined {
  if (!shouldUseMcpHub(opts)) return undefined;
  const selected = opts.expert ?? opts.builtinMcp;
  const directory = externalNames(opts).sort().map((name) => {
    const description = selected?.mcpDescriptions?.[name]?.replace(/\s+/g, " ").replaceAll("<", "‹").replaceAll(">", "›").trim().slice(0, 160);
    return `- ${name}${description ? ` · ${description}` : ""}${selected?.askMcp.includes(name) ? "（调用前需确认）" : ""}`;
  });
  return ["## 外接 MCP", "先用 search_mcp_tools 查找工具和参数，再用 call_mcp_tool 按服务名和工具名调用。", ...directory].join("\n");
}

export function tasksMcpSpawn(userId: string, convKey: string, via: string, opts: { botId?: string; channelId?: string } = {}): StdioSpawn {
  return {
    command: process.execPath,
    args: ["--import", tsxLoader, serverPath],
    env: {
      AGENT_LOFT_TASKS_SOCKET: tasksSocketPath,
      AGENT_LOFT_TASKS_USER: userId,
      AGENT_LOFT_TASKS_CONV: convKey,
      AGENT_LOFT_TASKS_SIG: signTaskCaller(userId, convKey),
      AGENT_LOFT_TASKS_VIA: via,
      AGENT_LOFT_TZ: taskTimeZone(userId),
      ...(opts.botId ? { AGENT_LOFT_BOT_ID: opts.botId } : {}),
      ...(opts.channelId ? { AGENT_LOFT_CHANNEL_ID: opts.channelId } : {}),
    },
  };
}

/** 工具调用最多等多久（含等用户点授权卡与跨 Bot 长任务委托，统一 120 分钟）。Codex 默认 60 秒、Pi 默认 30 秒，要显式放宽 */
export const TASK_TOOL_TIMEOUT_SEC = 120 * 60;
