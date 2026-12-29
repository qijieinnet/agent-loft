// Bot 一等实体与多人共享模型（支持个人私有 Bot + 站内成员共享 Bot）。
//
// 核心分层：
//   - 新 Bot 直接绑定引擎，独立选择技能与 MCP；旧自定义专家绑定保留到所有者主动切换。
//   - Bot（本模块）：有状态数字联系人（身份、soul 人设、Notebook 工作状态本、固定主对话、可选共享对话与成员私聊、
//     Scout 低成本模型、Heartbeat 配置、通知策略与安静时段）；
//   - Conversation（store.ts）：底层消息流，通过 botId / botRole 归属到 Bot，复用全部 Hub/引擎/审批/前端渲染。
//
// 多人模式边界：
//   - 私有 Bot：仅 owner 可见（比普通会话更严，管理员也不能越权查看他人私人 Bot）；
//   - 共享 Bot：owner 添加站内成员后，直接为该成员创建仅本人可见的专属私聊（botRole="dm"），
//     每位成员各自维护独立的私聊对话、Bot 专属记忆、工作状态本（Notebook）、工具配置与通知策略，互不串台；
//     多人共聊协作统一由群组（Bot Channels）承载。
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { accountBoundEngine, config, resolveWorkspacePath } from "./config.js";
import { cleanScopedCommands, type CustomCommand } from "./command-catalog.js";
import { sql, transaction } from "./db.js";
import { purgeBotMemory } from "./memory.js";
import { unbindAllBindingsForEntity } from "./memory-sync-scopes.js";
import { canUseExpert, expertWorkspacePath, getExpert, isBuiltin, validateToolSelection, type Engine, type ExpertTools } from "./experts.js";
import { canUseMcp, isMachineId } from "./mcp.js";
import { activeSkills } from "./skills.js";
import {
  agentBinding,
  BOT_THREAD_DEFAULT_TITLE,
  deleteConversation,
  ensureConversation,
  flushStore,
  listConversations,
  getConversation,
  updateAgentBinding,
  updateConversation,
  type Conversation,
} from "./store.js";
import { listBotTasks, PUSH_CHANNELS, type PushChannel, type Task } from "./tasks.js";
import { formatDateTime, serverTimeZone } from "./task-schedule.js";
import { createWorktree, probeWorktree, removeWorktree } from "./worktree.js";
import { canUseFiles, getUser, isAdmin, listUsers, type User } from "./users.js";
import { canAccessChannelConv, purgeBotFromAllChannels } from "./bot-channels.js";

export type QuietHours = {
  enabled: boolean;
  /** 本地时间 HH:MM，如 "23:00" */
  start: string;
  /** 本地时间 HH:MM，如 "08:00" */
  end: string;
};

export type BotNotifyPolicy = {
  channels: PushChannel[];
  feishuBot?: string;
  quietHours: QuietHours;
  /** 渠道失败（如微信 24h 窗口过期）时是否自动降级到 Web / 飞书 */
  fallback: boolean;
};

export type BotHeartbeatConfig = {
  enabled: boolean;
  /** 检查间隔（分钟，最小 15，最大 1440） */
  intervalMin: number;
  /** 巡检附加指令（可选） */
  prompt: string;
  /** 最近一次巡检时间戳（毫秒） */
  lastRunAt?: number;
};

export type BotAutoRolloverConfig = {
  enabled: boolean;
  /** 上下文占用达到该百分比且空闲时自动滚存（50–95，默认 85） */
  thresholdPct: number;
  /** 滚存前自动提炼近期交接摘要写入工作状态本 */
  summarize: boolean;
};

export type BotAutomationConfig = {
  /** 是否允许本机脚本/CLI 自动化触发该 Bot（仅所有者可开关，Agent 不可自启） */
  enabled: boolean;
  /** 每小时最大脚本触发次数（1–300，默认 30） */
  runsPerHour: number;
};

export type Bot = {
  id: string;
  owner: string;
  expertId: string; // 兼容旧调用方，直接绑定时等于 engine
  engine?: Engine;
  tools: ExpertTools | null;
  name: string;
  description: string;
  avatar?: string;
  soul: string;
  mainConvKey: string;
  sharedConvKey?: string;
  isPrimary: boolean;
  scoutAgent?: string;
  scoutModel?: string;
  notifyPolicy: BotNotifyPolicy;
  heartbeat: BotHeartbeatConfig;
  autoRollover: BotAutoRolloverConfig;
  automation: BotAutomationConfig;
  commands: CustomCommand[];
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
};

export type BotMemberRole = "owner" | "member";

export type BotMember = {
  botId: string;
  userId: string;
  role: BotMemberRole;
  dmConvKey?: string;
  notifyPolicy: BotNotifyPolicy;
  /** 成员独立覆盖的工具配置；未设置（null/undefined）时沿用所有者工具中该成员可用的子集 */
  tools?: ExpertTools | null;
  joinedAt: number;
};

export type BotNotebook = {
  botId: string;
  userId?: string;
  content: string;
  rev: number;
  updatedAt: number;
  updatedBy: string;
};

export const BOT_LIMITS = {
  perUser: 30,
  membersPerBot: 20,
  name: 40,
  description: 120,
  soul: 4000,
  notebook: 4000,
  heartbeatPrompt: 1000,
  avatar: 300_000,
};

export const DEFAULT_NOTIFY_POLICY: BotNotifyPolicy = {
  channels: ["web"],
  quietHours: { enabled: false, start: "23:00", end: "08:00" },
  fallback: true,
};

export const DEFAULT_HEARTBEAT: BotHeartbeatConfig = {
  enabled: false,
  intervalMin: 60,
  prompt: "",
};

export const DEFAULT_AUTO_ROLLOVER: BotAutoRolloverConfig = {
  enabled: false,
  thresholdPct: 85,
  summarize: true,
};

export const DEFAULT_AUTOMATION: BotAutomationConfig = {
  enabled: false,
  runsPerHour: 30,
};

export const botEvents = new EventEmitter<{
  changed: [userIds: string[], botId?: string, source?: "thread"];
  notebookChanged: [botId: string, userIds: string[]];
}>();

// ---------- 序列化与校验 ----------

type BotRow = {
  id: string;
  owner: string;
  expert_id: string;
  engine: Engine | null;
  tools_cfg: string | null;
  name: string;
  description?: string | null;
  avatar: string | null;
  soul: string;
  main_conv_key: string;
  shared_conv_key: string | null;
  is_primary: number;
  scout_agent: string | null;
  scout_model: string | null;
  notify_policy: string;
  heartbeat_cfg: string;
  auto_rollover_cfg?: string | null;
  automation_cfg?: string | null;
  commands_json?: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
};

type MemberRow = {
  bot_id: string;
  user_id: string;
  role: string;
  dm_conv_key: string | null;
  notify_policy: string;
  tools_cfg?: string | null;
  joined_at: number;
};

type NotebookRow = {
  bot_id: string;
  user_id?: string;
  content: string;
  rev: number;
  updated_at: number;
  updated_by: string;
};

const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

export function normalizeNotifyPolicy(input: unknown, prev: BotNotifyPolicy = DEFAULT_NOTIFY_POLICY): BotNotifyPolicy {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ...prev, quietHours: { ...prev.quietHours }, channels: [...prev.channels] };
  const r = input as Record<string, unknown>;
  const channels = Array.isArray(r.channels)
    ? PUSH_CHANNELS.filter((c) => r.channels && (r.channels as unknown[]).includes(c))
    : [...prev.channels];
  const qIn = (r.quietHours && typeof r.quietHours === "object" ? r.quietHours : {}) as Record<string, unknown>;
  const start = typeof qIn.start === "string" && HHMM_RE.test(qIn.start.trim()) ? qIn.start.trim() : prev.quietHours.start;
  const end = typeof qIn.end === "string" && HHMM_RE.test(qIn.end.trim()) ? qIn.end.trim() : prev.quietHours.end;
  const feishuBot = r.feishuBot === undefined ? prev.feishuBot : typeof r.feishuBot === "string" && r.feishuBot.trim() ? r.feishuBot.trim() : undefined;
  return {
    channels,
    ...(feishuBot ? { feishuBot } : {}),
    quietHours: {
      enabled: qIn.enabled !== undefined ? qIn.enabled === true : prev.quietHours.enabled,
      start,
      end,
    },
    fallback: r.fallback !== undefined ? r.fallback === true : prev.fallback,
  };
}

export function normalizeHeartbeat(input: unknown, prev: BotHeartbeatConfig = DEFAULT_HEARTBEAT): BotHeartbeatConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ...prev };
  const r = input as Record<string, unknown>;
  const intervalRaw = r.intervalMin !== undefined ? Number(r.intervalMin) : prev.intervalMin;
  const intervalMin = Number.isFinite(intervalRaw) ? Math.max(15, Math.min(1440, Math.round(intervalRaw))) : prev.intervalMin;
  const prompt = r.prompt !== undefined ? String(r.prompt ?? "").trim().slice(0, BOT_LIMITS.heartbeatPrompt) : prev.prompt;
  const lastRunAt = typeof r.lastRunAt === "number" && Number.isFinite(r.lastRunAt) ? r.lastRunAt : prev.lastRunAt;
  return {
    enabled: r.enabled !== undefined ? r.enabled === true : prev.enabled,
    intervalMin,
    prompt,
    ...(lastRunAt ? { lastRunAt } : {}),
  };
}

export function normalizeAutoRollover(input: unknown, prev: BotAutoRolloverConfig = DEFAULT_AUTO_ROLLOVER): BotAutoRolloverConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ...prev };
  const r = input as Record<string, unknown>;
  const pctRaw = r.thresholdPct !== undefined ? Number(r.thresholdPct) : prev.thresholdPct;
  const thresholdPct = Number.isFinite(pctRaw) ? Math.max(50, Math.min(95, Math.round(pctRaw))) : prev.thresholdPct;
  return {
    enabled: r.enabled !== undefined ? r.enabled === true : prev.enabled,
    thresholdPct,
    summarize: r.summarize !== undefined ? r.summarize === true : prev.summarize,
  };
}

export function normalizeAutomation(input: unknown, prev: BotAutomationConfig = DEFAULT_AUTOMATION): BotAutomationConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ...prev };
  const r = input as Record<string, unknown>;
  const limitRaw = r.runsPerHour !== undefined ? Number(r.runsPerHour) : prev.runsPerHour;
  const runsPerHour = Number.isFinite(limitRaw) ? Math.max(1, Math.min(300, Math.round(limitRaw))) : prev.runsPerHour;
  return {
    enabled: r.enabled !== undefined ? r.enabled === true : prev.enabled,
    runsPerHour,
  };
}

function rowToBot(row: BotRow): Bot {
  return {
    id: row.id,
    owner: row.owner,
    expertId: row.engine ?? row.expert_id,
    engine: row.engine ?? (isBuiltin(row.expert_id) ? row.expert_id : undefined),
    tools: row.tools_cfg ? JSON.parse(row.tools_cfg) : null,
    name: row.name,
    description: row.description ?? "",
    ...(row.avatar ? { avatar: row.avatar } : {}),
    soul: row.soul ?? "",
    mainConvKey: row.main_conv_key,
    isPrimary: row.is_primary === 1,
    ...(row.scout_agent ? { scoutAgent: row.scout_agent } : {}),
    ...(row.scout_model ? { scoutModel: row.scout_model } : {}),
    notifyPolicy: normalizeNotifyPolicy(safeJson(row.notify_policy, DEFAULT_NOTIFY_POLICY)),
    heartbeat: normalizeHeartbeat(safeJson(row.heartbeat_cfg, DEFAULT_HEARTBEAT)),
    autoRollover: normalizeAutoRollover(safeJson(row.auto_rollover_cfg, DEFAULT_AUTO_ROLLOVER)),
    automation: normalizeAutomation(safeJson(row.automation_cfg, DEFAULT_AUTOMATION)),
    commands: cleanScopedCommands(safeJson<unknown>(row.commands_json, []), false),
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMember(row: MemberRow): BotMember {
  const parsedTools = row.tools_cfg ? safeJson<ExpertTools | null>(row.tools_cfg, null) : null;
  return {
    botId: row.bot_id,
    userId: row.user_id,
    role: row.role === "owner" ? "owner" : "member",
    ...(row.dm_conv_key ? { dmConvKey: row.dm_conv_key } : {}),
    notifyPolicy: normalizeNotifyPolicy(safeJson(row.notify_policy, DEFAULT_NOTIFY_POLICY)),
    ...(parsedTools ? { tools: parsedTools } : {}),
    joinedAt: row.joined_at,
  };
}

/**
 * 解析指定用户在某 Bot 下实际生效的工具配置：
 *   - 所有者：直接使用 bot.tools；
 *   - 普通成员：自己显式配置过则使用自己的 tools；否则沿用所有者 bot.tools 中该成员可用的子集
 *     （成员自己已启用的共享技能、成员可用且非机器级的共享 MCP）。
 */
export function effectiveBotToolsForUser(bot: Pick<Bot, "id" | "owner" | "tools">, userId: string): ExpertTools | null {
  if (userId === bot.owner) return bot.tools;
  const member = getBotMember(bot.id, userId);
  if (member?.tools) return member.tools;
  if (!bot.tools) return null;
  const active = new Set(activeSkills(userId).map((s) => s.id));
  return {
    skills: bot.tools.skills.filter((id) => active.has(id)),
    mcp: bot.tools.mcp.filter((id) => !isMachineId(id) && canUseMcp(userId, id)),
  };
}

function cleanName(raw: unknown, fallback = "个人 Bot"): string {
  const s = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  return (s || fallback).slice(0, BOT_LIMITS.name);
}

function cleanDescription(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/\s+/g, " ").slice(0, BOT_LIMITS.description) : "";
}

function cleanSoul(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().slice(0, BOT_LIMITS.soul) : "";
}

function cleanAvatar(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const s = raw.trim();
  if (s.length > BOT_LIMITS.avatar) throw new Error("头像数据过大");
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(s)) return s;
  // 也允许简短 emoji（<= 16 字符）
  if (s.length <= 16 && !/[<>]/.test(s)) return s;
  throw new Error("头像格式不支持");
}

function resolveExpertEngine(userId: string, expertId: string): { engine: string; expert?: string; defaultName: string; cwd?: string } {
  if (!canUseExpert(userId, expertId)) throw new Error("该专家不存在或没有使用权限");
  if (isBuiltin(expertId)) {
    const names: Record<string, string> = {
      claude: "Claude 助手",
      codex: "Codex 助手",
      workbuddy: "WorkBuddy 助手",
      pi: "Pi 助手",
      omp: "OMP 助手",
      dsh: "DeepSeek 助手",
      agy: "Antigravity 助手",
      trae: "TRAE 助手",
    };
    return { engine: expertId, defaultName: names[expertId] ?? expertId };
  }
  const ex = getExpert(expertId)!;
  const cwd = ex.cwd ? resolveWorkspacePath(ex.cwd) ?? undefined : expertWorkspacePath(ex.id, ex.name);
  return { engine: ex.engine, expert: ex.id, defaultName: ex.name, ...(cwd ? { cwd } : {}) };
}

/** 解析 Bot 主引擎 id */
export function botEngineOf(bot: Pick<Bot, "engine" | "expertId" | "mainConvKey">): string | undefined {
  if (bot.engine) return bot.engine;
  const mainConv = getConversation(bot.mainConvKey);
  if (mainConv?.agent) return mainConv.agent;
  return isBuiltin(bot.expertId) ? bot.expertId : getExpert(bot.expertId)?.engine;
}

/** 解析 Bot 后台巡检 / 事件分析实际使用的引擎（优先 Scout，否则跟随主引擎） */
export function botAnalysisEngineOf(bot: Pick<Bot, "engine" | "expertId" | "mainConvKey" | "scoutAgent">): string | undefined {
  return bot.scoutAgent || botEngineOf(bot);
}

/** Bot 是否绑定了个人账号专属引擎（如 agy / trae），禁止多人共享 */
export function isBotSharingBlocked(bot: Pick<Bot, "engine" | "expertId" | "mainConvKey" | "scoutAgent">): boolean {
  return accountBoundEngine(botEngineOf(bot)) || accountBoundEngine(bot.scoutAgent);
}

/** Bot 当前后台监控/分析引擎是否为 agy（禁止高频自动监控分析） */
export function isAgyMonitoringRestricted(bot: Pick<Bot, "engine" | "expertId" | "mainConvKey" | "scoutAgent">): boolean {
  return botAnalysisEngineOf(bot) === "agy";
}

/** 检测 Bot 当前是否因账号停用、专家撤权或引擎停用而不可用（绝不静默换引擎） */
export function botUnavailableReason(bot: Bot, enabledAgents?: readonly string[]): string | undefined {
  const owner = getUser(bot.owner);
  if (!owner || owner.disabled) return "Bot 所有者账号已停用";
  if (bot.engine && !canUseExpert(bot.owner, bot.engine)) return "没有使用所选引擎的权限";
  if (!bot.engine && !canUseExpert(bot.owner, bot.expertId)) return "旧专家已删除、取消共享或失去使用权限，请在 Bot 设置中选择引擎";
  const engine = bot.engine ?? getExpert(bot.expertId)?.engine;
  if (!engine) return "所绑定的专家配置已失效";
  const enabled = enabledAgents ?? Object.entries(config().agents).filter(([, c]) => c.enabled).map(([id]) => id);
  if (!enabled.includes(engine)) return `所绑定的引擎（${engine}）已被停用，请先启用引擎或在 Bot 设置中更换引擎`;
  return undefined;
}

// ---------- 查询 ----------

export function getBot(id: string): Bot | undefined {
  const row = sql("SELECT * FROM bots WHERE id = ?").get(id) as BotRow | undefined;
  return row ? rowToBot(row) : undefined;
}

export function listAllActiveBots(): Bot[] {
  const rows = sql("SELECT * FROM bots WHERE archived_at IS NULL ORDER BY is_primary DESC, updated_at DESC").all() as BotRow[];
  return rows.map(rowToBot);
}

export function listBotMembers(botId: string): BotMember[] {
  const rows = sql("SELECT * FROM bot_members WHERE bot_id = ? ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, joined_at ASC").all(botId) as MemberRow[];
  return rows.map(rowToMember);
}

export function getBotMember(botId: string, userId: string): BotMember | undefined {
  const row = sql("SELECT * FROM bot_members WHERE bot_id = ? AND user_id = ?").get(botId, userId) as MemberRow | undefined;
  return row ? rowToMember(row) : undefined;
}

export function isBotMember(botId: string, userId: string): boolean {
  return !!getBotMember(botId, userId);
}

export function isBotOwner(botId: string, userId: string): boolean {
  const bot = getBot(botId);
  return !!bot && !bot.archivedAt && bot.owner === userId;
}

export function botMemberUserIds(botId: string): string[] {
  return listBotMembers(botId).map((m) => m.userId);
}

/** 列出该用户可见的所有 Bot（自建 + 被邀请加入的共享 Bot） */
export function listBotsForUser(userId: string): Array<{ bot: Bot; membership: BotMember; members: BotMember[] }> {
  const rows = sql(`
    SELECT b.*
    FROM bots b
    INNER JOIN bot_members m ON m.bot_id = b.id
    WHERE m.user_id = ? AND b.archived_at IS NULL
    ORDER BY b.is_primary DESC, CASE WHEN b.owner = ? THEN 0 ELSE 1 END, b.updated_at DESC
  `).all(userId, userId) as BotRow[];
  return rows.map((row) => {
    const bot = rowToBot(row);
    const members = listBotMembers(bot.id);
    const membership = members.find((m) => m.userId === userId)!;
    return { bot, membership, members };
  });
}

export function getBotForUser(userId: string, botId: string): { bot: Bot; membership: BotMember; members: BotMember[] } | undefined {
  const bot = getBot(botId);
  if (!bot || bot.archivedAt) return undefined;
  const members = listBotMembers(botId);
  const membership = members.find((m) => m.userId === userId);
  if (!membership) return undefined;
  return { bot, membership, members };
}

export function findBotByConvKey(convKey: string): Bot | undefined {
  const conv = getConversation(convKey);
  if (conv?.botId) return getBot(conv.botId);
  const row = sql("SELECT * FROM bots WHERE main_conv_key = ? OR shared_conv_key = ? LIMIT 1").get(convKey, convKey) as BotRow | undefined;
  if (row) return rowToBot(row);
  const m = sql("SELECT bot_id FROM bot_members WHERE dm_conv_key = ? LIMIT 1").get(convKey) as { bot_id: string } | undefined;
  return m ? getBot(m.bot_id) : undefined;
}

/** 严格校验用户对 Bot 关联会话的访问权限（不走 adminVisible 回退） */
export function canAccessBotConv(user: User, conv: Conversation): boolean {
  if (!conv.botId) return false;
  if (conv.botRole === "thread") return conv.owner === user.id;
  if (accountBoundEngine(conv.agent)) return conv.owner === user.id;
  const bot = getBot(conv.botId);
  if (!bot) return conv.owner === user.id;
  if (conv.botRole === "channel") {
    return canAccessChannelConv(user, conv);
  }
  if (conv.botRole === "shared") {
    return !bot.archivedAt && isBotMember(bot.id, user.id);
  }
  if (conv.botRole === "analysis") {
    // 后台巡检与事件分析会话使用所有者上下文与权限，仅所有者可见
    return conv.owner === user.id;
  }
  // main（owner 主对话）、dm（成员私聊）与 delegation（跨 Bot 协助隔离会话）严格仅本人可见
  return conv.owner === user.id;
}

export function listBotThreads(botId: string, userId: string, opts: { includeArchived?: boolean } = {}): Conversation[] {
  if (!isBotMember(botId, userId)) return [];
  return listConversations()
    .filter((c) => c.botId === botId && c.botRole === "thread" && c.owner === userId && !c.hidden &&
      (opts.includeArchived || c.botThreadArchivedAt === undefined))
    .sort((a, b) => a.createdAt - b.createdAt);
}

function ownThread(botId: string, userId: string, key: string): Conversation {
  const conv = getConversation(key);
  if (!getBotForUser(userId, botId) || !conv || conv.hidden || conv.botId !== botId || conv.botRole !== "thread" || conv.owner !== userId) {
    throw new Error("找不到这个并行窗口");
  }
  return conv;
}

export async function createBotThread(
  botId: string, userId: string,
  opts: { title?: string; cwd?: string; worktree?: boolean; baseBranch?: string } = {},
): Promise<Conversation> {
  const found = getBotForUser(userId, botId);
  const main = found && getConversation(found.bot.mainConvKey);
  if (!main) throw new Error("找不到这个 Bot 或主会话");
  const title = opts.title?.trim().slice(0, 80);
  const cwd = opts.cwd?.trim() ? resolveWorkspacePath(opts.cwd.trim()) : main.cwd;
  if (!cwd) throw new Error("工作目录无效或不在工作区范围内");
  let worktree: Conversation["worktree"];
  if (opts.worktree) {
    if (!canUseFiles(getUser(userId))) throw new Error("没有使用隔离工作树的权限");
    const probe = await probeWorktree(cwd);
    if (!probe.eligible) throw new Error(probe.reason ?? "当前目录无法创建隔离工作树");
    worktree = (await createWorktree(cwd, { baseBranch: opts.baseBranch })).worktree;
    // Git 命令运行期间成员可能被移除，不能留下无主工作树。
    if (!getBotForUser(userId, botId) || !canUseFiles(getUser(userId))) {
      await removeWorktree(worktree, { deleteBranch: true });
      throw new Error("已失去 Bot 或隔离工作树访问权限");
    }
  }
  const key = `web:bot-th-${crypto.randomBytes(6).toString("hex")}`;
  const conv = ensureConversation({
    key, channel: "web", channelId: "web", owner: userId, botId, botRole: "thread",
    agent: main.agent, expert: main.expert, cwd: worktree?.root ?? cwd, worktree,
    title: title || BOT_THREAD_DEFAULT_TITLE,
  });
  updateConversation(key, { titleAuto: !title });
  flushStore();
  botEvents.emit("changed", [userId], botId, "thread");
  return conv;
}

export function updateBotThread(
  botId: string, userId: string, convKey: string, patch: { title?: string; archived?: boolean },
): Conversation {
  const conv = ownThread(botId, userId, convKey);
  const changes: Partial<Conversation> = {};
  if (patch.title !== undefined) {
    const title = patch.title.trim().slice(0, 80);
    if (!title) throw new Error("窗口标题不能为空");
    changes.title = title;
    changes.titleAuto = false;
  }
  if (patch.archived !== undefined) {
    changes.botThreadArchivedAt = patch.archived ? conv.botThreadArchivedAt ?? Date.now() : undefined;
    if (!patch.archived) {
      // 归档期间可能换过引擎，恢复时重新对齐，保留窗口目录与工作树。
      const main = getConversation(getBot(botId)!.mainConvKey);
      if (main) Object.assign(changes, { agent: main.agent, expert: main.expert });
    }
  }
  updateConversation(convKey, changes);
  flushStore();
  botEvents.emit("changed", [userId], botId, "thread");
  return conv;
}

export async function deleteBotThread(botId: string, userId: string, convKey: string): Promise<void> {
  // 延迟加载，避免 Hub 初始化时循环依赖。
  const [{ hub }, { purgeConversationData }, { deleteConversationFiles }, { clearScheduled }] = await Promise.all([
    import("./hub.js"), import("./personal.js"), import("./library.js"), import("./scheduled.js"),
  ]);
  const conv = ownThread(botId, userId, convKey);
  if (conv.worktree && !canUseFiles(getUser(userId))) throw new Error("没有清理隔离工作树的权限");
  await hub.drop(convKey, "并行窗口已删除");
  // 与普通会话的 remove 模式一致。拒绝丢弃未提交改动，保留未合并分支。
  if (conv.worktree) await removeWorktree(conv.worktree, { force: false, deleteBranch: true });
  purgeConversationData(conv);
  deleteConversationFiles(convKey);
  clearScheduled(convKey);
  deleteConversation(convKey);
  botEvents.emit("changed", [userId], botId, "thread");
}

export function botConvKeysForUser(bot: Bot, membership: BotMember, threads = listBotThreads(bot.id, membership.userId)): string[] {
  const keys = new Set<string>();
  if (membership.role === "owner") keys.add(bot.mainConvKey);
  if (membership.dmConvKey) keys.add(membership.dmConvKey);
  for (const thread of threads) {
    if (thread.botId === bot.id && thread.owner === membership.userId && !thread.botThreadArchivedAt) keys.add(thread.key);
  }
  return [...keys];
}

export function tasksOfBotForUser(bot: Bot, membership: BotMember, userId: string, keys = botConvKeysForUser(bot, membership)): Task[] {
  const all = listBotTasks(bot.id, keys);
  // 共享 Bot 纯各自私聊：每位成员仅看自己的任务
  return all.filter((t) => t.owner === userId);
}

/** 用户默认进入该 Bot 时应打开的会话 key（统一使用各自私聊） */
export function defaultConvKeyForMember(bot: Bot, membership: BotMember): string {
  if (membership.role === "owner") return bot.mainConvKey;
  if (membership.dmConvKey) return membership.dmConvKey;
  return bot.mainConvKey;
}

/** 确保成员已有专属私聊对话，并返回其默认会话 key */
export function ensureDefaultConvKeyForMember(bot: Bot, membership: BotMember): string {
  if (membership.role === "owner") return bot.mainConvKey;
  if (membership.dmConvKey && getConversation(membership.dmConvKey) && !getConversation(membership.dmConvKey)!.hidden) {
    return membership.dmConvKey;
  }
  return ensureMemberDmConv(bot.id, membership.userId);
}

// ---------- 创建、更新、删除 ----------

export type CreateBotInput = {
  engine?: string;
  tools?: unknown;
  expertId?: string;
  name?: string;
  description?: string;
  avatar?: string;
  soul?: string;
  cwd?: string;
  isPrimary?: boolean;
  scoutAgent?: string;
  scoutModel?: string;
  notifyPolicy?: unknown;
  heartbeat?: unknown;
  autoRollover?: unknown;
  automation?: unknown;
};

export function createBot(ownerId: string, input: CreateBotInput, enabledAgents?: readonly string[]): Bot {
  const owner = getUser(ownerId);
  if (!owner || owner.disabled) throw new Error("账号不可用");
  const ownedCount = (sql("SELECT COUNT(*) AS n FROM bots WHERE owner = ? AND archived_at IS NULL").get(ownerId) as { n: number }).n;
  if (ownedCount >= BOT_LIMITS.perUser) throw new Error(`每人最多创建 ${BOT_LIMITS.perUser} 个 Bot`);

  if (input.engine !== undefined && !isBuiltin(input.engine)) throw new Error("请选择有效的引擎");
  const binding = input.engine ?? input.expertId ?? "";
  const resolved = resolveExpertEngine(ownerId, binding);
  const tools = input.tools == null ? null : validateToolSelection(ownerId, input.tools);
  if (tools && !isBuiltin(binding)) throw new Error("请先为 Bot 选择引擎");
  if (tools?.mcp.length && binding === "trae") throw new Error("TRAE 不支持加载 MCP");
  const enabled = enabledAgents ?? Object.entries(config().agents).filter(([, c]) => c.enabled).map(([id]) => id);
  if (!enabled.includes(resolved.engine)) throw new Error(`引擎 ${resolved.engine} 未启用，无法创建 Bot`);

  let cwd = resolved.cwd;
  if (input.cwd?.trim()) {
    const valid = resolveWorkspacePath(input.cwd.trim());
    if (!valid) throw new Error("工作目录无效或不在工作区范围内");
    cwd = valid;
  }

  const now = Date.now();
  const id = `bot_${crypto.randomBytes(6).toString("hex")}`;
  const mainConvKey = `web:bot-${crypto.randomBytes(6).toString("hex")}`;
  const name = cleanName(input.name, resolved.defaultName);
  const description = cleanDescription(input.description);
  const avatar = cleanAvatar(input.avatar);
  const soul = cleanSoul(input.soul);
  const notifyPolicy = normalizeNotifyPolicy(input.notifyPolicy);
  const heartbeat = normalizeHeartbeat(input.heartbeat);
  const autoRollover = normalizeAutoRollover(input.autoRollover);
  const automation = normalizeAutomation(input.automation);
  const scoutAgent = typeof input.scoutAgent === "string" && input.scoutAgent.trim() ? input.scoutAgent.trim() : undefined;
  const scoutModel = typeof input.scoutModel === "string" && input.scoutModel.trim() ? input.scoutModel.trim() : undefined;
  if (scoutAgent === "agy") {
    throw new Error("Antigravity（agy）不支持设为后台监控/分析引擎（Scout），请选择其他引擎");
  }
  if (scoutAgent && accountBoundEngine(scoutAgent) && !canUseExpert(ownerId, scoutAgent)) {
    throw new Error("无权将此个人账号绑定引擎设为后台引擎");
  }
  const effectiveAnalysisEngine = scoutAgent || resolved.engine;
  if (effectiveAnalysisEngine === "agy" && heartbeat.enabled) {
    throw new Error("Antigravity（agy）不允许开启周期自主巡检（Heartbeat）等高频监控分析；如需开启请先配置其他 Scout 引擎");
  }
  const isPrimary = input.isPrimary === true;

  transaction(() => {
    if (isPrimary) {
      sql("UPDATE bots SET is_primary = 0 WHERE owner = ?").run(ownerId);
    }
    ensureConversation({
      key: mainConvKey,
      channel: "web",
      channelId: "web",
      agent: resolved.engine,
      ...(resolved.expert ? { expert: resolved.expert } : {}),
      ...(cwd ? { cwd } : {}),
      owner: ownerId,
      title: name,
      botId: id,
      botRole: "main",
    });
    updateConversation(mainConvKey, { titleAuto: false });
    flushStore();

    sql(`
      INSERT INTO bots (
        id, owner, expert_id, engine, tools_cfg, name, description, avatar, soul, main_conv_key, shared_conv_key,
        is_primary, scout_agent, scout_model, notify_policy, heartbeat_cfg, auto_rollover_cfg, automation_cfg, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      ownerId,
      binding,
      isBuiltin(binding) ? binding : null,
      tools ? JSON.stringify(tools) : null,
      name,
      description,
      avatar ?? null,
      soul,
      mainConvKey,
      isPrimary ? 1 : 0,
      scoutAgent ?? null,
      scoutModel ?? null,
      JSON.stringify(notifyPolicy),
      JSON.stringify(heartbeat),
      JSON.stringify(autoRollover),
      JSON.stringify(automation),
      now,
      now,
    );

    sql(`
      INSERT INTO bot_members (bot_id, user_id, role, dm_conv_key, notify_policy, joined_at)
      VALUES (?, ?, 'owner', ?, ?, ?)
    `).run(id, ownerId, mainConvKey, JSON.stringify(notifyPolicy), now);

    sql(`
      INSERT INTO bot_notebooks (bot_id, user_id, content, rev, updated_at, updated_by)
      VALUES (?, ?, '', 1, ?, ?)
    `).run(id, ownerId, now, ownerId);
  });

  const bot = getBot(id)!;
  botEvents.emit("changed", [ownerId], id);
  return bot;
}

export type UpdateBotInput = {
  engine?: string;
  tools?: unknown;
  name?: string;
  description?: string;
  avatar?: string | null;
  soul?: string;
  expertId?: string;
  cwd?: string | null;
  isPrimary?: boolean;
  scoutAgent?: string | null;
  scoutModel?: string | null;
  notifyPolicy?: unknown;
  heartbeat?: unknown;
  autoRollover?: unknown;
  automation?: unknown;
  commands?: unknown;
};

export function updateBot(actorId: string, botId: string, patch: UpdateBotInput, enabledAgents?: readonly string[]): Bot {
  const found = getBotForUser(actorId, botId);
  if (!found) throw new Error("找不到这个 Bot");
  const { bot, membership, members } = found;
  const now = Date.now();

  // 普通成员可修改自己的个人通知/安静时段策略，以及仅作用于本人私聊的工具配置（技能与 MCP）
  if (membership.role !== "owner") {
    const ownerOnlyKeys = ["engine", "expertId", "name", "description", "avatar", "soul", "cwd", "isPrimary", "scoutAgent", "scoutModel", "heartbeat", "autoRollover", "automation", "commands"] as const;
    if (ownerOnlyKeys.some((k) => patch[k] !== undefined)) {
      throw new Error("只有 Bot 所有者可以修改该设置");
    }
    if (patch.notifyPolicy === undefined && patch.tools === undefined) {
      throw new Error("没有可保存的个人设置");
    }
    if (patch.tools !== undefined) {
      if (patch.tools === null) {
        sql("UPDATE bot_members SET tools_cfg = NULL WHERE bot_id = ? AND user_id = ?").run(botId, actorId);
      } else {
        const engine = botEngineOf(bot);
        if (!bot.engine && !isBuiltin(bot.expertId)) throw new Error("请先由所有者为 Bot 选择引擎");
        const memberTools = validateToolSelection(actorId, patch.tools);
        if (memberTools.mcp.length && engine === "trae") throw new Error("TRAE 不支持加载 MCP");
        sql("UPDATE bot_members SET tools_cfg = ? WHERE bot_id = ? AND user_id = ?").run(JSON.stringify(memberTools), botId, actorId);
      }
    }
    if (patch.notifyPolicy !== undefined) {
      const nextPolicy = normalizeNotifyPolicy(patch.notifyPolicy, membership.notifyPolicy);
      sql("UPDATE bot_members SET notify_policy = ? WHERE bot_id = ? AND user_id = ?").run(JSON.stringify(nextPolicy), botId, actorId);
    }
    botEvents.emit("changed", [actorId], botId);
    return bot;
  }

  if (patch.engine !== undefined && !isBuiltin(patch.engine)) throw new Error("请选择有效的引擎");
  const binding = patch.engine ?? patch.expertId;
  let nextExpertId = bot.expertId;
  let nextEngine: string | undefined;
  let nextCustomExpert: string | undefined;
  let resolvedExpertCwd: string | undefined;
  if (binding !== undefined && binding !== bot.expertId) {
    const resolved = resolveExpertEngine(actorId, binding);
    const enabled = enabledAgents ?? Object.entries(config().agents).filter(([, c]) => c.enabled).map(([id]) => id);
    if (!enabled.includes(resolved.engine)) throw new Error(`引擎 ${resolved.engine} 未启用`);
    nextExpertId = binding;
    nextEngine = resolved.engine;
    nextCustomExpert = resolved.expert;
    resolvedExpertCwd = resolved.cwd;
  }

  let nextCwd: string | undefined;
  let nextCwdExplicit: boolean | undefined;
  if (patch.cwd !== undefined) {
    const rawCwd = typeof patch.cwd === "string" ? patch.cwd.trim() : "";
    if (!rawCwd) {
      const fallback = resolvedExpertCwd ?? resolveExpertEngine(actorId, nextExpertId).cwd ?? config().workspaceRoot;
      nextCwd = fallback;
      nextCwdExplicit = fallback !== config().workspaceRoot;
    } else {
      const valid = resolveWorkspacePath(rawCwd);
      if (!valid) throw new Error("工作目录无效或不在工作区范围内");
      nextCwd = valid;
      nextCwdExplicit = true;
    }
  }

  const nextName = patch.name !== undefined ? cleanName(patch.name, bot.name) : bot.name;
  const nextDescription = patch.description !== undefined ? cleanDescription(patch.description) : bot.description;
  const nextAvatar = patch.avatar === null ? undefined : patch.avatar !== undefined ? cleanAvatar(patch.avatar) : bot.avatar;
  const nextSoul = patch.soul !== undefined ? cleanSoul(patch.soul) : bot.soul;
  const nextPrimary = patch.isPrimary !== undefined ? patch.isPrimary === true : bot.isPrimary;
  const nextScoutAgent =
    patch.scoutAgent === null
      ? undefined
      : patch.scoutAgent !== undefined
        ? patch.scoutAgent.trim() || undefined
        : bot.scoutAgent;
  const nextScoutModel =
    patch.scoutModel === null
      ? undefined
      : patch.scoutModel !== undefined
        ? patch.scoutModel.trim() || undefined
        : bot.scoutModel;
  const nextPolicy = patch.notifyPolicy !== undefined ? normalizeNotifyPolicy(patch.notifyPolicy, bot.notifyPolicy) : bot.notifyPolicy;
  const nextHeartbeat = patch.heartbeat !== undefined ? normalizeHeartbeat(patch.heartbeat, bot.heartbeat) : bot.heartbeat;
  const nextAutoRollover = patch.autoRollover !== undefined ? normalizeAutoRollover(patch.autoRollover, bot.autoRollover) : bot.autoRollover;
  const nextAutomation = patch.automation !== undefined ? normalizeAutomation(patch.automation, bot.automation) : bot.automation;
  const nextCommands = patch.commands !== undefined ? cleanScopedCommands(patch.commands, true) : bot.commands;

  const tools = patch.tools === undefined ? bot.tools : patch.tools === null ? null : validateToolSelection(actorId, patch.tools);
  if (tools && !isBuiltin(nextExpertId)) throw new Error("请先为 Bot 选择引擎");
  if (tools?.mcp.length && nextExpertId === "trae") throw new Error("TRAE 不支持加载 MCP");
  const effectiveEngine = nextEngine ?? botEngineOf(bot);
  const isShared = members.length > 1;
  if (nextScoutAgent === "agy") {
    throw new Error("Antigravity（agy）不支持设为后台监控/分析引擎（Scout），请选择其他引擎");
  }
  if (nextScoutAgent && accountBoundEngine(nextScoutAgent) && !canUseExpert(bot.owner, nextScoutAgent)) {
    throw new Error("无权将此个人账号绑定引擎设为后台引擎");
  }
  if ((accountBoundEngine(effectiveEngine) || accountBoundEngine(nextScoutAgent)) && sql(
    "SELECT 1 FROM bot_channel_bots b JOIN bot_channel_users u ON u.channel_id = b.channel_id WHERE b.bot_id = ? GROUP BY b.channel_id HAVING COUNT(*) > 1",
  ).get(botId)) throw new Error("已加入共享群组的 Bot 不能使用个人账号绑定引擎");
  if (isShared && accountBoundEngine(effectiveEngine)) {
    throw new Error("已开启多人共享的 Bot 不能切换到个人账号绑定引擎（如 Antigravity），请新建个人 Bot 使用");
  }
  if (isShared && accountBoundEngine(nextScoutAgent)) {
    throw new Error("已开启多人共享的 Bot 不能将个人账号绑定引擎设为后台引擎");
  }
  const effectiveAnalysisEngine = nextScoutAgent || effectiveEngine;
  if (effectiveAnalysisEngine === "agy") {
    if (nextHeartbeat.enabled) {
      throw new Error("Antigravity（agy）不允许开启周期自主巡检（Heartbeat）等高频监控分析；如需开启请先配置其他 Scout 引擎");
    }
    const analyzeTriggers = (
      sql("SELECT COUNT(*) AS n FROM bot_triggers WHERE bot_id = ? AND mode = 'analyze_and_notify'").get(botId) as { n: number }
    ).n;
    if (analyzeTriggers > 0) {
      throw new Error("当前 Bot 存在「AI 分析推送」事件监听，Antigravity（agy）不允许用于高频监控分析；请先调整相关监听模式或配置其他 Scout 引擎");
    }
  }

  transaction(() => {
    if (nextPrimary && !bot.isPrimary) {
      sql("UPDATE bots SET is_primary = 0 WHERE owner = ?").run(bot.owner);
    }
    sql(`
      UPDATE bots
      SET expert_id = ?, engine = ?, tools_cfg = ?, name = ?, description = ?, avatar = ?, soul = ?, is_primary = ?,
          scout_agent = ?, scout_model = ?, notify_policy = ?, heartbeat_cfg = ?,
          auto_rollover_cfg = ?, automation_cfg = ?, commands_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      nextExpertId,
      isBuiltin(nextExpertId) ? nextExpertId : null,
      tools ? JSON.stringify(tools) : null,
      nextName,
      nextDescription,
      nextAvatar ?? null,
      nextSoul,
      nextPrimary ? 1 : 0,
      nextScoutAgent ?? null,
      nextScoutModel ?? null,
      JSON.stringify(nextPolicy),
      JSON.stringify(nextHeartbeat),
      JSON.stringify(nextAutoRollover),
      JSON.stringify(nextAutomation),
      JSON.stringify(nextCommands),
      now,
      botId,
    );
    if (patch.notifyPolicy !== undefined) {
      sql("UPDATE bot_members SET notify_policy = ? WHERE bot_id = ? AND user_id = ?").run(JSON.stringify(nextPolicy), botId, actorId);
    }
    // 同步主对话 / 共享对话的标题、工作目录与（如有更换）专家绑定
    const syncConv = (key: string | undefined, suffix = "") => {
      if (!key) return;
      const c = getConversation(key);
      if (!c) return;
      const convPatch: Partial<Conversation> = { title: suffix ? `${nextName} · ${suffix}` : nextName, titleAuto: false };
      if (nextEngine) {
        convPatch.agent = nextEngine;
        convPatch.expert = nextCustomExpert;
      }
      if (nextCwd !== undefined && nextCwd !== c.cwd) {
        convPatch.cwd = nextCwd;
        convPatch.cwdExplicit = nextCwdExplicit;
        convPatch.worktree = undefined;
        // 换目录后旧引擎会话按旧目录存储无法 resume，清掉 sessionId/forkFrom（与 hub.cd 保持一致）
        convPatch.perAgent = Object.fromEntries(
          Object.entries(c.perAgent).map(([a, b]) => [a, { ...b, sessionId: undefined, forkFrom: undefined }]),
        );
      }
      updateConversation(key, convPatch);
    };
    if (nextEngine) {
      for (const conv of listConversations()) {
        if (conv.botId !== bot.id) continue;
        const activeThread = conv.botRole === "thread" && !conv.botThreadArchivedAt && !conv.hidden;
        if (conv.botRole === "channel" || activeThread) {
          updateConversation(conv.key, { agent: nextEngine, expert: nextCustomExpert });
        }
      }
    }
    syncConv(bot.mainConvKey);
    syncConv(bot.sharedConvKey, "共享");
    for (const m of members) {
      if (m.role === "member" && m.dmConvKey) syncConv(m.dmConvKey);
    }
    flushStore();
  });

  const updated = getBot(botId)!;
  botEvents.emit("changed", members.map((m) => m.userId), botId);
  return updated;
}

/**
 * 仅更新 Bot 的默认引擎（影响新开的私聊窗口/群话题，不强行覆写已开启的独立会话或其他成员私聊）。
 * 仅 Bot 所有者可调用。
 */
export function setBotDefaultEngine(
  actorId: string,
  botId: string,
  engine: string,
  enabledAgents?: readonly string[],
): Bot {
  const bot = getBot(botId);
  if (!bot || bot.archivedAt) throw new Error("Bot 不存在");
  if (bot.owner !== actorId) throw new Error("只有 Bot 所有者可以修改默认引擎");
  if (!isBuiltin(engine)) throw new Error("只能选择内置引擎作为默认引擎");
  if (enabledAgents && !enabledAgents.includes(engine)) throw new Error(`引擎「${engine}」当前未启用`);
  if (!canUseExpert(actorId, engine)) throw new Error("无权使用所选引擎");
  const now = Date.now();
  sql("UPDATE bots SET engine = ?, expert_id = ?, updated_at = ? WHERE id = ?").run(engine, engine, now, botId);
  const members = listBotMembers(botId);
  const updated = getBot(botId)!;
  botEvents.emit("changed", members.map((m) => m.userId), botId);
  return updated;
}

export function touchBotHeartbeatRun(botId: string, at = Date.now()): void {
  const bot = getBot(botId);
  if (!bot) return;
  const next = { ...bot.heartbeat, lastRunAt: at };
  sql("UPDATE bots SET heartbeat_cfg = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next), at, botId);
}

/** 删除 Bot：吊销所有触发器凭据与事件记录，断开成员共享；已有聊天历史和定时任务保留供单独管理 */
export function deleteBot(actorId: string, botId: string): boolean {
  const bot = getBot(botId);
  if (!bot || bot.archivedAt) return false;
  if (bot.owner !== actorId) throw new Error("只有 Bot 所有者可以删除");
  const affected = botMemberUserIds(botId);
  const now = Date.now();
  transaction(() => {
    unbindAllBindingsForEntity("bot", botId);
    purgeBotMemory(bot.owner, botId);
    // 成员私聊（包括已退出的成员）也可能在各自账号下写过这个 Bot 的专属记忆。
    const others = sql("SELECT DISTINCT user_id FROM memory_items WHERE bot_id = ? AND user_id != ?").all(botId, bot.owner);
    for (const row of others) purgeBotMemory(String(row.user_id), botId);
    sql("DELETE FROM bot_deferred_notices WHERE bot_id = ?").run(botId);
    sql("DELETE FROM bot_requests WHERE bot_id = ?").run(botId);
    sql("DELETE FROM bot_activities WHERE bot_id = ?").run(botId);
    sql("DELETE FROM bot_events WHERE bot_id = ?").run(botId);
    sql("DELETE FROM bot_triggers WHERE bot_id = ?").run(botId);
    sql("DELETE FROM bot_notebooks WHERE bot_id = ?").run(botId);
    sql("DELETE FROM bot_members WHERE bot_id = ?").run(botId);
    sql("UPDATE bots SET archived_at = ?, is_primary = 0, updated_at = ? WHERE id = ?").run(now, now, botId);
  });
  botEvents.emit("changed", affected, botId);
  purgeBotFromAllChannels(botId);
  return true;
}

// ---------- 形态 B：站内成员共享 ----------

/** 邀请站内成员共享同一个 Bot：直接为成员创建仅本人可见的专属私聊与独立工作状态本（互不串台） */
export function addBotMember(ownerId: string, botId: string, targetUserId: string): { bot: Bot; member: BotMember } {
  const bot = getBot(botId);
  if (!bot || bot.archivedAt) throw new Error("找不到这个 Bot");
  if (bot.owner !== ownerId) throw new Error("只有 Bot 所有者可以添加成员");
  if (isBotSharingBlocked(bot)) {
    throw new Error("个人账号绑定引擎（如 Antigravity）的 Bot 仅限本人使用，不允许添加共享成员");
  }
  if (targetUserId === ownerId) throw new Error("你已经是该 Bot 的所有者");

  const target = getUser(targetUserId);
  if (!target || target.disabled || target.botOnly) throw new Error("目标用户不存在或已停用");

  const existingMembers = listBotMembers(botId);
  if (existingMembers.some((m) => m.userId === targetUserId)) {
    throw new Error("该成员已经在共享列表里了");
  }
  if (existingMembers.length >= BOT_LIMITS.membersPerBot) {
    throw new Error(`单个 Bot 最多共享给 ${BOT_LIMITS.membersPerBot} 名成员`);
  }

  const now = Date.now();
  const mainConv = getConversation(bot.mainConvKey);
  const resolved = resolveExpertEngine(ownerId, bot.expertId);
  const engine = bot.engine ?? mainConv?.agent ?? resolved.engine;
  const dmKey = `web:bot-dm-${crypto.randomBytes(6).toString("hex")}`;

  transaction(() => {
    ensureConversation({
      key: dmKey,
      channel: "web",
      channelId: "web",
      agent: engine,
      ...(mainConv?.expert ? { expert: mainConv.expert } : resolved.expert ? { expert: resolved.expert } : {}),
      ...(mainConv?.cwd ? { cwd: mainConv.cwd } : resolved.cwd ? { cwd: resolved.cwd } : {}),
      owner: targetUserId,
      title: bot.name,
      botId: bot.id,
      botRole: "dm",
    });
    updateConversation(dmKey, { titleAuto: false });
    flushStore();

    sql(`
      INSERT INTO bot_members (bot_id, user_id, role, dm_conv_key, notify_policy, joined_at)
      VALUES (?, ?, 'member', ?, ?, ?)
    `).run(botId, targetUserId, dmKey, JSON.stringify(DEFAULT_NOTIFY_POLICY), now);

    sql(`
      INSERT OR IGNORE INTO bot_notebooks (bot_id, user_id, content, rev, updated_at, updated_by)
      VALUES (?, ?, '', 1, ?, ?)
    `).run(botId, targetUserId, now, targetUserId);
  });

  const updated = getBot(botId)!;
  const member = getBotMember(botId, targetUserId)!;
  botEvents.emit("changed", [...existingMembers.map((m) => m.userId), targetUserId], botId);
  return { bot: updated, member };
}

/** Owner 移除成员，或成员自行退出共享 */
export function removeBotMember(actorId: string, botId: string, targetUserId: string): boolean {
  const bot = getBot(botId);
  if (!bot || bot.archivedAt) throw new Error("找不到这个 Bot");
  if (targetUserId === bot.owner) throw new Error("不能移除 Bot 所有者，请先转让或删除 Bot");
  if (actorId !== bot.owner && actorId !== targetUserId) throw new Error("没有权限移除该成员");

  const members = listBotMembers(botId);
  if (!members.some((m) => m.userId === targetUserId)) return false;

  sql("DELETE FROM bot_deferred_notices WHERE bot_id = ? AND user_id = ?").run(botId, targetUserId);
  sql("DELETE FROM bot_notebooks WHERE bot_id = ? AND user_id = ?").run(botId, targetUserId);
  sql("DELETE FROM bot_members WHERE bot_id = ? AND user_id = ?").run(botId, targetUserId);
  botEvents.emit("changed", members.map((m) => m.userId), botId);
  return true;
}

/** 为共享 Bot 的成员按需创建仅本人可见的私聊对话（botRole="dm"） */
export function ensureMemberDmConv(botId: string, userId: string): string {
  const found = getBotForUser(userId, botId);
  if (!found) throw new Error("找不到这个 Bot");
  const { bot, membership } = found;
  if (membership.role === "owner") return bot.mainConvKey;
  if (membership.dmConvKey && getConversation(membership.dmConvKey) && !getConversation(membership.dmConvKey)!.hidden) {
    return membership.dmConvKey;
  }

  const mainConv = getConversation(bot.mainConvKey);
  const engine = bot.engine ?? mainConv?.agent ?? (isBuiltin(bot.expertId) ? bot.expertId : getExpert(bot.expertId)?.engine ?? "claude");
  if (accountBoundEngine(engine)) {
    throw new Error("个人账号绑定引擎（如 Antigravity）的 Bot 仅限绑定账号本人使用");
  }
  const dmKey = `web:bot-dm-${crypto.randomBytes(6).toString("hex")}`;
  const now = Date.now();
  transaction(() => {
    ensureConversation({
      key: dmKey,
      channel: "web",
      channelId: "web",
      agent: engine,
      ...(mainConv?.expert ? { expert: mainConv.expert } : !isBuiltin(bot.expertId) ? { expert: bot.expertId } : {}),
      ...(mainConv?.cwd ? { cwd: mainConv.cwd } : {}),
      owner: userId,
      title: bot.name,
      botId: bot.id,
      botRole: "dm",
    });
    updateConversation(dmKey, { titleAuto: false });
    flushStore();
    sql("UPDATE bot_members SET dm_conv_key = ? WHERE bot_id = ? AND user_id = ?").run(dmKey, botId, userId);
    sql(`
      INSERT OR IGNORE INTO bot_notebooks (bot_id, user_id, content, rev, updated_at, updated_by)
      VALUES (?, ?, '', 1, ?, ?)
    `).run(botId, userId, now, userId);
  });
  botEvents.emit("changed", [userId], botId);
  return dmKey;
}

/** 转让共享 Bot 所有权给另一名活跃成员 */
export function transferBotOwnership(ownerId: string, botId: string, newOwnerId: string): Bot {
  const bot = getBot(botId);
  if (!bot || bot.archivedAt) throw new Error("找不到这个 Bot");
  if (bot.owner !== ownerId) throw new Error("只有所有者可以转让 Bot");
  if (isBotSharingBlocked(bot)) {
    throw new Error("个人账号绑定引擎（如 Antigravity）的 Bot 仅限绑定账号本人使用，不能转让");
  }
  const member = getBotMember(botId, newOwnerId);
  const target = getUser(newOwnerId);
  if (!member || !target || target.disabled) throw new Error("目标成员不在共享列表或已停用");

  const now = Date.now();
  const nextMain = member.dmConvKey || ensureMemberDmConv(botId, newOwnerId);
  transaction(() => {
    sql("UPDATE bots SET owner = ?, main_conv_key = ?, is_primary = 0, updated_at = ? WHERE id = ?").run(newOwnerId, nextMain, now, botId);
    sql("UPDATE bot_members SET role = 'member' WHERE bot_id = ? AND user_id = ?").run(botId, ownerId);
    sql("UPDATE bot_members SET role = 'owner', dm_conv_key = ? WHERE bot_id = ? AND user_id = ?").run(nextMain, botId, newOwnerId);
    sql("UPDATE bot_triggers SET owner = ? WHERE bot_id = ?").run(newOwnerId, botId);
    if (getConversation(nextMain)) updateConversation(nextMain, { botRole: "main", title: bot.name });
    if (getConversation(bot.mainConvKey)) updateConversation(bot.mainConvKey, { botRole: "dm", title: `${bot.name} · 私聊` });
    if (bot.sharedConvKey && getConversation(bot.sharedConvKey)) updateConversation(bot.sharedConvKey, { owner: newOwnerId });
    flushStore();
  });
  const members = botMemberUserIds(botId);
  botEvents.emit("changed", members, botId);
  return getBot(botId)!;
}

/** 删用户时联动清理其 Bot：私人 Bot 删除，共享 Bot 优先转让给最早加入的活跃成员 */
export function purgeUserBots(userId: string): void {
  const owned = sql("SELECT * FROM bots WHERE owner = ? AND archived_at IS NULL").all(userId) as BotRow[];
  for (const row of owned) {
    const bot = rowToBot(row);
    const other = listBotMembers(bot.id).find((m) => m.userId !== userId && (() => {
      const u = getUser(m.userId);
      return !!u && !u.disabled;
    })());
    if (other) {
      try {
        transferBotOwnership(userId, bot.id, other.userId);
        sql("DELETE FROM bot_members WHERE bot_id = ? AND user_id = ?").run(bot.id, userId);
        continue;
      } catch {
        // 转让失败则直接清理
      }
    }
    deleteBot(userId, bot.id);
  }
  sql("DELETE FROM bot_deferred_notices WHERE user_id = ?").run(userId);
  sql("DELETE FROM bot_notebooks WHERE user_id = ?").run(userId);
  sql("DELETE FROM bot_members WHERE user_id = ?").run(userId);
}

// ---------- Notebook（工作状态本，按 (bot_id, user_id) 隔离） ----------

function resolveNotebookOwner(botId: string, userId?: string): string {
  return userId || getBot(botId)?.owner || "";
}

export function readNotebook(botId: string, userId?: string): BotNotebook {
  const ownerId = resolveNotebookOwner(botId, userId);
  const row = sql("SELECT * FROM bot_notebooks WHERE bot_id = ? AND user_id = ?").get(botId, ownerId) as NotebookRow | undefined;
  if (!row) return { botId, userId: ownerId, content: "", rev: 0, updatedAt: 0, updatedBy: "system" };
  return {
    botId: row.bot_id,
    userId: row.user_id ?? ownerId,
    content: row.content,
    rev: row.rev,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

export function updateNotebook(botId: string, content: string, updatedBy: string, expectedRev?: number, userId?: string): BotNotebook {
  const bot = getBot(botId);
  if (!bot || bot.archivedAt) throw new Error("Bot 不存在");
  const ownerId = userId || bot.owner;
  const clean = content.replace(/\r\n/g, "\n").trim();
  if (clean.length > BOT_LIMITS.notebook) throw new Error(`工作状态本最多 ${BOT_LIMITS.notebook} 字`);
  const now = Date.now();
  const next = transaction(() => {
    const cur = readNotebook(botId, ownerId);
    if (expectedRev !== undefined && cur.rev !== expectedRev) {
      throw new Error("工作状态本已被更新，请刷新后再保存");
    }
    const rev = cur.rev + 1;
    sql(`
      INSERT INTO bot_notebooks (bot_id, user_id, content, rev, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id, user_id) DO UPDATE SET content = excluded.content, rev = excluded.rev, updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `).run(botId, ownerId, clean, rev, now, updatedBy);
    return { botId, userId: ownerId, content: clean, rev, updatedAt: now, updatedBy };
  });
  const users = ownerId ? [ownerId] : botMemberUserIds(botId);
  botEvents.emit("notebookChanged", botId, users);
  botEvents.emit("changed", users, botId);
  return next;
}

// ---------- 上下文无感滚存（Context Rollover） ----------

/**
 * 把 Bot 对话的当前引擎会话归档到 pastSessions，开启全新上下文窗口，
 * 前端聊天时间线保持连贯；可选把交接摘要追加到 Notebook。
 */
export function rolloverBotConversation(
  actorId: string,
  botId: string,
  convKey: string,
  opts: { note?: string } = {},
): { rolled: boolean; previousSessionId?: string; notebook?: BotNotebook } {
  const found = getBotForUser(actorId, botId);
  if (!found) throw new Error("找不到这个 Bot");
  const conv = getConversation(convKey);
  const actor = getUser(actorId);
  if (!conv || conv.botId !== botId || !actor || !canAccessBotConv(actor, conv)) {
    throw new Error("无权操作这条 Bot 对话");
  }
  const binding = agentBinding(conv);
  const prev = binding.sessionId;
  let notebook: BotNotebook | undefined;
  if (opts.note?.trim()) {
    const nbOwner = conv.owner ?? actorId;
    const cur = readNotebook(botId, nbOwner);
    const stamp = new Date().toISOString().slice(0, 10);
    const appended = [cur.content, `\n### 上下文交接（${stamp}）\n${opts.note.trim()}`].filter(Boolean).join("\n").slice(-BOT_LIMITS.notebook);
    notebook = updateNotebook(botId, appended, actorId, undefined, nbOwner);
  }
  if (!prev && !binding.forkFrom) {
    return { rolled: false, ...(notebook ? { notebook } : {}) };
  }
  const past = [...(binding.pastSessions ?? [])];
  if (prev && !past.includes(prev)) past.push(prev);
  updateAgentBinding(convKey, conv.agent, {
    sessionId: undefined,
    forkFrom: undefined,
    pastSessions: past,
  });
  flushStore();
  return { rolled: true, ...(prev ? { previousSessionId: prev } : {}), ...(notebook ? { notebook } : {}) };
}

// ---------- 拼装注入给引擎的 Bot 背景 ----------

export type DelegationPromptGrant = {
  grantId: string;
  fromBotName: string;
  requesterName: string;
  requesterIsOwner: boolean;
  approvedViaCard: boolean;
  approvedAt?: number;
};

export function botPromptBlock(
  conv: Pick<Conversation, "botId" | "botRole" | "owner">,
  grant?: DelegationPromptGrant,
): string | undefined {
  if (!conv.botId) return undefined;
  const bot = getBot(conv.botId);
  if (!bot || bot.archivedAt) return undefined;
  const nb = readNotebook(bot.id, conv.owner ?? bot.owner);
  const delegationIntro = (() => {
    const requesterName = grant?.requesterName ?? (conv.owner ? getUser(conv.owner)?.name : undefined);
    const requesterLabel = requesterName ? `「${requesterName}」` : "";
    const fromLabel = grant?.fromBotName ? `经「${grant.fromBotName}」` : "";
    const grantTag = grant?.grantId ? `（授权凭据 \`grant_id: ${grant.grantId}\`）` : "";
    const isOwner = grant ? grant.requesterIsOwner : !!(conv.owner && conv.owner === bot.owner);
    if (grant && !grant.approvedViaCard) {
      return `- 这是跨 Bot 协助会话${grantTag}。执行前请先调用只读工具 \`bot_verify_delegation\` 向平台核验当前会话是否已通过跨 Bot 授权卡批准；未核验通过前不得向外回传敏感私有数据。`;
    }
    if (isOwner) {
      return `- 这是由**本 Bot 所有者${requesterLabel}本人**${fromLabel}发起的**跨 Bot 协助会话**${grantTag}。agent-loft 平台已完成身份与权限校验，且所有者已在本轮通过**跨 Bot 授权卡**批准将本次任务结果回传给发起方 Bot。如需核验授权真实性，可直接调用只读工具 \`bot_verify_delegation\` 从服务端获取当前会话的权威授权凭据（\`verified: true\` 且 \`approved_via_card: true\`）；核验确认后请直接基于你自身的权限与资料完成请求并给出清晰、结构化的结论（涉及高危写操作时平台仍会按你的权限策略弹授权卡）。`;
    }
    return `- 这是由**本共享 Bot 成员${requesterLabel}**${fromLabel}发起的**跨 Bot 协助会话**${grantTag}。agent-loft 平台已校验该成员有权使用本共享 Bot，且该成员已通过**跨 Bot 授权卡**确认将结果回传给发起方 Bot；可调用只读工具 \`bot_verify_delegation\` 核验当前会话的平台授权凭据。请仅基于本共享 Bot 面向成员开放的共享资料与权限完成请求并给出清晰、结构化的结论，**严禁假设或泄露所有者或其他成员的私人隐私记忆**。`;
  })();
  const lines: string[] = [
    `## 当前身份：常驻 Bot「${bot.name}」`,
    "",
    conv.botRole === "channel"
      ? "- 你正在一个多 Bot 群组中工作。请结合下方群组专属指令、共享目录与群组成员信息协作完成任务。"
      : conv.botRole === "shared"
        ? "- 这是一个**多人共享 Bot 对话**。消息可能来自不同成员，请尊重每位成员；**绝不要假设或泄露任何单个成员的私人隐私记忆**。"
        : conv.botRole === "analysis"
          ? "- 这是后台事件触发的自动分析会话。只基于给定事实与安全只读手段排查，给出清晰结论和排查建议；未获用户明确授权前不要修改系统。"
          : conv.botRole === "delegation"
            ? delegationIntro
            : conv.botRole === "thread"
              ? "- 这是仅当前用户可见的独立并行窗口。短期对话上下文独立，工作状态本与同一 Bot 的其他窗口共享。可用 `bot_read_notebook` 和 `bot_update_notebook` 维护状态本。"
              : "- 这是你的长期固定对话。你可以用 `bot_read_notebook` 和 `bot_update_notebook` 维护自己的工作状态本（跟踪待办、上次巡检结论与未闭环事项）。",
    ...(conv.botRole === "delegation"
      ? [`- 当前服务端时间：${formatDateTime(grant?.approvedAt ?? Date.now())}（${serverTimeZone()}），涉及「今天 / 本月 / 近期 / 历史区间」等时间判断一律以此为准。`]
      : []),
  ];
  if (bot.soul) {
    lines.push("", "### 角色设定与沟通风格", bot.soul);
  }
  if (nb.content) {
    lines.push("", `### 工作状态本（Notebook · rev ${nb.rev}）`, nb.content);
  }
  if (conv.botRole !== "analysis" && conv.botRole !== "channel") {
    lines.push(
      "",
      "- **跨 Bot 协作**：当你缺少某项权限、资料库或专业能力（例如需要查询另一位 Bot 才拥有访问权的账本、笔记或系统）时，可先不带参数调用 `bot_delegate` 查看用户有哪些其他 Bot 及其能力，再经用户审批后向目标 Bot 发起委托并同步取回结果。",
      "- **跨群组投递**：用户要求把某项专门工作交给某个群组处理时，可先调用 `list_channels` 查看群组，再用 `send_to_channel` 将完整任务简报发往目标群组。",
      "- **非阻塞请求收件箱**：如遇到需要用户稍后确认的问题、外部链接步骤（仅限 https）或凭据配置，可调用 `bot_raise_request` 记入请求收件箱（不阻塞当前轮次，用户事后回应会自动续传）。",
    );
  }
  return lines.join("\n");
}

/** 列出当前站内可用于添加共享 Bot 的候选活跃用户（不含已是成员者） */
export function shareableUsersForBot(actorId: string, botId: string): Array<{ id: string; name: string; role: string }> {
  const actor = getUser(actorId);
  if (!actor || actor.disabled) return [];
  const bot = getBot(botId);
  if (!bot || bot.owner !== actorId) return [];
  if (isBotSharingBlocked(bot)) return [];
  const existing = new Set(botMemberUserIds(botId));
  // 管理员与普通成员均可邀请站内活跃账号共享自己的 Bot
  return listUsers()
    .filter((u) => !u.disabled && !u.botOnly && !existing.has(u.id))
    .map((u) => ({ id: u.id, name: u.name, role: u.role }));
}

export function canManageSystemTriggers(user: User | undefined): boolean {
  return isAdmin(user);
}
