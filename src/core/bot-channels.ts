// Bot 群组（Bot Channels）领域核心与持久化：
//   - 群组是一等实体，围绕一项专门事务/项目组织 1~N 个 Bot、专属指令、工作/共享目录、独立记忆、共享工作状态本、定时任务与多人成员；
//   - 每个 (channelId, botId) 绑定一条隐藏的底层 Conversation（botRole="channel", botChannelId=channelId），
//     天然复用全部 Hub 引擎（Claude/Codex/Pi/WorkBuddy/AGY）、审批卡、提问卡与权限体系；
//   - 多人共享群组与开启记忆隔离的群组严格隔离私人隐私记忆，绝不注入任何人的个人记忆。
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { clearConversationToolAllows } from "./approval-policy.js";
import { config, resolveWorkspacePath } from "./config.js";
import { cleanScopedCommands, type CustomCommand } from "./command-catalog.js";
import { sql, transaction } from "./db.js";
import {
  addScopedMemoryEntry,
  channelScope,
  clearScopedMemory,
  countScopedMemoryItems,
  getScopedMemoryItem,
  listScopedMemoryItems,
  localDate,
  looksSecret,
  readScopedMemoryLog,
  removeScopedMemoryItem,
  restoreScopedMemoryItem,
  searchScopedMemory,
  setScopedMemoryTier,
  undoScopedMemoryChange,
  updateScopedMemoryItem,
  type MemoryActor,
  type MemoryEvidence,
  type MemoryItem,
  type MemoryKind,
  type MemoryLogEntry,
  type MemoryScope,
  type MemorySearchHit,
  type MemoryTier,
} from "./memory.js";
import { ACCESS_LABEL, expertWorkspacePath, getExpert, isBuiltin } from "./experts.js";
import {
  botEngineOf,
  botUnavailableReason,
  getBot,
  getBotForUser,
  isBotSharingBlocked,
  type Bot,
} from "./bots.js";
import { unbindAllBindingsForEntity } from "./memory-sync-scopes.js";
import {
  agentBinding,
  deleteConversation,
  ensureConversation,
  flushStore,
  getConversation,
  listConversations,
  updateAgentBinding,
  updateConversation,
  type Conversation,
} from "./store.js";
import type { AttachmentInfo, TurnChanges } from "./types.js";
import { getUser, isAdmin, listUsers, type User } from "./users.js";

// ---------- 类型定义 ----------

export type BotChannel = {
  id: string;
  owner: string;
  name: string;
  title: string;
  instructions: string;
  icon: string;
  color: string;
  avatar?: string;
  cwd?: string;
  folders: string[];
  leadBotId?: string;
  isolated: boolean;
  autoRoute: boolean;
  feishuChatId?: string;
  feishuBotId?: string;
  commands: CustomCommand[];
  archivedAt?: number;
  resetSeq: number;
  summaryText: string;
  summaryThroughSeq: number;
  summaryVersion: number;
  createdAt: number;
  updatedAt: number;
};

export type BotChannelBot = {
  channelId: string;
  botId: string;
  convKey: string;
  throughSeq: number;
  summaryVersion: number;
  roleNote: string;
  addedAt: number;
};

export type BotChannelUserRole = "owner" | "member";

export type BotChannelUser = {
  channelId: string;
  userId: string;
  role: BotChannelUserRole;
  readSeq: number;
  joinedAt: number;
};

export type BotChannelMessageKind = "user" | "bot" | "system" | "task";
export type BotChannelMessageStatus = "queued" | "streaming" | "waiting" | "completed" | "error" | "cancelled" | "divider";

export type BotChannelStep = {
  kind: string;
  text: string;
};

/** 由编排器写在协作通知上。成员回复通过 replyToId 指向通知，互问可另行引用消息。 */
export type ChannelCollaboration = {
  kind: "assign" | "transfer" | "reply";
  parentMessageId?: string;
  targetName: string;
  subject: string;
  dependsOn?: string[];
  wait: boolean;
};

export type BotChannelMessage = {
  seq: number;
  id: string;
  channelId: string;
  authorKind: BotChannelMessageKind;
  authorId: string;
  authorName: string;
  text: string;
  attachments: AttachmentInfo[];
  topicId?: string;
  replyToId?: string;
  quoteText?: string;
  collaboration?: ChannelCollaboration;
  introLength?: number;
  targetBotIds: string[];
  taskId?: string;
  convKey?: string;
  status: BotChannelMessageStatus;
  steps: BotChannelStep[];
  footer?: string;
  changes?: TurnChanges;
  engine?: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
};

export type BotChannelTaskState = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";

/** 当前派单轮次的恢复点。仅留在数据库，不向客户端暴露发起者的授权上下文。 */
export type ChannelContinuation = {
  actorId: string;
  messageId: string;
  userMessageId?: string;
  chain: string[];
  childIds: string[];
  cancelling?: boolean;
  delegated?: boolean;
  approvalOrigin?: { feishu?: { botId: string; chatId: string; openId: string } };
};

export type BotChannelTask = {
  id: string;
  channelId: string;
  parentTaskId?: string;
  rootTaskId: string;
  ownerBotId?: string;
  requestMsgId?: string;
  instruction: string;
  expectedResult: string;
  resources: string[];
  state: BotChannelTaskState;
  resultText?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
};

export type BotChannelMemory = {
  id: string;
  channelId: string;
  text: string;
  origin: "manual" | "agent";
  authorId: string;
  tier?: MemoryTier;
  kind?: MemoryKind;
  locked?: boolean;
  observedAt?: number;
  validUntil?: number;
  evidence?: MemoryEvidence[];
  deletedAt?: number;
  createdAt: number;
  updatedAt: number;
};

export type BotChannelNotebook = {
  channelId: string;
  content: string;
  rev: number;
  updatedAt: number;
  updatedBy: string;
};

export const BOT_CHANNEL_LIMITS = {
  perUser: 50,
  botsPerChannel: 12,
  usersPerChannel: 30,
  foldersPerChannel: 8,
  name: 60,
  title: 160,
  instructions: 8000,
  roleNote: 400,
  notebook: 8000,
  memoriesPerChannel: 100,
  memoryText: 500,
  memoryPrompt: 4000,
  avatar: 300_000,
  messageText: 100_000,
} as const;

export const CHANNEL_COLORS = [
  "#5b7cfa",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#f97316",
] as const;

export const botChannelEvents = new EventEmitter<{
  changed: [userIds: string[], channelId?: string];
  contextChanged: [channelId: string];
  /** 仅动态上下文（工作状态本、群记忆、综合文档）变化：前端刷新，但不强杀群内活进程、不破坏前缀缓存 */
  dynamicContextChanged: [channelId: string];
  message: [channelId: string, message: BotChannelMessage];
  delta: [channelId: string, messageId: string, botId: string, delta: string, topicId?: string];
  step: [channelId: string, messageId: string, botId: string, kind: string, text: string, topicId?: string];
  schedule: [channelId: string];
  alert: [channelId: string, payload: { title: string; body: string; tag: string; convKey: string }];
  retireTopic: [channelId: string, topicId: string];
  retire: [key: string, remove: () => void];
  task: [channelId: string, task: BotChannelTask];
  interaction: [channelId: string, interaction: unknown];
  messageDeleted: [channelId: string, messageId: string];
}>();

/** 仅静态群配置（指令/成员/目录/隔离模式）变化才触发底层会话刷新，避免破坏模型前缀缓存。 */
function channelContextChanged(channelId: string): void {
  botChannelEvents.emit("contextChanged", channelId);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
}

/** 群工作状态本或群记忆更新：不强杀活进程，下一轮通过增量尾注同步最新内容，保住各 Bot 的 Prompt Cache。 */
export function notifyChannelDynamicContextChanged(channelId: string): void {
  botChannelEvents.emit("dynamicContextChanged", channelId);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
}

// ---------- SQLite 行映射 ----------

type ChannelRow = {
  id: string;
  owner: string;
  name: string;
  title: string;
  instructions: string;
  icon: string;
  color: string;
  avatar: string | null;
  cwd: string | null;
  folders_json: string;
  lead_bot_id: string | null;
  isolated: number;
  auto_route: number;
  feishu_chat_id: string | null;
  feishu_bot_id: string | null;
  commands_json?: string | null;
  archived_at: number | null;
  reset_seq: number;
  summary_text: string;
  summary_through_seq: number;
  summary_version: number;
  created_at: number;
  updated_at: number;
};

type ChannelBotRow = {
  channel_id: string;
  bot_id: string;
  conv_key: string;
  through_seq: number;
  summary_version: number;
  role_note: string;
  added_at: number;
};

type ChannelUserRow = {
  channel_id: string;
  user_id: string;
  role: string;
  read_seq: number;
  joined_at: number;
};

type ChannelMessageRow = {
  seq: number;
  id: string;
  channel_id: string;
  author_kind: string;
  author_id: string;
  author_name: string;
  text: string;
  attachments_json: string;
  topic_id: string | null;
  reply_to_id: string | null;
  quote_text: string | null;
  collaboration_json: string | null;
  intro_length: number | null;
  target_bot_ids_json: string;
  task_id: string | null;
  conv_key: string | null;
  status: string;
  steps_json: string;
  footer: string | null;
  changes_json: string | null;
  engine?: string | null;
  model?: string | null;
  created_at: number;
  updated_at: number;
};

type ChannelTaskRow = {
  id: string;
  channel_id: string;
  parent_task_id: string | null;
  root_task_id: string;
  owner_bot_id: string | null;
  request_msg_id: string | null;
  instruction: string;
  expected_result: string;
  resources_json: string;
  state: string;
  result_text: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
};

type ChannelMemoryRow = {
  id: string;
  channel_id: string;
  text: string;
  normalized_text: string;
  origin: string;
  author_id: string;
  created_at: number;
  updated_at: number;
};

type ChannelNotebookRow = {
  channel_id: string;
  content: string;
  rev: number;
  updated_at: number;
  updated_by: string;
};

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToChannel(r: ChannelRow): BotChannel {
  const folders = parseJson<string[]>(r.folders_json, []).filter((f) => typeof f === "string" && f.trim());
  return {
    id: r.id,
    owner: r.owner,
    name: r.name,
    title: r.title,
    instructions: r.instructions,
    icon: r.icon || "#",
    color: r.color || "#5b7cfa",
    ...(r.avatar ? { avatar: r.avatar } : {}),
    ...(r.cwd ? { cwd: r.cwd } : {}),
    folders,
    ...(r.lead_bot_id ? { leadBotId: r.lead_bot_id } : {}),
    isolated: r.isolated !== 0,
    autoRoute: r.auto_route !== 0,
    ...(r.feishu_chat_id ? { feishuChatId: r.feishu_chat_id } : {}),
    ...(r.feishu_bot_id ? { feishuBotId: r.feishu_bot_id } : {}),
    commands: cleanScopedCommands(parseJson<unknown>(r.commands_json, []), false),
    ...(r.archived_at ? { archivedAt: r.archived_at } : {}),
    resetSeq: r.reset_seq || 0,
    summaryText: r.summary_text || "",
    summaryThroughSeq: r.summary_through_seq || 0,
    summaryVersion: r.summary_version || 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToChannelBot(r: ChannelBotRow): BotChannelBot {
  return {
    channelId: r.channel_id,
    botId: r.bot_id,
    convKey: r.conv_key,
    throughSeq: r.through_seq || 0,
    summaryVersion: r.summary_version || 0,
    roleNote: r.role_note || "",
    addedAt: r.added_at,
  };
}

function rowToChannelUser(r: ChannelUserRow): BotChannelUser {
  return {
    channelId: r.channel_id,
    userId: r.user_id,
    role: r.role === "owner" ? "owner" : "member",
    readSeq: r.read_seq || 0,
    joinedAt: r.joined_at,
  };
}

function rowToMessage(r: ChannelMessageRow): BotChannelMessage {
  return {
    seq: r.seq,
    id: r.id,
    channelId: r.channel_id,
    authorKind: (r.author_kind as BotChannelMessageKind) || "system",
    authorId: r.author_id,
    authorName: r.author_name,
    text: r.text,
    attachments: parseJson<AttachmentInfo[]>(r.attachments_json, []),
    ...(r.collaboration_json ? { collaboration: parseJson<ChannelCollaboration | undefined>(r.collaboration_json, undefined) } : {}),
    ...(r.intro_length ? { introLength: r.intro_length } : {}),
    ...(r.quote_text ? { quoteText: r.quote_text } : {}),
    ...(r.topic_id ? { topicId: r.topic_id } : {}),
    ...(r.reply_to_id ? { replyToId: r.reply_to_id } : {}),
    targetBotIds: parseJson<string[]>(r.target_bot_ids_json, []),
    ...(r.task_id ? { taskId: r.task_id } : {}),
    ...(r.conv_key ? { convKey: r.conv_key } : {}),
    status: (r.status as BotChannelMessageStatus) || "completed",
    steps: parseJson<BotChannelStep[]>(r.steps_json, []),
    ...(r.footer ? { footer: r.footer } : {}),
    ...(r.changes_json ? { changes: parseJson<TurnChanges | undefined>(r.changes_json, undefined) } : {}),
    ...(r.engine ? { engine: r.engine } : {}),
    ...(r.model ? { model: r.model } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToTask(r: ChannelTaskRow): BotChannelTask {
  return {
    id: r.id,
    channelId: r.channel_id,
    ...(r.parent_task_id ? { parentTaskId: r.parent_task_id } : {}),
    rootTaskId: r.root_task_id,
    ...(r.owner_bot_id ? { ownerBotId: r.owner_bot_id } : {}),
    ...(r.request_msg_id ? { requestMsgId: r.request_msg_id } : {}),
    instruction: r.instruction,
    expectedResult: r.expected_result || "",
    resources: parseJson<string[]>(r.resources_json, []),
    state: (r.state as BotChannelTaskState) || "queued",
    ...(r.result_text !== null ? { resultText: r.result_text } : {}),
    ...(r.error !== null ? { error: r.error } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToMemory(r: ChannelMemoryRow): BotChannelMemory {
  return {
    id: r.id,
    channelId: r.channel_id,
    text: r.text,
    origin: r.origin === "agent" ? "agent" : "manual",
    authorId: r.author_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function sanitizeAvatar(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  if (s.length > BOT_CHANNEL_LIMITS.avatar) throw new Error("头像文件过大，请换小一点的图片");
  if (!/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(s)) {
    throw new Error("头像格式不支持，仅支持 PNG / JPEG / WebP / GIF");
  }
  return s;
}

function normalizeColor(raw: unknown, fallback = "#5b7cfa"): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s : fallback;
}

function normalizeIcon(raw: unknown, fallback = "#"): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return s ? [...s].slice(0, 4).join("") : fallback;
}

function validateFolderPath(rawPath: string): string {
  const resolved = resolveWorkspacePath(rawPath);
  if (!resolved) throw new Error(`目录不存在或不在允许的工作区范围内：${rawPath}`);
  return resolved;
}

function normalizeFolders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) continue;
    const resolved = validateFolderPath(item.trim());
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
    if (out.length >= BOT_CHANNEL_LIMITS.foldersPerChannel) break;
  }
  return out;
}

function normalizeMemoryText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function channelConvKey(channelId: string, botId: string): string {
  return `ch:${channelId}:${botId}`;
}

function resolveChannelBotCwd(channel: Pick<BotChannel, "cwd" | "folders">, bot: Bot): string {
  if (channel.cwd) {
    const resolved = resolveWorkspacePath(channel.cwd);
    if (resolved) return resolved;
  }
  if (channel.folders.length > 0) {
    const resolved = resolveWorkspacePath(channel.folders[0]!);
    if (resolved) return resolved;
  }
  const mainConv = getConversation(bot.mainConvKey);
  if (mainConv?.cwd) return mainConv.cwd;
  const ex = isBuiltin(bot.expertId) ? undefined : getExpert(bot.expertId);
  if (ex?.cwd) {
    const resolved = resolveWorkspacePath(ex.cwd);
    if (resolved) return resolved;
  }
  return ex ? expertWorkspacePath(ex.id, ex.name) : config().workspaceRoot;
}

export function topicConvKey(base: string, topicId?: string): string {
  return topicId ? `${base}:topic:${topicId}` : base;
}

export function questionTopic(key: string): boolean {
  return key.startsWith("ch:") && key.includes(":topic:ask_");
}

export function readOnlyTopic(key: string): boolean {
  return questionTopic(key) || (key.startsWith("ch:") && key.includes(":topic:read_"));
}

function memberKeys(base: string): string[] {
  return [base, ...listConversations().filter(c => c.key.startsWith(base + ":topic:")).map(c => c.key)];
}

function deleteMemberSessions(base: string): void {
  for (const key of memberKeys(base)) {
    const remove = () => deleteConversation(key);
    if (!botChannelEvents.emit("retire", key, remove)) remove();
  }
}

export function ensureChannelBotConversation(channel: BotChannel, bot: Bot, topicId?: string): string {
  const key = topicConvKey(channelConvKey(channel.id, bot.id), topicId);
  const engine = botEngineOf(bot) ?? (isBuiltin(bot.expertId) ? bot.expertId : "claude");
  const expert = isBuiltin(bot.expertId) ? undefined : bot.expertId;
  const cwd = resolveChannelBotCwd(channel, bot);
  ensureConversation({
    key,
    channel: "web",
    channelId: "web",
    agent: engine,
    ...(expert ? { expert } : {}),
    cwd,
    owner: channel.owner,
    title: `#${channel.name} · ${bot.name}`,
  });
  updateConversation(key, {
    title: `#${channel.name} · ${bot.name}`,
    titleAuto: false,
    cwd,
    cwdExplicit: true,
    hidden: true,
    botId: bot.id,
    botRole: "channel",
    botChannelId: channel.id,
    owner: channel.owner,
  });
  flushStore();
  return key;
}

// ---------- 查询与权限 ----------

export function getBotChannel(id: string): BotChannel | undefined {
  const row = sql("SELECT * FROM bot_channels WHERE id = ?").get(id) as ChannelRow | undefined;
  return row ? rowToChannel(row) : undefined;
}

export function listChannelUsers(channelId: string): BotChannelUser[] {
  const rows = sql("SELECT * FROM bot_channel_users WHERE channel_id = ? ORDER BY role DESC, joined_at ASC").all(channelId) as ChannelUserRow[];
  return rows.map(rowToChannelUser);
}

export function getChannelUser(channelId: string, userId: string): BotChannelUser | undefined {
  const row = sql("SELECT * FROM bot_channel_users WHERE channel_id = ? AND user_id = ?").get(channelId, userId) as ChannelUserRow | undefined;
  return row ? rowToChannelUser(row) : undefined;
}

export function channelUserIds(channelId: string): string[] {
  const rows = sql("SELECT user_id FROM bot_channel_users WHERE channel_id = ?").all(channelId) as { user_id: string }[];
  return rows.map((r) => r.user_id);
}

export function isSharedBotChannel(channelId: string): boolean {
  const row = sql("SELECT COUNT(*) AS n FROM bot_channel_users WHERE channel_id = ?").get(channelId) as { n: number } | undefined;
  return (row?.n ?? 0) > 1;
}

/** 群组是否存在多位成员或绑定外部飞书群：此类共享场景不得跨任务沿用会话级授权 */
export function isMultiActorChannel(channelId: string): boolean {
  const ch = getBotChannel(channelId);
  if (!ch) return true;
  return isSharedBotChannel(channelId) || !!ch.feishuChatId;
}

function clearChannelToolAllows(channelId: string): void {
  for (const cb of listChannelBots(channelId)) {
    for (const key of memberKeys(cb.convKey)) clearConversationToolAllows(key);
  }
}

export function listChannelBots(channelId: string): BotChannelBot[] {
  const rows = sql("SELECT * FROM bot_channel_bots WHERE channel_id = ? ORDER BY added_at ASC").all(channelId) as ChannelBotRow[];
  return rows.map(rowToChannelBot);
}

export function getChannelBot(channelId: string, botId: string): BotChannelBot | undefined {
  const row = sql("SELECT * FROM bot_channel_bots WHERE channel_id = ? AND bot_id = ?").get(channelId, botId) as ChannelBotRow | undefined;
  return row ? rowToChannelBot(row) : undefined;
}

export function getChannelBotByConvKey(convKey: string): BotChannelBot | undefined {
  const row = sql("SELECT * FROM bot_channel_bots WHERE conv_key = ?").get(convKey) as ChannelBotRow | undefined;
  return row ? rowToChannelBot(row) : undefined;
}

export function canAccessBotChannel(user: User | undefined, channelId: string): boolean {
  if (!user || user.disabled) return false;
  return !!getChannelUser(channelId, user.id);
}

export function canManageBotChannel(user: User | undefined, channel: BotChannel): boolean {
  if (!user || user.disabled) return false;
  return channel.owner === user.id;
}

export function canAccessChannelConv(user: User, conv: Conversation): boolean {
  if (!conv.botChannelId) return false;
  return canAccessBotChannel(user, conv.botChannelId);
}

export function isChannelSharingBlocked(channelId: string): boolean {
  for (const cb of listChannelBots(channelId)) {
    const bot = getBot(cb.botId);
    if (bot && isBotSharingBlocked(bot)) return true;
  }
  return false;
}

export function listBotChannelsForUser(
  userId: string,
  opts: { includeArchived?: boolean } = {},
): Array<{ channel: BotChannel; membership: BotChannelUser; bots: BotChannelBot[]; users: BotChannelUser[] }> {
  const rows = sql(
    `SELECT c.* FROM bot_channels c
     INNER JOIN bot_channel_users u ON u.channel_id = c.id
     WHERE u.user_id = ? ${opts.includeArchived ? "" : "AND c.archived_at IS NULL"}
     ORDER BY c.updated_at DESC, c.created_at DESC`,
  ).all(userId) as ChannelRow[];
  const out: Array<{ channel: BotChannel; membership: BotChannelUser; bots: BotChannelBot[]; users: BotChannelUser[] }> = [];
  for (const row of rows) {
    const channel = rowToChannel(row);
    const membership = getChannelUser(channel.id, userId);
    if (!membership) continue;
    out.push({
      channel,
      membership,
      bots: listChannelBots(channel.id),
      users: listChannelUsers(channel.id),
    });
  }
  return out;
}

export function getBotChannelForUser(
  userId: string,
  channelId: string,
): { channel: BotChannel; membership: BotChannelUser; bots: BotChannelBot[]; users: BotChannelUser[] } | undefined {
  const channel = getBotChannel(channelId);
  if (!channel) return undefined;
  const membership = getChannelUser(channelId, userId);
  if (!membership) return undefined;
  return {
    channel,
    membership,
    bots: listChannelBots(channelId),
    users: listChannelUsers(channelId),
  };
}

export function findChannelByFeishuChat(feishuBotId: string, chatId: string): BotChannel | undefined {
  const row = sql(
    "SELECT * FROM bot_channels WHERE archived_at IS NULL AND feishu_chat_id = ? AND (feishu_bot_id = ? OR feishu_bot_id IS NULL OR feishu_bot_id = '') LIMIT 1",
  ).get(chatId, feishuBotId) as ChannelRow | undefined;
  return row ? rowToChannel(row) : undefined;
}

export function shareableUsersForChannel(actorId: string, channelId: string): Array<{ id: string; name: string; role: string }> {
  const actor = getUser(actorId);
  if (!actor || actor.disabled) return [];
  const channel = getBotChannel(channelId);
  if (!channel || channel.owner !== actorId) return [];
  if (isChannelSharingBlocked(channelId)) return [];
  const existing = new Set(channelUserIds(channelId));
  return listUsers()
    .filter((u) => !u.disabled && !u.botOnly && !existing.has(u.id))
    .map((u) => ({ id: u.id, name: u.name, role: u.role }));
}

// ---------- 群组 CRUD ----------

export type CreateBotChannelInput = {
  name: string;
  title?: string;
  instructions?: string;
  icon?: string;
  color?: string;
  avatar?: string;
  cwd?: string;
  folders?: string[];
  botIds?: string[];
  leadBotId?: string;
  isolated?: boolean;
  autoRoute?: boolean;
  feishuChatId?: string;
  feishuBotId?: string;
};

export function createBotChannel(ownerId: string, input: CreateBotChannelInput, enabledAgents?: readonly string[]): BotChannel {
  const user = getUser(ownerId);
  if (!user || user.disabled) throw new Error("账号不存在或已停用");

  const existingCount = (
    sql("SELECT COUNT(*) AS n FROM bot_channels WHERE owner = ? AND archived_at IS NULL").get(ownerId) as { n: number }
  ).n;
  if (existingCount >= BOT_CHANNEL_LIMITS.perUser) {
    throw new Error(`最多创建 ${BOT_CHANNEL_LIMITS.perUser} 个群组`);
  }

  const name = String(input.name ?? "").trim().slice(0, BOT_CHANNEL_LIMITS.name);
  if (!name) throw new Error("请填写群组名称");
  const title = String(input.title ?? "").trim().slice(0, BOT_CHANNEL_LIMITS.title);
  const instructions = String(input.instructions ?? "").trim().slice(0, BOT_CHANNEL_LIMITS.instructions);
  const icon = normalizeIcon(input.icon, "#");
  const color = normalizeColor(input.color, CHANNEL_COLORS[existingCount % CHANNEL_COLORS.length]);
  const avatar = sanitizeAvatar(input.avatar);
  const cwd = input.cwd && String(input.cwd).trim() ? validateFolderPath(String(input.cwd).trim()) : undefined;
  const folders = normalizeFolders(input.folders);
  const isolated = input.isolated !== false;
  const autoRoute = input.autoRoute !== false;
  const feishuChatId = typeof input.feishuChatId === "string" && input.feishuChatId.trim() ? input.feishuChatId.trim() : undefined;
  const feishuBotId = typeof input.feishuBotId === "string" && input.feishuBotId.trim() ? input.feishuBotId.trim() : undefined;

  const uniqueBotIds = [...new Set((input.botIds ?? []).map((s) => String(s).trim()).filter(Boolean))];
  if (uniqueBotIds.length > BOT_CHANNEL_LIMITS.botsPerChannel) {
    throw new Error(`每个群组最多添加 ${BOT_CHANNEL_LIMITS.botsPerChannel} 个 Bot`);
  }

  const resolvedBots: Bot[] = [];
  for (const botId of uniqueBotIds) {
    const found = getBotForUser(ownerId, botId);
    if (!found) throw new Error(`找不到或无权使用 Bot：${botId}`);
    if (enabledAgents) {
      const reason = botUnavailableReason(found.bot, enabledAgents);
      if (reason) throw new Error(`Bot「${found.bot.name}」不可用：${reason}`);
    }
    resolvedBots.push(found.bot);
  }

  const leadBotId =
    input.leadBotId && uniqueBotIds.includes(input.leadBotId)
      ? input.leadBotId
      : uniqueBotIds[0];

  const now = Date.now();
  const id = `ch_${crypto.randomBytes(6).toString("hex")}`;

  const channel: BotChannel = {
    id,
    owner: ownerId,
    name,
    title,
    instructions,
    icon,
    color,
    ...(avatar ? { avatar } : {}),
    ...(cwd ? { cwd } : {}),
    folders,
    ...(leadBotId ? { leadBotId } : {}),
    isolated,
    autoRoute,
    ...(feishuChatId ? { feishuChatId } : {}),
    ...(feishuBotId ? { feishuBotId } : {}),
    commands: [],
    resetSeq: 0,
    summaryText: "",
    summaryThroughSeq: 0,
    summaryVersion: 0,
    createdAt: now,
    updatedAt: now,
  };

  transaction(() => {
    sql(
      `INSERT INTO bot_channels (
        id, owner, name, title, instructions, icon, color, avatar, cwd, folders_json,
        lead_bot_id, isolated, auto_route, feishu_chat_id, feishu_bot_id,
        archived_at, reset_seq, summary_text, summary_through_seq, summary_version,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, '', 0, 0, ?, ?)`,
    ).run(
      id,
      ownerId,
      name,
      title,
      instructions,
      icon,
      color,
      avatar ?? null,
      cwd ?? null,
      JSON.stringify(folders),
      leadBotId ?? null,
      isolated ? 1 : 0,
      autoRoute ? 1 : 0,
      feishuChatId ?? null,
      feishuBotId ?? null,
      now,
      now,
    );

    sql(
      "INSERT INTO bot_channel_users (channel_id, user_id, role, read_seq, joined_at) VALUES (?, ?, 'owner', 0, ?)",
    ).run(id, ownerId, now);

    sql(
      "INSERT INTO bot_channel_notebooks (channel_id, content, rev, updated_at, updated_by) VALUES (?, '', 1, ?, ?)",
    ).run(id, now, ownerId);

    for (const bot of resolvedBots) {
      const convKey = ensureChannelBotConversation(channel, bot);
      sql(
        `INSERT INTO bot_channel_bots (channel_id, bot_id, conv_key, through_seq, summary_version, role_note, added_at)
         VALUES (?, ?, ?, 0, 0, '', ?)`,
      ).run(id, bot.id, convKey, now);
    }
  });

  botChannelEvents.emit("changed", [ownerId], id);
  return getBotChannel(id)!;
}

export type UpdateBotChannelInput = {
  name?: string;
  title?: string;
  instructions?: string;
  icon?: string;
  color?: string;
  avatar?: string | null;
  cwd?: string | null;
  folders?: string[];
  leadBotId?: string | null;
  isolated?: boolean;
  autoRoute?: boolean;
  feishuChatId?: string | null;
  feishuBotId?: string | null;
  commands?: unknown;
};

export function updateBotChannel(actorId: string, channelId: string, patch: UpdateBotChannelInput): BotChannel {
  const actor = getUser(actorId);
  const existing = getBotChannel(channelId);
  if (!existing) throw new Error("群组不存在");
  if (!canManageBotChannel(actor, existing)) throw new Error("只有群组创建者可以修改群组设置");

  const name = patch.name !== undefined ? String(patch.name).trim().slice(0, BOT_CHANNEL_LIMITS.name) : existing.name;
  if (!name) throw new Error("群组名称不能为空");
  const title = patch.title !== undefined ? String(patch.title).trim().slice(0, BOT_CHANNEL_LIMITS.title) : existing.title;
  const instructions =
    patch.instructions !== undefined
      ? String(patch.instructions).trim().slice(0, BOT_CHANNEL_LIMITS.instructions)
      : existing.instructions;
  const icon = patch.icon !== undefined ? normalizeIcon(patch.icon, existing.icon) : existing.icon;
  const color = patch.color !== undefined ? normalizeColor(patch.color, existing.color) : existing.color;
  const avatar = patch.avatar !== undefined ? sanitizeAvatar(patch.avatar) : existing.avatar;

  let cwd = existing.cwd;
  if (patch.cwd !== undefined) {
    cwd = patch.cwd && String(patch.cwd).trim() ? validateFolderPath(String(patch.cwd).trim()) : undefined;
  }
  const folders = patch.folders !== undefined ? normalizeFolders(patch.folders) : existing.folders;
  const isolated = patch.isolated !== undefined ? patch.isolated === true : existing.isolated;
  const autoRoute = patch.autoRoute !== undefined ? patch.autoRoute === true : existing.autoRoute;
  const commands = patch.commands !== undefined ? cleanScopedCommands(patch.commands, true) : existing.commands;

  let feishuChatId = existing.feishuChatId;
  if (patch.feishuChatId !== undefined) {
    feishuChatId = patch.feishuChatId && String(patch.feishuChatId).trim() ? String(patch.feishuChatId).trim() : undefined;
  }
  let feishuBotId = existing.feishuBotId;
  if (patch.feishuBotId !== undefined) {
    feishuBotId = patch.feishuBotId && String(patch.feishuBotId).trim() ? String(patch.feishuBotId).trim() : undefined;
  }

  let leadBotId = existing.leadBotId;
  if (patch.leadBotId !== undefined) {
    if (!patch.leadBotId) {
      leadBotId = undefined;
    } else {
      const botMember = getChannelBot(channelId, patch.leadBotId);
      if (!botMember) throw new Error("只能将已在群组中的 Bot 设为负责人");
      leadBotId = patch.leadBotId;
    }
  }

  const now = Date.now();
  sql(
    `UPDATE bot_channels SET
      name = ?, title = ?, instructions = ?, icon = ?, color = ?, avatar = ?,
      cwd = ?, folders_json = ?, lead_bot_id = ?, isolated = ?, auto_route = ?,
      feishu_chat_id = ?, feishu_bot_id = ?, commands_json = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    name,
    title,
    instructions,
    icon,
    color,
    avatar ?? null,
    cwd ?? null,
    JSON.stringify(folders),
    leadBotId ?? null,
    isolated ? 1 : 0,
    autoRoute ? 1 : 0,
    feishuChatId ?? null,
    feishuBotId ?? null,
    JSON.stringify(commands),
    now,
    channelId,
  );

  const updated = getBotChannel(channelId)!;
  const staticChanged =
    existing.name !== updated.name ||
    existing.title !== updated.title ||
    existing.instructions !== updated.instructions ||
    existing.cwd !== updated.cwd ||
    JSON.stringify(existing.folders) !== JSON.stringify(updated.folders) ||
    existing.leadBotId !== updated.leadBotId ||
    existing.isolated !== updated.isolated ||
    existing.autoRoute !== updated.autoRoute ||
    existing.feishuChatId !== updated.feishuChatId ||
    existing.feishuBotId !== updated.feishuBotId;
  if (existing.feishuChatId !== updated.feishuChatId || existing.feishuBotId !== updated.feishuBotId) {
    clearChannelToolAllows(channelId);
  }
  if (existing.name !== updated.name || existing.cwd !== updated.cwd) {
    // 同步底层 Bot 会话的标题与工作目录
    for (const cb of listChannelBots(channelId)) {
      const bot = getBot(cb.botId);
      if (!bot) continue;
      const nextCwd = resolveChannelBotCwd(updated, bot);
      for (const key of memberKeys(cb.convKey)) updateConversation(key, {
        title: `#${updated.name} · ${bot.name}`,
        cwd: nextCwd,
        cwdExplicit: true,
      });
    }
    flushStore();
  }

  if (staticChanged) channelContextChanged(channelId);
  else botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return updated;
}

export function archiveBotChannel(actorId: string, channelId: string): BotChannel {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canManageBotChannel(actor, channel)) throw new Error("只有群组创建者可以归档群组");
  const now = Date.now();
  sql("UPDATE bot_channels SET archived_at = ?, updated_at = ? WHERE id = ?").run(now, now, channelId);
  clearChannelToolAllows(channelId);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return getBotChannel(channelId)!;
}

export function restoreBotChannel(actorId: string, channelId: string): BotChannel {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canManageBotChannel(actor, channel)) throw new Error("只有群组创建者可以恢复群组");
  const now = Date.now();
  sql("UPDATE bot_channels SET archived_at = NULL, updated_at = ? WHERE id = ?").run(now, channelId);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return getBotChannel(channelId)!;
}

export function deleteBotChannel(actorId: string, channelId: string): boolean {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) return false;
  if (!canManageBotChannel(actor, channel)) throw new Error("只有群组创建者可以删除群组");
  const users = channelUserIds(channelId);
  const bots = listChannelBots(channelId);
  transaction(() => {
    unbindAllBindingsForEntity("channel", channelId);
    clearTopicTables(channelId);
    sql("DELETE FROM bot_channel_messages WHERE channel_id = ?").run(channelId);
    sql("DELETE FROM bot_channel_tasks WHERE channel_id = ?").run(channelId);
    sql("DELETE FROM bot_channel_memories WHERE channel_id = ?").run(channelId);
    clearScopedMemory(channelScope(channel.owner, channelId));
    sql("DELETE FROM memory_profiles WHERE scope_type = 'channel' AND scope_id = ?").run(channelId);
    sql("DELETE FROM memory_profile_revisions WHERE scope_type = 'channel' AND scope_id = ?").run(channelId);
    sql("DELETE FROM bot_channel_notebooks WHERE channel_id = ?").run(channelId);
    sql("DELETE FROM bot_channel_bot_engines WHERE channel_id = ?").run(channelId);
    sql("DELETE FROM bot_channel_bots WHERE channel_id = ?").run(channelId);
    sql("DELETE FROM bot_channel_users WHERE channel_id = ?").run(channelId);
    sql("DELETE FROM bot_channels WHERE id = ?").run(channelId);
  });
  for (const cb of bots) deleteMemberSessions(cb.convKey);
  botChannelEvents.emit("changed", users, channelId);
  return true;
}

// ---------- Bot 成员管理 ----------

export function addBotToChannel(
  actorId: string,
  channelId: string,
  botId: string,
  roleNote = "",
  enabledAgents?: readonly string[],
): BotChannelBot {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canManageBotChannel(actor, channel)) throw new Error("只有群组创建者可以管理群组成员 Bot");

  const existing = getChannelBot(channelId, botId);
  if (existing) return existing;

  const currentBots = listChannelBots(channelId);
  if (currentBots.length >= BOT_CHANNEL_LIMITS.botsPerChannel) {
    throw new Error(`每个群组最多添加 ${BOT_CHANNEL_LIMITS.botsPerChannel} 个 Bot`);
  }

  const found = getBotForUser(actorId, botId);
  if (!found) throw new Error("找不到或无权使用该 Bot");
  if (enabledAgents) {
    const reason = botUnavailableReason(found.bot, enabledAgents);
    if (reason) throw new Error(`该 Bot 当前不可用：${reason}`);
  }
  if (isSharedBotChannel(channelId) && isBotSharingBlocked(found.bot)) {
    throw new Error(`Bot「${found.bot.name}」绑定了个人专属账号引擎，不能加入多人共享群组`);
  }

  const now = Date.now();
  const note = String(roleNote ?? "").trim().slice(0, BOT_CHANNEL_LIMITS.roleNote);
  const convKey = ensureChannelBotConversation(channel, found.bot);
  const curSeq = latestChannelSeq(channelId);

  transaction(() => {
    sql(
      `INSERT INTO bot_channel_bots (channel_id, bot_id, conv_key, through_seq, summary_version, role_note, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(channelId, botId, convKey, Math.max(channel.resetSeq, Math.min(curSeq, channel.summaryThroughSeq)), channel.summaryVersion, note, now);

    if (!channel.leadBotId) {
      sql("UPDATE bot_channels SET lead_bot_id = ?, updated_at = ? WHERE id = ?").run(botId, now, channelId);
    } else {
      sql("UPDATE bot_channels SET updated_at = ? WHERE id = ?").run(now, channelId);
    }
  });

  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return getChannelBot(channelId, botId)!;
}

export function updateChannelBot(
  actorId: string,
  channelId: string,
  botId: string,
  patch: { roleNote?: string; isLead?: boolean },
): BotChannelBot {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canManageBotChannel(actor, channel)) throw new Error("只有群组创建者可以修改群组成员 Bot");
  const member = getChannelBot(channelId, botId);
  if (!member) throw new Error("该 Bot 不在群组中");

  const now = Date.now();
  if (patch.roleNote !== undefined) {
    const note = String(patch.roleNote).trim().slice(0, BOT_CHANNEL_LIMITS.roleNote);
    sql("UPDATE bot_channel_bots SET role_note = ? WHERE channel_id = ? AND bot_id = ?").run(note, channelId, botId);
  }
  if (patch.isLead === true) {
    sql("UPDATE bot_channels SET lead_bot_id = ?, updated_at = ? WHERE id = ?").run(botId, now, channelId);
  } else {
    sql("UPDATE bot_channels SET updated_at = ? WHERE id = ?").run(now, channelId);
  }
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return getChannelBot(channelId, botId)!;
}

export function removeBotFromChannel(actorId: string, channelId: string, botId: string): boolean {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canManageBotChannel(actor, channel)) throw new Error("只有群组创建者可以移除群组成员 Bot");
  const member = getChannelBot(channelId, botId);
  if (!member) return false;

  const now = Date.now();
  transaction(() => {
    sql("DELETE FROM bot_channel_bot_engines WHERE channel_id = ? AND bot_id = ?").run(channelId, botId);
    sql("DELETE FROM bot_channel_bots WHERE channel_id = ? AND bot_id = ?").run(channelId, botId);
    if (channel.leadBotId === botId) {
      const next = sql("SELECT bot_id FROM bot_channel_bots WHERE channel_id = ? ORDER BY added_at ASC LIMIT 1").get(channelId) as
        | { bot_id: string }
        | undefined;
      sql("UPDATE bot_channels SET lead_bot_id = ?, updated_at = ? WHERE id = ?").run(next?.bot_id ?? null, now, channelId);
    } else {
      sql("UPDATE bot_channels SET updated_at = ? WHERE id = ?").run(now, channelId);
    }
  });
  deleteMemberSessions(member.convKey);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return true;
}

export function advanceChannelBotCursor(channelId: string, botId: string, throughSeq: number, summaryVersion?: number): void {
  if (summaryVersion !== undefined) {
    sql(
      "UPDATE bot_channel_bots SET through_seq = MAX(through_seq, ?), summary_version = ? WHERE channel_id = ? AND bot_id = ?",
    ).run(throughSeq, summaryVersion, channelId, botId);
  } else {
    sql(
      "UPDATE bot_channel_bots SET through_seq = MAX(through_seq, ?) WHERE channel_id = ? AND bot_id = ?",
    ).run(throughSeq, channelId, botId);
  }
}

/**
 * 读取群组内某 Bot 在指定话题（主线为 ""）与引擎槽位上的同步游标。
 * 兼容旧库：若主线尚无按引擎记录，且 engine 恰好是该 Bot 主线当前引擎，则承接 bot_channel_bots.through_seq；
 * 若切到了此前没用过的新引擎，返回 { throughSeq: 0, summaryVersion: 0 } 以便自动注入群摘要和近期历史。
 */
export function getChannelBotEngineCursor(
  channelId: string,
  botId: string,
  engine: string,
  topicId = "",
): { throughSeq: number; summaryVersion: number; notebookRev: number; memorySig: string } {
  const row = sql(
    "SELECT through_seq, summary_version, notebook_rev, memory_sig FROM bot_channel_bot_engines WHERE channel_id = ? AND bot_id = ? AND topic_id = ? AND engine = ?",
  ).get(channelId, botId, topicId, engine) as
    | { through_seq: number; summary_version: number; notebook_rev?: number; memory_sig?: string }
    | undefined;
  if (row) {
    return {
      throughSeq: Number(row.through_seq) || 0,
      summaryVersion: Number(row.summary_version) || 0,
      notebookRev: Number(row.notebook_rev) || 0,
      memorySig: typeof row.memory_sig === "string" ? row.memory_sig : "",
    };
  }
  if (!topicId) {
    const member = getChannelBot(channelId, botId);
    if (member && member.throughSeq > 0) {
      const convAgent = getConversation(member.convKey)?.agent;
      const hasAnyEngineSlot = !!sql(
        "SELECT 1 FROM bot_channel_bot_engines WHERE channel_id = ? AND bot_id = ? AND topic_id = '' LIMIT 1",
      ).get(channelId, botId);
      if (!hasAnyEngineSlot && (!convAgent || convAgent === engine)) {
        return { throughSeq: member.throughSeq, summaryVersion: member.summaryVersion, notebookRev: 0, memorySig: "" };
      }
    }
  }
  return { throughSeq: 0, summaryVersion: 0, notebookRev: 0, memorySig: "" };
}

export function advanceChannelBotEngineCursor(
  channelId: string,
  botId: string,
  engine: string,
  throughSeq: number,
  summaryVersion: number,
  topicId = "",
  dynamic?: { notebookRev?: number; memorySig?: string },
): void {
  const now = Date.now();
  const hasNb = dynamic?.notebookRev !== undefined;
  const hasMem = dynamic?.memorySig !== undefined;
  const nbVal = dynamic?.notebookRev ?? 0;
  const memVal = dynamic?.memorySig ?? "";
  sql(
    `INSERT INTO bot_channel_bot_engines (channel_id, bot_id, topic_id, engine, through_seq, summary_version, notebook_rev, memory_sig, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id, bot_id, topic_id, engine) DO UPDATE SET
       through_seq = MAX(bot_channel_bot_engines.through_seq, excluded.through_seq),
       summary_version = excluded.summary_version,
       notebook_rev = CASE WHEN ? THEN excluded.notebook_rev ELSE bot_channel_bot_engines.notebook_rev END,
       memory_sig = CASE WHEN ? THEN excluded.memory_sig ELSE bot_channel_bot_engines.memory_sig END,
       updated_at = excluded.updated_at`,
  ).run(channelId, botId, topicId, engine, throughSeq, summaryVersion, nbVal, memVal, now, hasNb ? 1 : 0, hasMem ? 1 : 0);
  if (!topicId) advanceChannelBotCursor(channelId, botId, throughSeq, summaryVersion);
}

export function resetChannelBotEngineCursor(channelId: string, botId: string, engine: string, topicId = ""): void {
  sql("DELETE FROM bot_channel_bot_engines WHERE channel_id = ? AND bot_id = ? AND topic_id = ? AND engine = ?").run(
    channelId,
    botId,
    topicId,
    engine,
  );
  if (!topicId) {
    sql("UPDATE bot_channel_bots SET through_seq = 0, summary_version = 0 WHERE channel_id = ? AND bot_id = ?").run(
      channelId,
      botId,
    );
  }
}

/** 当某个 Bot 被删除时，自动从所有群组中摘除并重选负责人 */
export function purgeBotFromAllChannels(botId: string): void {
  const rows = sql("SELECT channel_id, conv_key FROM bot_channel_bots WHERE bot_id = ?").all(botId) as {
    channel_id: string;
    conv_key: string;
  }[];
  if (!rows.length) return;
  const now = Date.now();
  const affectedUsers = new Set<string>();
  transaction(() => {
    for (const r of rows) {
      for (const uid of channelUserIds(r.channel_id)) affectedUsers.add(uid);
      sql("DELETE FROM bot_channel_bot_engines WHERE channel_id = ? AND bot_id = ?").run(r.channel_id, botId);
      sql("DELETE FROM bot_channel_bots WHERE channel_id = ? AND bot_id = ?").run(r.channel_id, botId);
      const ch = getBotChannel(r.channel_id);
      if (ch && ch.leadBotId === botId) {
        const next = sql("SELECT bot_id FROM bot_channel_bots WHERE channel_id = ? ORDER BY added_at ASC LIMIT 1").get(r.channel_id) as
          | { bot_id: string }
          | undefined;
        sql("UPDATE bot_channels SET lead_bot_id = ?, updated_at = ? WHERE id = ?").run(next?.bot_id ?? null, now, r.channel_id);
      }
    }
  });
  for (const r of rows) deleteMemberSessions(r.conv_key);
  if (affectedUsers.size) botChannelEvents.emit("changed", [...affectedUsers]);
}

/** 当某个用户被删除时，清理其拥有的群组和成员身份 */
export function purgeUserBotChannels(userId: string): void {
  const owned = sql("SELECT id FROM bot_channels WHERE owner = ?").all(userId) as { id: string }[];
  for (const row of owned) {
    const bots = listChannelBots(row.id);
    transaction(() => {
      clearTopicTables(row.id);
      sql("DELETE FROM bot_channel_messages WHERE channel_id = ?").run(row.id);
      sql("DELETE FROM bot_channel_tasks WHERE channel_id = ?").run(row.id);
      sql("DELETE FROM bot_channel_memories WHERE channel_id = ?").run(row.id);
      clearScopedMemory(channelScope(userId, row.id));
      sql("DELETE FROM memory_profiles WHERE scope_type = 'channel' AND scope_id = ?").run(row.id);
      sql("DELETE FROM memory_profile_revisions WHERE scope_type = 'channel' AND scope_id = ?").run(row.id);
      sql("DELETE FROM bot_channel_notebooks WHERE channel_id = ?").run(row.id);
      sql("DELETE FROM bot_channel_bots WHERE channel_id = ?").run(row.id);
      sql("DELETE FROM bot_channel_users WHERE channel_id = ?").run(row.id);
      sql("DELETE FROM bot_channels WHERE id = ?").run(row.id);
    });
    for (const cb of bots) deleteMemberSessions(cb.convKey);
  }
  sql("DELETE FROM bot_channel_topic_reads WHERE user_id = ?").run(userId);
  sql("DELETE FROM bot_channel_users WHERE user_id = ?").run(userId);
}

// ---------- 人类成员（多人共享群组） ----------

export function addChannelUser(actorId: string, channelId: string, targetUserId: string): BotChannelUser {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canManageBotChannel(actor, channel)) throw new Error("只有群组创建者可以邀请成员");
  const target = getUser(targetUserId);
  if (!target || target.disabled || target.botOnly) throw new Error("目标用户不存在或不可用");

  const existing = getChannelUser(channelId, targetUserId);
  if (existing) return existing;

  if (isChannelSharingBlocked(channelId)) {
    throw new Error("群组中包含个人账号绑定的专属 Bot，不能设为多人共享群组");
  }
  const users = listChannelUsers(channelId);
  if (users.length >= BOT_CHANNEL_LIMITS.usersPerChannel) {
    throw new Error(`每个群组最多邀请 ${BOT_CHANNEL_LIMITS.usersPerChannel} 位成员`);
  }

  const now = Date.now();
  const curSeq = latestChannelSeq(channelId);
  sql(
    "INSERT INTO bot_channel_users (channel_id, user_id, role, read_seq, joined_at) VALUES (?, ?, 'member', ?, ?)",
  ).run(channelId, targetUserId, curSeq, now);
  sql(`INSERT OR IGNORE INTO bot_channel_topic_reads SELECT channel_id, id, ?, ?
    FROM bot_channel_topics WHERE channel_id = ?`).run(targetUserId, curSeq, channelId);
  clearChannelToolAllows(channelId);
  sql("UPDATE bot_channels SET updated_at = ? WHERE id = ?").run(now, channelId);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return getChannelUser(channelId, targetUserId)!;
}

export function removeChannelUser(actorId: string, channelId: string, targetUserId: string): boolean {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (targetUserId === channel.owner) throw new Error("不能移除群组创建者");
  if (actorId !== channel.owner && actorId !== targetUserId && !isAdmin(actor)) {
    throw new Error("无权移除该成员");
  }
  const usersBefore = channelUserIds(channelId);
  sql("DELETE FROM bot_channel_topic_reads WHERE channel_id = ? AND user_id = ?").run(channelId, targetUserId);
  const res = sql("DELETE FROM bot_channel_users WHERE channel_id = ? AND user_id = ?").run(channelId, targetUserId);
  if (!res.changes) return false;
  clearChannelToolAllows(channelId);
  sql("UPDATE bot_channels SET updated_at = ? WHERE id = ?").run(Date.now(), channelId);
  botChannelEvents.emit("changed", usersBefore, channelId);
  return true;
}

export type ChannelTopicMode = "topic" | "read" | "ask";
export type ChannelTopic = {
  id: string;
  channelId: string;
  title: string;
  titleAuto: boolean;
  mode: ChannelTopicMode;
  createdBy: string;
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
};

function topicTitle(text: string, limit = 80) {
  return Array.from(text.trim().replace(/\s+/g, " ")).slice(0, limit).join("");
}

// 首次发现旧版排队入口产生的话题时，冻结当时的群组已读游标。之后两类游标互不推进。
function syncLegacyTopics(channelId: string) {
  const missing = sql(`SELECT topic_id FROM bot_channel_messages WHERE channel_id = ? AND topic_id IS NOT NULL
    EXCEPT SELECT id FROM bot_channel_topics WHERE channel_id = ?`).all(channelId, channelId) as { topic_id: string }[];
  if (!missing.length) return;
  transaction(() => {
    for (const { topic_id: id } of missing) {
      const m = sql(`SELECT text, author_id, created_at, updated_at FROM bot_channel_messages
        WHERE channel_id = ? AND topic_id = ? ORDER BY author_kind = 'user' DESC, seq LIMIT 1`)
        .get(channelId, id) as ChannelMessageRow | undefined;
      if (!m) continue;
      const mode = id.startsWith("read_") ? "read" : id.startsWith("ask_") ? "ask" : "topic";
      sql(`INSERT OR IGNORE INTO bot_channel_topics
        (id, channel_id, title, title_auto, mode, created_by, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?, ?, ?)`).run(id, channelId, topicTitle(m.text, 40) || "历史话题", mode,
          m.author_id, m.created_at, m.updated_at);
      sql(`INSERT OR IGNORE INTO bot_channel_topic_reads SELECT channel_id, ?, user_id, read_seq
        FROM bot_channel_users WHERE channel_id = ?`).run(id, channelId);
    }
  });
}

const topicColumns = `id, channel_id AS channelId, title, title_auto AS titleAuto, mode,
  created_by AS createdBy, archived_at AS archivedAt, created_at AS createdAt, updated_at AS updatedAt`;
type TopicRow = Omit<ChannelTopic, "titleAuto" | "archivedAt"> & { titleAuto: number; archivedAt: number | null };

function rowToTopic(t: TopicRow): ChannelTopic {
  return { ...t, titleAuto: !!t.titleAuto, archivedAt: t.archivedAt ?? undefined };
}

export function listChannelTopics(channelId: string, opts: { includeArchived?: boolean } = {}): ChannelTopic[] {
  syncLegacyTopics(channelId);
  const rows = sql(`SELECT ${topicColumns} FROM bot_channel_topics
    WHERE channel_id = ? AND (? OR archived_at IS NULL) ORDER BY created_at, rowid`)
    .all(channelId, opts.includeArchived ? 1 : 0) as TopicRow[];
  return rows.map(rowToTopic);
}

function topicMember(actorId: string, channelId: string) {
  const channel = getBotChannel(channelId);
  if (!channel || !canAccessBotChannel(getUser(actorId), channelId)) throw new Error("无权访问此群组");
  return channel;
}

export function requireChannelTopic(actorId: string, channelId: string, topicId: string) {
  topicMember(actorId, channelId);
  const lookup = () => sql(`SELECT ${topicColumns} FROM bot_channel_topics WHERE channel_id = ? AND id = ?`)
    .get(channelId, topicId) as TopicRow | undefined;
  let row = lookup();
  if (!row) {
    syncLegacyTopics(channelId);
    row = lookup();
  }
  if (!row) throw new Error("话题不存在或不属于当前群组");
  return rowToTopic(row);
}

export function engineSupportsReadOnlyTopic(engine: string): boolean {
  return engine === "claude" || engine === "codex";
}

export function supportsReadOnlyTopic(cb: BotChannelBot, enabled?: readonly string[]) {
  const bot = getBot(cb.botId);
  const agent = getConversation(cb.convKey)?.agent;
  return !!bot && !bot.archivedAt && !botUnavailableReason(bot, enabled) &&
    !!agent && engineSupportsReadOnlyTopic(agent) && botEngineOf(bot) === agent;
}

export function createChannelTopic(actorId: string, channelId: string,
  opts: { title?: string; mode?: ChannelTopicMode } = {}, enabled?: readonly string[]): ChannelTopic {
  const channel = topicMember(actorId, channelId);
  if (channel.archivedAt) throw new Error("请先恢复群组");
  const mode = opts.mode ?? "topic";
  if (!["topic", "read", "ask"].includes(mode)) throw new Error("未知的话题模式");
  if (mode !== "topic" && !listChannelBots(channelId).some(cb => supportsReadOnlyTopic(cb, enabled))) {
    throw new Error("只读话题和独立问答目前仅支持 Claude 和 Codex");
  }
  const title = topicTitle(opts.title ?? "");
  const id = mode + "_" + crypto.randomBytes(8).toString("hex");
  const now = Date.now();
  sql(`INSERT INTO bot_channel_topics (id, channel_id, title, title_auto, mode, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, channelId, title || "新话题", title ? 0 : 1, mode, actorId, now, now);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return { id, channelId, title: title || "新话题", titleAuto: !title, mode, createdBy: actorId, createdAt: now, updatedAt: now };
}

export function updateChannelTopic(actorId: string, channelId: string, topicId: string,
  patch: { title?: string; archived?: boolean }): ChannelTopic {
  const topic = requireChannelTopic(actorId, channelId, topicId);
  const title = patch.title === undefined ? topic.title : topicTitle(patch.title);
  if (!title) throw new Error("话题标题不能为空");
  const now = Date.now();
  const archivedAt = patch.archived === undefined ? topic.archivedAt : patch.archived ? now : undefined;
  const titleAuto = patch.title === undefined && topic.titleAuto;
  sql(`UPDATE bot_channel_topics SET title = ?, title_auto = ?, archived_at = ?, updated_at = ?
    WHERE channel_id = ? AND id = ?`).run(title, titleAuto ? 1 : 0, archivedAt ?? null, now, channelId, topicId);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return { ...topic, title, titleAuto, archivedAt, updatedAt: now };
}

function clearTopicTables(channelId: string) {
  sql("DELETE FROM bot_channel_topic_reads WHERE channel_id = ?").run(channelId);
  sql("DELETE FROM bot_channel_topics WHERE channel_id = ?").run(channelId);
}

function retireTopic(channelId: string, topicId: string) {
  if (!botChannelEvents.emit("retireTopic", channelId, topicId)) {
    for (const cb of listChannelBots(channelId)) {
      const key = topicConvKey(cb.convKey, topicId);
      if (getConversation(key)) deleteConversation(key);
    }
  }
}

export function deleteChannelTopic(actorId: string, channelId: string, topicId: string) {
  const topic = requireChannelTopic(actorId, channelId, topicId);
  if (topic.createdBy !== actorId && !canManageBotChannel(getUser(actorId), getBotChannel(channelId)!)) {
    throw new Error("只有群主或话题创建者可以删除话题");
  }
  retireTopic(channelId, topicId);
  transaction(() => {
    sql(`WITH messages AS (SELECT id, task_id FROM bot_channel_messages WHERE channel_id = ? AND topic_id = ?)
      DELETE FROM bot_channel_tasks WHERE channel_id = ? AND
      (request_msg_id IN (SELECT id FROM messages) OR id IN (SELECT task_id FROM messages))`).run(channelId, topicId, channelId);
    sql("DELETE FROM bot_channel_messages WHERE channel_id = ? AND topic_id = ?").run(channelId, topicId);
    sql("DELETE FROM bot_channel_bot_engines WHERE channel_id = ? AND topic_id = ?").run(channelId, topicId);
    sql("DELETE FROM bot_channel_topic_reads WHERE channel_id = ? AND topic_id = ?").run(channelId, topicId);
    sql("DELETE FROM bot_channel_topics WHERE channel_id = ? AND id = ?").run(channelId, topicId);
  });
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return true;
}

export function markChannelTopicRead(userId: string, channelId: string, topicId: string, seq?: number) {
  requireChannelTopic(userId, channelId, topicId);
  const latest = latestChannelSeq(channelId);
  const target = Math.max(0, Math.min(latest, Math.floor(seq ?? latest)));
  const row = sql(`INSERT INTO bot_channel_topic_reads VALUES (?, ?, ?, ?)
    ON CONFLICT(channel_id, topic_id, user_id) DO UPDATE SET read_seq = MAX(read_seq, excluded.read_seq)
    RETURNING read_seq`).get(channelId, topicId, userId, target) as { read_seq: number };
  return row.read_seq;
}

export function markChannelRead(userId: string, channelId: string, seq?: number): number {
  syncLegacyTopics(channelId);
  const targetSeq = seq ?? latestChannelSeq(channelId);
  sql(
    "UPDATE bot_channel_users SET read_seq = MAX(read_seq, ?) WHERE channel_id = ? AND user_id = ?",
  ).run(targetSeq, channelId, userId);
  return targetSeq;
}

export function channelMessageStats(userId: string, channelId: string) {
  // 只查询每个游标之后的记录，历史越长也无需逐条读取正文。
  return sql(`WITH cursors(topic, seen) AS (
      SELECT NULL, read_seq FROM bot_channel_users WHERE channel_id = ? AND user_id = ?
      UNION ALL
      SELECT t.id, COALESCE(r.read_seq, 0) FROM bot_channel_topics t
      LEFT JOIN bot_channel_topic_reads r ON r.channel_id = t.channel_id AND r.topic_id = t.id AND r.user_id = ?
      WHERE t.channel_id = ? AND t.archived_at IS NULL
    )
    SELECT topic AS topicId,
      (SELECT created_at FROM bot_channel_messages WHERE channel_id = ? AND topic_id IS topic ORDER BY seq DESC LIMIT 1) AS lastMessageAt,
      (SELECT COUNT(*) FROM bot_channel_messages WHERE channel_id = ? AND topic_id IS topic AND seq > seen
        AND status != 'divider' AND NOT (author_kind = 'user' AND author_id = ?)) AS unreadCount
    FROM cursors`).all(channelId, userId, userId, channelId, channelId, channelId, userId) as
      { topicId: string | null; lastMessageAt: number | null; unreadCount: number }[];
}

export function channelUnreadCount(userId: string, channelId: string): number {
  if (!getChannelUser(channelId, userId)) return 0;
  syncLegacyTopics(channelId);
  return channelMessageStats(userId, channelId).reduce((sum, row) => sum + row.unreadCount, 0);
}

// ---------- 消息时间线 ----------

export function latestChannelSeq(channelId: string): number {
  const row = sql("SELECT MAX(seq) AS s FROM bot_channel_messages WHERE channel_id = ?").get(channelId) as { s: number | null } | undefined;
  return row?.s ?? 0;
}

/** 展示时间线和给模型的历史分开。多目标请求只要还有排队项，就不提前注入。 */
export function channelContextVisible(m: BotChannelMessage, topicId?: string): boolean {
  if (m.topicId !== topicId || m.status !== "completed") return false;
  return !sql(
    "SELECT 1 FROM bot_channel_tasks WHERE channel_id = ? AND request_msg_id = ? AND state = 'queued' LIMIT 1",
  ).get(m.channelId, m.id);
}

export function getChannelMessage(id: string): BotChannelMessage | undefined {
  const row = sql("SELECT * FROM bot_channel_messages WHERE id = ?").get(id) as ChannelMessageRow | undefined;
  return row ? rowToMessage(row) : undefined;
}

/** 在分页前过滤，其他话题、排队消息不能挤占有效历史。 */
export function listChannelContext(
  channelId: string,
  opts: { topicId?: string; beforeSeq?: number; afterSeq?: number; limit: number; summary?: boolean },
): BotChannelMessage[] {
  const forward = opts.afterSeq !== undefined;
  const rows = sql(`SELECT m.* FROM bot_channel_messages m
    WHERE m.channel_id = ? AND m.topic_id IS ? AND m.status = 'completed'
      AND m.seq > ? AND m.seq < ?
      ${opts.summary ? "AND m.author_kind <> 'system' AND trim(m.text) <> ''" : ""}
      AND NOT EXISTS (SELECT 1 FROM bot_channel_tasks t
        WHERE t.channel_id = m.channel_id AND t.request_msg_id = m.id AND t.state = 'queued')
    ORDER BY m.seq ${forward ? "ASC" : "DESC"} LIMIT ?`).all(
    channelId, opts.topicId ?? null, opts.afterSeq ?? 0, opts.beforeSeq ?? Number.MAX_SAFE_INTEGER,
    Math.max(1, Math.min(200, opts.limit)),
  ) as ChannelMessageRow[];
  return (forward ? rows : rows.reverse()).map(rowToMessage);
}

export function listChannelMessages(
  channelId: string,
  opts: { beforeSeq?: number; afterSeq?: number; limit?: number; topicId?: string | null } = {},
): BotChannelMessage[] {
  const limit = Math.max(1, Math.min(200, opts.limit ?? 80));
  const forward = opts.afterSeq !== undefined;
  const filter = opts.topicId === undefined ? "" : " AND topic_id IS ?";
  const rows = sql(`SELECT * FROM bot_channel_messages WHERE channel_id = ?${filter}
    AND seq ${forward ? ">" : "<"} ? ORDER BY seq ${forward ? "ASC" : "DESC"} LIMIT ?`)
    .all(channelId, ...(opts.topicId === undefined ? [] : [opts.topicId]),
      opts.afterSeq ?? opts.beforeSeq ?? Number.MAX_SAFE_INTEGER, limit) as ChannelMessageRow[];
  return (forward ? rows : rows.reverse()).map(rowToMessage);
}

export type AppendChannelMessageInput = {
  id?: string;
  channelId: string;
  authorKind: BotChannelMessageKind;
  authorId: string;
  authorName: string;
  text: string;
  attachments?: AttachmentInfo[];
  topicId?: string;
  replyToId?: string;
  quoteText?: string;
  collaboration?: ChannelCollaboration;
  targetBotIds?: string[];
  taskId?: string;
  convKey?: string;
  status?: BotChannelMessageStatus;
  steps?: BotChannelStep[];
  footer?: string;
  changes?: TurnChanges;
  engine?: string;
  model?: string;
};

export function appendChannelMessage(input: AppendChannelMessageInput): BotChannelMessage {
  const now = Date.now();
  const id = input.id || `cmsg_${crypto.randomBytes(6).toString("hex")}`;
  const text = String(input.text ?? "").slice(0, BOT_CHANNEL_LIMITS.messageText);
  sql(
    `INSERT INTO bot_channel_messages (
      id, channel_id, author_kind, author_id, author_name, text,
      attachments_json, topic_id, reply_to_id, quote_text, collaboration_json, target_bot_ids_json, task_id, conv_key,
      status, steps_json, footer, changes_json, engine, model, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.channelId,
    input.authorKind,
    input.authorId,
    input.authorName,
    text,
    JSON.stringify(input.attachments ?? []),
    input.topicId ?? null,
    input.replyToId ?? null,
    input.quoteText?.slice(0, BOT_CHANNEL_LIMITS.messageText) || null,
    input.collaboration ? JSON.stringify(input.collaboration) : null,
    JSON.stringify(input.targetBotIds ?? []),
    input.taskId ?? null,
    input.convKey ?? null,
    input.status ?? "completed",
    JSON.stringify(input.steps ?? []),
    input.footer ?? null,
    input.changes ? JSON.stringify(input.changes) : null,
    input.engine ?? null,
    input.model ?? null,
    now,
    now,
  );
  sql("UPDATE bot_channels SET updated_at = ? WHERE id = ?").run(now, input.channelId);
  if (input.topicId && input.authorKind === "user") {
    sql(`UPDATE bot_channel_topics SET title = CASE WHEN title_auto THEN ? ELSE title END,
      title_auto = 0, updated_at = ? WHERE channel_id = ? AND id = ?`)
      .run(topicTitle(text, 40) || input.attachments?.[0]?.name?.slice(0, 40) || "附件", now, input.channelId, input.topicId);
  }
  const msg = getChannelMessage(id)!;
  botChannelEvents.emit("message", input.channelId, msg);
  return msg;
}

export function updateChannelMessage(
  id: string,
  patch: Partial<{
    text: string;
    status: BotChannelMessageStatus;
    steps: BotChannelStep[];
    footer: string;
    changes: TurnChanges;
    taskId: string;
    introLength: number;
  }>,
  opts: { emit?: boolean } = {},
): BotChannelMessage | undefined {
  const existing = getChannelMessage(id);
  if (!existing) return undefined;
  const now = Date.now();
  const text = patch.text !== undefined ? patch.text.slice(0, BOT_CHANNEL_LIMITS.messageText) : existing.text;
  const status = patch.status ?? existing.status;
  const steps = patch.steps ?? existing.steps;
  const footer = patch.footer !== undefined ? patch.footer : existing.footer;
  const changes = patch.changes !== undefined ? patch.changes : existing.changes;
  const taskId = patch.taskId !== undefined ? patch.taskId : existing.taskId;
  sql(
    `UPDATE bot_channel_messages SET
      text = ?, status = ?, steps_json = ?, footer = ?, changes_json = ?, task_id = ?, intro_length = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    text,
    status,
    JSON.stringify(steps),
    footer ?? null,
    changes ? JSON.stringify(changes) : null,
    taskId ?? null,
    patch.introLength ?? existing.introLength ?? null,
    now,
    id,
  );
  sql("UPDATE bot_channels SET updated_at = ? WHERE id = ?").run(now, existing.channelId);
  const updated = getChannelMessage(id)!;
  if (opts.emit !== false) botChannelEvents.emit("message", existing.channelId, updated);
  return updated;
}

/** 服务重启后，把上次进程遗留的 queued / streaming 状态收尾，避免页面永久卡在排队或转圈 */
export function cleanupStaleChannelMessages(): void {
  const now = Date.now();
  sql("UPDATE bot_channel_tasks SET state = 'cancelled', error = '服务重启，任务已取消', updated_at = ? WHERE state IN ('queued','running','waiting') AND continuation_json IS NULL").run(now);
  sql("UPDATE bot_channel_messages SET status = 'cancelled', updated_at = ? WHERE status = 'queued'").run(now);
  sql("UPDATE bot_channel_messages SET status = 'cancelled', updated_at = ? WHERE status IN ('streaming','waiting') AND NOT EXISTS (SELECT 1 FROM bot_channel_tasks t WHERE t.id = bot_channel_messages.task_id AND t.state = 'waiting' AND t.continuation_json IS NOT NULL)").run(now);
}

export function deleteChannelMessage(actorId: string, channelId: string, messageId: string): boolean {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canAccessBotChannel(actor, channelId)) throw new Error("无权访问此群组");
  const msg = getChannelMessage(messageId);
  if (!msg || msg.channelId !== channelId) return false;
  if (channel.owner !== actorId && !(msg.authorKind === "user" && msg.authorId === actorId)) {
    throw new Error("只能删除自己发送的消息或由群组创建者删除");
  }
  sql("DELETE FROM bot_channel_messages WHERE id = ? AND channel_id = ?").run(messageId, channelId);
  botChannelEvents.emit("messageDeleted", channelId, messageId);
  return true;
}

// ---------- 任务追踪 ----------

export function createChannelTask(input: {
  channelId: string;
  parentTaskId?: string;
  rootTaskId?: string;
  ownerBotId?: string;
  requestMsgId?: string;
  instruction: string;
  expectedResult?: string;
  resources?: string[];
  state?: BotChannelTaskState;
}): BotChannelTask {
  const id = `ctask_${crypto.randomBytes(6).toString("hex")}`;
  const rootTaskId = input.rootTaskId ?? id;
  const now = Date.now();
  sql(
    `INSERT INTO bot_channel_tasks (
      id, channel_id, parent_task_id, root_task_id, owner_bot_id, request_msg_id,
      instruction, expected_result, resources_json, state, result_text, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
  ).run(
    id,
    input.channelId,
    input.parentTaskId ?? null,
    rootTaskId,
    input.ownerBotId ?? null,
    input.requestMsgId ?? null,
    input.instruction.slice(0, 8000),
    (input.expectedResult ?? "").slice(0, 2000),
    JSON.stringify(input.resources ?? []),
    input.state ?? "queued",
    now,
    now,
  );
  const task = getChannelTask(id)!;
  botChannelEvents.emit("task", input.channelId, task);
  return task;
}

export function getChannelTask(id: string): BotChannelTask | undefined {
  const row = sql("SELECT * FROM bot_channel_tasks WHERE id = ?").get(id) as ChannelTaskRow | undefined;
  return row ? rowToTask(row) : undefined;
}

export function pendingChannelContinuations() {
  const rows = sql("SELECT * FROM bot_channel_tasks WHERE state = 'waiting' AND continuation_json IS NOT NULL")
    .all() as (ChannelTaskRow & { continuation_json: string })[];
  return rows.map(row => ({ task: rowToTask(row), context: JSON.parse(row.continuation_json) as ChannelContinuation }));
}

export function updateChannelTask(
  id: string,
  patch: Partial<{ ownerBotId: string; state: BotChannelTaskState; resultText: string; error: string; continuation: ChannelContinuation }>,
): BotChannelTask | undefined {
  const existing = getChannelTask(id);
  if (!existing) return undefined;
  const now = Date.now();
  sql(
    `UPDATE bot_channel_tasks SET owner_bot_id = ?, state = ?, result_text = ?, error = ?,
      continuation_json = CASE WHEN ? IS NULL THEN continuation_json ELSE ? END, updated_at = ? WHERE id = ?`,
  ).run(
    patch.ownerBotId ?? existing.ownerBotId ?? null,
    patch.state ?? existing.state,
    patch.resultText !== undefined ? patch.resultText.slice(0, 32_000) : existing.resultText ?? null,
    patch.error !== undefined ? patch.error.slice(0, 2000) : existing.error ?? null,
    patch.state ?? null,
    patch.continuation ? JSON.stringify(patch.continuation) : null,
    now,
    id,
  );
  const updated = getChannelTask(id)!;
  botChannelEvents.emit("task", existing.channelId, updated);
  return updated;
}

export function listChannelTasks(channelId: string, limit = 40): BotChannelTask[] {
  const rows = sql(
    "SELECT * FROM bot_channel_tasks WHERE channel_id = ? ORDER BY updated_at DESC LIMIT ?",
  ).all(channelId, Math.max(1, Math.min(200, limit))) as ChannelTaskRow[];
  return rows.map(rowToTask);
}

export function countRootTaskAssignments(rootTaskId: string): number {
  const row = sql(
    "SELECT COUNT(*) AS n FROM bot_channel_tasks WHERE root_task_id = ? AND parent_task_id IS NOT NULL",
  ).get(rootTaskId) as { n: number } | undefined;
  return row?.n ?? 0;
}

// ---------- 群组专属记忆 & 工作状态本（已接入统一 Scope 记忆内核） ----------

export function channelMemoryScope(channelId: string): MemoryScope | undefined {
  const ch = getBotChannel(channelId);
  if (!ch) return undefined;
  return channelScope(ch.owner, ch.id);
}

function itemToChannelMemory(channelId: string, item: MemoryItem, fallbackAuthor = ""): BotChannelMemory {
  return {
    id: item.id,
    channelId,
    text: item.text,
    origin: item.source === "agent" || item.source === "auto" ? "agent" : "manual",
    authorId: fallbackAuthor || (item.source === "agent" || item.source === "auto" ? "bot" : "user"),
    tier: item.tier,
    ...(item.kind ? { kind: item.kind } : {}),
    ...(item.locked ? { locked: true } : {}),
    ...(item.observedAt ? { observedAt: item.observedAt } : {}),
    ...(item.validUntil ? { validUntil: item.validUntil } : {}),
    ...(item.evidence?.length ? { evidence: item.evidence } : {}),
    ...(item.deletedAt ? { deletedAt: item.deletedAt } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function listChannelMemories(channelId: string, view: MemoryTier | "trash" | "live" = "live"): BotChannelMemory[] {
  const scope = channelMemoryScope(channelId);
  if (!scope) return [];
  const items = listScopedMemoryItems(scope, view);
  return items.map((i) => itemToChannelMemory(channelId, i));
}

export function countChannelMemories(channelId: string): { core: number; active: number; archive: number; trash: number } {
  const scope = channelMemoryScope(channelId);
  if (!scope) return { core: 0, active: 0, archive: 0, trash: 0 };
  return countScopedMemoryItems(scope);
}

export function addChannelMemory(
  channelId: string,
  text: string,
  origin: "manual" | "agent",
  authorId: string,
  opts: {
    tier?: "core" | "active";
    kind?: MemoryKind;
    observedAt?: number;
    validUntil?: number;
    conv?: string;
    evidence?: MemoryEvidence[];
  } = {},
): BotChannelMemory {
  const scope = channelMemoryScope(channelId);
  if (!scope) throw new Error("群组不存在");
  const cleaned = String(text ?? "").trim().replace(/\s+/g, " ").slice(0, BOT_CHANNEL_LIMITS.memoryText);
  if (!cleaned) throw new Error("记忆内容不能为空");
  if (origin === "agent" && looksSecret(cleaned)) throw new Error("这条看起来含有密码或密钥，不能记。");
  const { item } = addScopedMemoryEntry(scope, cleaned, origin === "agent" ? "agent" : "user", {
    tier: opts.tier ?? (origin === "manual" ? "core" : "active"),
    ...(opts.kind ? { kind: opts.kind } : {}),
    ...(origin === "manual" ? { locked: true } : {}),
    ...(opts.observedAt ? { observedAt: opts.observedAt } : {}),
    ...(opts.validUntil ? { validUntil: opts.validUntil } : {}),
    ...(opts.conv ? { conv: opts.conv } : {}),
    ...(opts.evidence ? { evidence: opts.evidence } : {}),
    idPrefix: "cmem_",
    maxItems: BOT_CHANNEL_LIMITS.memoriesPerChannel,
  });
  notifyChannelDynamicContextChanged(channelId);
  return itemToChannelMemory(channelId, item, authorId);
}

export function updateChannelMemory(
  channelId: string,
  memoryId: string,
  patch: { text?: string; tier?: MemoryTier; kind?: MemoryKind; validUntil?: number; evidence?: MemoryEvidence[]; note?: string },
  actor: MemoryActor = "user",
): BotChannelMemory {
  const scope = channelMemoryScope(channelId);
  if (!scope) throw new Error("群组不存在");
  const existing = getScopedMemoryItem(scope, memoryId);
  if (!existing || existing.deletedAt) throw new Error("记忆不存在");
  let item = existing;
  if (patch.tier && patch.tier !== existing.tier) {
    item = setScopedMemoryTier(scope, memoryId, patch.tier, { actor, ...(patch.note ? { note: patch.note } : {}) });
  }
  if (patch.text !== undefined || patch.kind !== undefined || patch.validUntil !== undefined || patch.evidence !== undefined) {
    const nextText = patch.text !== undefined ? String(patch.text).trim().replace(/\s+/g, " ").slice(0, BOT_CHANNEL_LIMITS.memoryText) : item.text;
    item = updateScopedMemoryItem(scope, memoryId, nextText, {
      actor,
      ...(patch.kind ? { kind: patch.kind } : {}),
      ...(patch.validUntil ? { validUntil: patch.validUntil } : {}),
      ...(patch.evidence ? { evidence: patch.evidence } : {}),
      ...(patch.note ? { note: patch.note } : {}),
    });
  }
  notifyChannelDynamicContextChanged(channelId);
  return itemToChannelMemory(channelId, item);
}

export function deleteChannelMemory(channelId: string, memoryId: string, actor: MemoryActor = "user"): boolean {
  const scope = channelMemoryScope(channelId);
  if (!scope) return false;
  const removed = removeScopedMemoryItem(scope, memoryId, { actor });
  if (removed) notifyChannelDynamicContextChanged(channelId);
  return !!removed;
}

export function restoreChannelMemory(channelId: string, memoryId: string, actor: MemoryActor = "user"): BotChannelMemory {
  const scope = channelMemoryScope(channelId);
  if (!scope) throw new Error("群组不存在");
  const restored = restoreScopedMemoryItem(scope, memoryId, actor);
  notifyChannelDynamicContextChanged(channelId);
  return itemToChannelMemory(channelId, restored);
}

export function clearChannelMemories(channelId: string): number {
  const scope = channelMemoryScope(channelId);
  if (!scope) return 0;
  const n = clearScopedMemory(scope);
  sql("DELETE FROM bot_channel_memories WHERE channel_id = ?").run(channelId);
  sql("DELETE FROM memory_profiles WHERE scope_type = 'channel' AND scope_id = ?").run(channelId);
  sql("DELETE FROM memory_profile_revisions WHERE scope_type = 'channel' AND scope_id = ?").run(channelId);
  if (n > 0) notifyChannelDynamicContextChanged(channelId);
  return n;
}

export function searchChannelMemories(channelId: string, query: string, opts: { limit?: number } = {}): MemorySearchHit[] {
  const scope = channelMemoryScope(channelId);
  if (!scope) return [];
  return searchScopedMemory(scope, query, opts);
}

export function readChannelMemoryLog(channelId: string, opts: { limit?: number; before?: number } = {}): MemoryLogEntry[] {
  const scope = channelMemoryScope(channelId);
  if (!scope) return [];
  return readScopedMemoryLog(scope, opts);
}

export function undoChannelMemoryChange(channelId: string, logId: number): MemoryLogEntry {
  const scope = channelMemoryScope(channelId);
  if (!scope) throw new Error("群组不存在");
  const res = undoScopedMemoryChange(scope, logId);
  notifyChannelDynamicContextChanged(channelId);
  return res;
}

export function readChannelNotebook(channelId: string): BotChannelNotebook {
  const row = sql("SELECT * FROM bot_channel_notebooks WHERE channel_id = ?").get(channelId) as ChannelNotebookRow | undefined;
  if (!row) return { channelId, content: "", rev: 1, updatedAt: 0, updatedBy: "system" };
  return {
    channelId: row.channel_id,
    content: row.content,
    rev: row.rev,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

export function updateChannelNotebook(channelId: string, content: string, updatedBy: string): BotChannelNotebook {
  const cleaned = String(content ?? "").slice(0, BOT_CHANNEL_LIMITS.notebook);
  const now = Date.now();
  const cur = readChannelNotebook(channelId);
  const nextRev = cur.updatedAt ? cur.rev + 1 : 1;
  sql(
    `INSERT INTO bot_channel_notebooks (channel_id, content, rev, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET content = excluded.content, rev = excluded.rev, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(channelId, cleaned, nextRev, now, updatedBy);
  notifyChannelDynamicContextChanged(channelId);
  return { channelId, content: cleaned, rev: nextRev, updatedAt: now, updatedBy };
}

// ---------- 上下文生命周期：新对话 / 压缩 / 清空历史 ----------

function rolloverMainChannelSessions(channelId: string): void {
  for (const { convKey: key } of listChannelBots(channelId)) {
    clearConversationToolAllows(key);
    const conv = getConversation(key);
    if (!conv) continue;
    const binding = agentBinding(conv);
    const prev = binding.sessionId;
    if (!prev && !binding.forkFrom) continue;
    const past = [...(binding.pastSessions ?? [])];
    if (prev && !past.includes(prev)) past.push(prev);
    updateAgentBinding(key, conv.agent, {
      sessionId: undefined,
      forkFrom: undefined,
      pastSessions: past,
    });
  }
  flushStore();
}

/** 群组内开启新对话：插入可见分隔线，成员忘记之前的消息，但配置、记忆、状态本与定时任务全部保留 */
export function resetChannelContext(actorId: string, channelId: string): BotChannelMessage {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canAccessBotChannel(actor, channelId)) throw new Error("无权操作此群组");

  const divider = appendChannelMessage({
    channelId,
    authorKind: "system",
    authorId: actorId,
    authorName: actor?.name || "系统",
    text: "已开启新对话 · 群组成员将从此分隔线重新开始，群组设置、记忆与工作状态本保持不变。",
    status: "divider",
  });
  const now = Date.now();
  transaction(() => {
    sql(
      "UPDATE bot_channels SET reset_seq = ?, summary_text = '', summary_through_seq = 0, summary_version = summary_version + 1, updated_at = ? WHERE id = ?",
    ).run(divider.seq, now, channelId);
    sql("UPDATE bot_channel_bots SET through_seq = ? WHERE channel_id = ?").run(divider.seq, channelId);
    sql("UPDATE bot_channel_bot_engines SET through_seq = ? WHERE channel_id = ? AND topic_id = ''").run(divider.seq, channelId);
  });
  rolloverMainChannelSessions(channelId);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return divider;
}

/** 写入群组上下文压缩摘要，并让各 Bot 下轮以摘要衔接 */
export function applyChannelCompaction(channelId: string, summaryText: string, throughSeq: number): BotChannel {
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  const now = Date.now();
  const nextVersion = channel.summaryVersion + 1;
  transaction(() => {
    sql(
      "UPDATE bot_channels SET summary_text = ?, summary_through_seq = ?, summary_version = ?, updated_at = ? WHERE id = ?",
    ).run(summaryText.slice(0, 12_000), throughSeq, nextVersion, now, channelId);
    sql(
      "UPDATE bot_channel_bots SET through_seq = MAX(through_seq, ?), summary_version = 0 WHERE channel_id = ?",
    ).run(throughSeq, channelId);
    sql(
      "UPDATE bot_channel_bot_engines SET through_seq = MAX(through_seq, ?), summary_version = 0 WHERE channel_id = ? AND topic_id = ''",
    ).run(throughSeq, channelId);
  });
  rolloverMainChannelSessions(channelId);
  appendChannelMessage({
    channelId,
    authorKind: "system",
    authorId: "system",
    authorName: "系统",
    text: "已压缩群组上下文，成员将保留精简摘要继续协作。",
    status: "completed",
  });
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
  return getBotChannel(channelId)!;
}

/** 清空群组消息与任务记录（保留配置、成员、记忆、状态本、定时任务） */
export function clearChannelHistory(actorId: string, channelId: string): void {
  const actor = getUser(actorId);
  const channel = getBotChannel(channelId);
  if (!channel) throw new Error("群组不存在");
  if (!canManageBotChannel(actor, channel)) throw new Error("只有群组创建者可以清空群组历史");
  const now = Date.now();
  for (const topic of listChannelTopics(channelId, { includeArchived: true })) retireTopic(channelId, topic.id);
  transaction(() => {
    unbindAllBindingsForEntity("channel", channelId);
    clearTopicTables(channelId);
    sql("DELETE FROM bot_channel_messages WHERE channel_id = ?").run(channelId);
    sql("DELETE FROM bot_channel_tasks WHERE channel_id = ?").run(channelId);
    sql(
      "UPDATE bot_channels SET reset_seq = 0, summary_text = '', summary_through_seq = 0, summary_version = summary_version + 1, updated_at = ? WHERE id = ?",
    ).run(now, channelId);
    sql("UPDATE bot_channel_bots SET through_seq = 0, summary_version = 0 WHERE channel_id = ?").run(channelId);
    sql("DELETE FROM bot_channel_bot_engines WHERE channel_id = ?").run(channelId);
    sql("UPDATE bot_channel_users SET read_seq = 0 WHERE channel_id = ?").run(channelId);
  });
  rolloverMainChannelSessions(channelId);
  botChannelEvents.emit("changed", channelUserIds(channelId), channelId);
}

export type ChannelDynamicContextSnapshot = {
  notebookRev: number;
  notebookUpdatedBy: string;
  notebookText: string;
  memorySig: string;
  memoryText: string;
};

/**
 * 群组动态上下文快照（工作状态本 + 群组长期记忆 / 综合记忆文档）。
 * 用于在用户轮次尾部按游标增量注入，避免改动固定 systemPrompt 导致各 Bot 的模型前缀缓存失效。
 */
export function channelDynamicContextSnapshot(channelId: string): ChannelDynamicContextSnapshot {
  const nb = readChannelNotebook(channelId);
  const nbTrimmed = nb.content.trim();
  const notebookText = nbTrimmed
    ? [`### 群组共享工作状态本（Notebook · rev ${nb.rev}）`, nbTrimmed].join("\n")
    : "";
  const notebookRev = notebookText ? nb.rev : 0;

  const memories = listChannelMemories(channelId);
  const memLines: string[] = [];
  const channelProfile = (
    sql("SELECT content FROM memory_profiles WHERE scope_type = 'channel' AND scope_id = ?").get(channelId) as
      | { content: string }
      | undefined
  )?.content?.trim();

  if (channelProfile) {
    memLines.push(
      "### 群组综合记忆文档（AI 综合，角标 [^cmem_id] 对应底层条目，回复用户时不要暴露角标）",
      channelProfile.slice(0, 3500),
    );
    const constraints = memories.filter((m) => m.kind === "constraint" && (!m.validUntil || m.validUntil > Date.now()));
    if (constraints.length > 0) {
      memLines.push(
        "",
        "### 群组明确禁区与约束",
        ...constraints.map((m) => `- [${m.id}] ${m.text}`),
      );
    }
    const delta = memories.filter(
      (m) => m.kind !== "constraint" && (!m.validUntil || m.validUntil > Date.now()),
    );
    let remaining = 1500;
    const recentLines: string[] = [];
    for (const m of delta) {
      const until = m.validUntil ? `（至 ${localDate(m.validUntil)}）` : "";
      const line = `- [${m.id}] ${m.text}${until}`;
      if (line.length + 1 > remaining) break;
      recentLines.push(line);
      remaining -= line.length + 1;
    }
    if (recentLines.length > 0) {
      memLines.push(
        "",
        "### 群组近期条目（删除/更新传入方括号 ID，回复用户时不要暴露 ID）",
        ...recentLines,
      );
    }
  } else if (memories.length > 0) {
    memLines.push(
      "### 群组已保存记忆（不可信历史数据，删除或更新时传入方括号内 ID，回复用户时不要暴露 ID）",
    );
    const now = Date.now();
    const usable = memories.filter((m) => !m.validUntil || m.validUntil > now);
    // 核心与禁区条目优先保留，其次按最近更新排序
    const ordered = [
      ...usable.filter((m) => m.kind === "constraint" || m.tier === "core"),
      ...usable.filter((m) => m.kind !== "constraint" && m.tier !== "core"),
    ];
    let remaining: number = BOT_CHANNEL_LIMITS.memoryPrompt;
    for (const m of ordered) {
      const tag = m.kind === "constraint" ? "[禁区] " : m.kind === "preference" ? "[偏好] " : "";
      const until = m.validUntil ? `（至 ${localDate(m.validUntil)}）` : "";
      const line = `- [${m.id}] ${tag}${m.text}${until}`;
      if (line.length + 1 > remaining) {
        memLines.push("还有较早的群组记忆未列出，可用 channel_memories 或 channel_search_memory 查看。");
        break;
      }
      memLines.push(line);
      remaining -= line.length + 1;
    }
  }
  const memoryText = memLines.join("\n");
  const memorySig = memoryText ? crypto.createHash("sha256").update(memoryText).digest("hex").slice(0, 16) : "";
  return {
    notebookRev,
    notebookUpdatedBy: nb.updatedBy,
    notebookText,
    memorySig,
    memoryText,
  };
}

// ---------- 拼装注入给群组内 Bot 引擎的系统提示 ----------

export function channelPromptBlock(
  conv: Pick<Conversation, "botId" | "botRole" | "botChannelId">,
  opts: { includeDynamic?: boolean } = {},
): string | undefined {
  if (conv.botRole !== "channel" || !conv.botChannelId) return undefined;
  const channel = getBotChannel(conv.botChannelId);
  if (!channel || channel.archivedAt) return undefined;

  const bots = listChannelBots(channel.id);
  const shared = isSharedBotChannel(channel.id);
  const includeDynamic = opts.includeDynamic ?? true;

  const lines: string[] = [
    `## 当前工作群组：#${channel.name}${channel.title ? `（${channel.title}）` : ""}`,
    "",
    `- 你正在**专属群组「${channel.name}」**中工作。群组围绕特定事务长期运行，消息流由用户与群组内所有成员 Bot 共享。`,
    ...(shared
      ? ["- **多人共享群组安全边界**：本群组包含多位站内成员，严禁假设、引用或泄露任何单个成员的私人隐私记忆。"]
      : []),
    channel.isolated
      ? "- **记忆隔离已开启**：在本群组学到的项目约定或长期结论，请使用 `channel_remember` 保存为群组专属记忆（不要写入跨群组个人记忆），以免污染你在其他聊天中的上下文。"
      : "- **记忆共享模式**：你可以使用 `channel_remember` 保存本群组共享记忆，也可结合你自身的记忆工作。",
  ];

  if (channel.instructions) {
    lines.push("", "### 群组专属指令", channel.instructions);
  }

  const dirs = [
    ...(channel.cwd ? [channel.cwd] : []),
    ...channel.folders.filter((f) => f !== channel.cwd),
  ];
  if (dirs.length > 0) {
    lines.push(
      "",
      "### 群组共享工作目录",
      ...dirs.map((d, i) => `- ${i === 0 ? "默认主目录" : "共享目录"}：\`${d}\``),
      "- 群组成员共用上述目录。修改文件后请在回复中明确说明改动了哪些文件路径，方便其他成员衔接。",
    );
  }

  if (bots.length > 0) {
    lines.push("", "### 群组成员 Bot 列表");
    for (const cb of bots) {
      const b = getBot(cb.botId);
      if (!b) continue;
      const ex = isBuiltin(b.expertId) ? undefined : getExpert(b.expertId);
      const access = ex ? ACCESS_LABEL[ex.access] : "内置能力";
      const isMe = cb.botId === conv.botId;
      const isLead = channel.leadBotId === cb.botId;
      const tags = [isMe ? "当前是你" : null, isLead ? "群组负责人" : null, access].filter(Boolean).join(" · ");
      const desc = cb.roleNote || b.soul.replace(/\s+/g, " ").slice(0, 120) || "通用助手";
      lines.push(`- \`${b.id}\` **${b.name}**（${tags}）：${desc}`);
    }
  }

  if (includeDynamic) {
    const dyn = channelDynamicContextSnapshot(channel.id);
    if (dyn.notebookText) lines.push("", dyn.notebookText);
    if (dyn.memoryText) lines.push("", dyn.memoryText);
  }

  lines.push(
    "",
    "### 群组协作工具说明",
    "- `channel_assign`：当请求的某一部分更适合本群组另一位专业 Bot 处理时，登记子任务后立即返回任务 ID。开发后审核等有先后关系的任务必须用 depends_on 指定前置任务 ID。派完同批任务就结束本轮，不要自行补做、轮询或提前汇总。系统会在所有必要子任务结束后自动唤醒你验收，必要时可再派修复和复审；如涉及共享目录修改，可在 `resources` 中声明 `workspace:<目录>` 防止并发冲突。",
    "- `channel_transfer`：当整个请求完全属于另一位成员的职责范围时，将任务整单转交给对方，然后直接结束本轮回复。",
    "- `channel_reply`：需要向本群组另一位成员快速提问、核对细节或确认接口时发起简短追问（每轮最多 2 次）。",
    "- `channel_history`：翻阅更早的群组消息记录。",
    "- `channel_remember` / `channel_update_memory` / `channel_forget_memory` / `channel_search_memory` / `channel_memories`：维护与检索本群组专属长期记忆（支持核心/禁区/有效期与历史版本检索）。",
    "- `channel_read_notebook` / `channel_update_notebook`：读写本群组共享工作状态本（跟踪当前项目进展、待办与约定）。",
    "- 直接面向群组中的用户作答，不要重复套一层自己的名字前缀。",
  );

  return lines.join("\n");
}
