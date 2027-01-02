// Web 的 REST 接口。实时的东西（事件流、发消息、点授权）走 WebSocket，见 server.ts。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AGENT_IDS, accountBoundEngine, config, listWorkspaceDirs, resolveWorkspacePath, saveConfig, type AppConfig } from "../../core/config.js";
import { dataDir } from "../../home.js";
import { expandHomePath } from "../../core/paths.js";
import { buildScopedCatalog, cleanCustomCommands } from "../../core/command-catalog.js";
import { quickAskApi } from "./quick-ask.js";
import { hub } from "../../core/hub.js";
import { interactions } from "../../core/interactions.js";
import type { ApprovalDecision, Settlement } from "../../core/types.js";
import { canHandleInteraction } from "../../core/bot-channel-orchestrator.js";
import { approve, listApproved, listPending, revoke } from "../../core/pairing.js";
import { agentBinding, conversationLabels, ensureConversation, expertIdOf, getConversation, listConversations, projectDirOf, touchConversation, updateConversation } from "../../core/store.js";
import { GitError } from "../../core/git.js";
import { createWorktree, probeWorktree, removeWorktree, type CreateWorktreeOptions } from "../../core/worktree.js";
import { addScheduled, clearScheduled, removeScheduled } from "../../core/scheduled.js";
import { resolveUploadFile, saveBuffer, sniff, uploadKeyOf } from "../../core/uploads.js";
import { workspaceReplyPath } from "../../core/workspace-files.js";
import { mentions, resolveReplyFile } from "../../core/reply-files.js";
import { cleanServers, SELF_ID, selfName, shellInfo } from "../../core/servers.js";
import { ensureIdentity } from "../../core/instance-links.js";
import {
  createUser,
  getUser,
  canUseDeviceBrowser,
  canUseDeviceDesktop,
  canUseFiles,
  canUseGitRemote,
  isAdmin,
  legacyOwnerId,
  listUsers,
  ownedBy,
  removeUser,
  verifyLogin,
  verifyPassword,
  type Role,
  type User,
} from "../../core/users.js";
import {
  DEVICE_TOOL_IDS,
  getDeviceControlStatus,
  invalidateDeviceControlCache,
  purgeUserBrowserProfile,
  startDeviceToolInstall,
  uninstallDeviceTool,
  type DeviceToolId,
} from "../../core/device-control.js";
import type { AttachmentInfo, HistoryMessage, SavedAttachment } from "../../core/types.js";
import { transaction } from "../../core/db.js";
import { dailyUsage } from "../../core/usage.js";
import { localUsage } from "../../core/local-usage.js";
import { builtinAgentDefaults } from "../../core/builtin-agents.js";
import { appendDirOrder, getBotItemOrder, getDirOrder, getExpertOrder, getSidebarNav, setBotItemOrder, setDirOrder, setSidebarNav, storedTaskTimeZone } from "../../core/ui-prefs.js";
import {
  addMemoryItem,
  botScope,
  channelScope,
  clearMemory,
  countMemoryItems,
  countScopedMemoryItems,
  exportMemory,
  getMemoryItem,
  importMemory,
  listMemoryItems,
  listUnsynthesizedItems,
  localDate,
  MEMORY_LIMITS,
  normalizeKind,
  purgeMemoryItem,
  readMemory,
  readMemoryLog,
  removeMemoryItem,
  restoreMemoryItem,
  setMemoryOptions,
  setMemoryTier,
  undoMemoryChange,
  updateMemoryItem,
  userScope,
  type CurateSettings,
} from "../../core/memory.js";
import { getMemoryItemEvidence } from "../../core/memory-evidence.js";
import {
  applyProfileCorrection,
  clearMemoryProfile,
  listMemoryProfileRevisions,
  readMemoryProfile,
  restoreMemoryProfileRevision,
} from "../../core/memory-profile.js";
import { createLinkCode, listLinks, unlink, unlinkUser } from "../../core/feishu-links.js";
import { getWeixinAccount, patchWeixinAccount, removeWeixinAccount, weixinKey } from "../../core/weixin-accounts.js";
import { purgeConversationData, purgeUserData } from "../../core/personal.js";
import { countRecords, iterateRecords, purgeHistory, readMeta, searchHistory, searchStats, writeMeta } from "../../core/chat-history.js";
import { backupNow, backupStatus, resolveLocalBackupFile, syncBackupsNow } from "../../core/backup.js";
import { mergeBackupConfigPatch, parseBackupTarget, pruneBackupSyncState, publicBackupConfig } from "../../core/backup-config.js";
import { testBackupTarget } from "../../core/backup-remote.js";
import { countSummaries, deleteSummary, exportSummaries, listSummaries, purgeSummaries, readSummary, upsertSummary, type MemorySummary } from "../../core/memory-summaries.js";
import { consolidateNow, curateNow, pendingCount, pickDriver, synthesizeProfileNow } from "../../core/memory-curator.js";
import { listAllowlist, setAllowlist } from "../../agents/claude/permissions.js";
import { isPermissionLevel, type PermissionLevel } from "../../core/permission.js";
import { agentAvailability, agentHealth, invalidateHealth } from "../../agents/health.js";
import { loginState as workbuddyLoginState, logout as workbuddyLogout, startLogin as workbuddyLogin } from "../../agents/workbuddy/account.js";
import { WORKBUDDY_ENVIRONMENTS } from "../../agents/workbuddy/sdk.js";
import { listProviders as piProviders, removeCredential as piRemoveCredential, setApiKey as piSetApiKey } from "../../agents/pi/sdk.js";
import { CUSTOM_APIS as PI_CUSTOM_APIS, deleteCustom as piDeleteCustom, discoverModels as piDiscoverModels, listCustom as piListCustom, saveCustom as piSaveCustom } from "../../agents/pi/custom.js";
import { answerOAuth as piAnswerOAuth, cancelOAuth as piCancelOAuth, oauthState as piOAuthState, startOAuth as piStartOAuth } from "../../agents/pi/oauth.js";
import { deleteOmpProvider, discoverOmpModels, readOmpModelsConfig, saveOmpModelsYaml, saveOmpProvider } from "../../agents/omp/models-config.js";
import { getOmpInstallStatus, startOmpInstall } from "../../agents/omp/install.js";
import { beginCliUpdate, checkCliUpdate, cliStatus, cliUpdating, type CliEngine } from "../../agents/cli-updates.js";
import { beginPackage, checkPackages, engineIds, packageStatus, rollbackPackage, type PackageEngine } from "../../agents/engine-packages.js";
import { serverIdentity } from "../../core/server-identity.js";
import { syncDelta } from "./native-sync.js";
import { RUNNING_VERSION, beginUpgrade, serviceManager, installCodex, upgrade, upgradeStatus, useInstalledCodex, versionInfo } from "../../core/upgrade.js";
import { getSystemMetrics } from "../../core/system-metrics.js";
import { feishuBots } from "../feishu/index.js";
import { weixinStatus } from "../weixin/index.js";
import {
  clearStaleWeixinBotBinding,
  ensureWeixinConversation,
  resolveWeixinBoundBot,
  weixinBotChoices,
  weixinExpertChoices,
} from "../weixin/conversation.js";
import { botUnavailableReason, canAccessBotConv, ensureDefaultConvKeyForMember, getBotForUser, setBotDefaultEngine } from "../../core/bots.js";
import { cancelWeixinLogin, startWeixinLogin, submitWeixinVerifyCode, weixinLoginStatus } from "../weixin/login.js";
import { fromThisMachine, isLoopbackHost, lanAddresses, listening, rebind } from "./listen.js";
import { beginRegistration, initRegistration, pollRegistration, qrSvg } from "../feishu/register.js";
import { FeishuClient } from "../feishu/client.js";
import {
  bearerSession,
  createDeviceSession,
  listDevices,
  revokeDevice,
  rotateDeviceSession,
  checkSetupToken,
  clearAttempts,
  createSession,
  destroySession,
  listSessions as listWebSessions,
  needsSetup,
  revokeSession,
  revokeUserSessions,
  sessionUser,
  patchUser,
  setUserPassword,
  setupFirstAdmin,
  takeAttempt,
} from "./auth.js";
import { canSeeConv, pushOwnedBy, sessionVisibleTo } from "./access.js";
import { clampLimit, dirsOf, inDir, pageOf, parseCursor, recentPageOf, searchConvs } from "./conv-pages.js";
import { clientIp, cookies, HttpError, isHttps, readBody, readJsonBody, SECURITY_HEADERS, sendJson, setServerTiming } from "./http.js";
import { INSTANCE_LINK_V1, MEMO_SYNC_V1, MEMO_SYNC_V2, MEMORY_SYNC_V1, MEMORY_SYNC_V2, SERVICE_API_ROOT } from "../../core/service-paths.js";
import { linksAccountApi, linksServiceApi } from "./links-api.js";
import { syncApi } from "./memory-sync-api.js";
import { memoSyncApi } from "./memo-sync-api.js";
import { pushSessionId } from "./auth.js";
import { handleTasksApi } from "./tasks-api.js";
import { clearConversationToolAllows, listConversationToolAllows, revokeConversationToolAllow } from "../../core/approval-policy.js";
import { handleBotsApi, handleBotWebhook, listBotSummariesForUser } from "./bots-api.js";
import { handleBotChannelsApi, listChannelSummariesForUser } from "./bot-channels-api.js";
import { canAccessBotChannel, listBotChannelsForUser } from "../../core/bot-channels.js";
import { getBot, listBotsForUser } from "../../core/bots.js";
import { handleMemosApi } from "./memos-api.js";
import { handleLibraryApi } from "./library-api.js";
import { attachToConversation, canSeeFile, deleteConversationFiles, getLibraryFile } from "../../core/library.js";
import { handleSkillsApi } from "./skills-api.js";
import { handleExpertsApi } from "./experts-api.js";
import { completeMcpOAuthByState } from "../../core/mcp-oauth.js";
import { availableExperts, canUseExpert, expertWorkspacePath, getExpert, isBuiltin } from "../../core/experts.js";
import { botExpertSelection } from "../../core/feishu-experts.js";
import { expertBrief } from "./experts-api.js";
import { handleTerminalApi } from "./terminal.js";
import { canUseTerminal, createTerminal } from "../../core/terminals.js";
import { handleDesktopApi, remoteStatus } from "./desktop.js";
import { serveHtmlFile, serveReplyFile } from "./file-serve.js";
import { handleWorkspaceApi, switchDraftBranch } from "./workspace-api.js";
import {
  addRelaySubscription,
  addSubscription,
  listSubscriptions,
  pushToAll,
  removeSubscription,
  removeSessionSubscriptions,
  removeSubscriptionsOf,
  vapidKeyPair,
  vapidPublicKey,
} from "./push.js";

export const COOKIE = "aim_session";
const startedAt = Date.now();

// ---------- 上传 ----------

/** 上传后先存着，发消息时用 id 认领。一小时没人认领就作废 */
const uploads = new Map<string, { key: string; attachment: SavedAttachment; at: number }>();

/** 单条删除和项目批量删除共用清理规则，保留 agent 自己的文字记录。 */
function hideConversation(key: string): void {
  const conv = getConversation(key);
  updateConversation(key, { hidden: true });
  // 删对话：聊天记录索引和摘要真的删掉，不只是搜不到（agent 自己的文字记录还留着，它们不归这里管）
  if (conv) {
    try {
      purgeConversationData(conv);
    } catch (err) {
      console.warn(`[记忆] 清理 ${key} 的聊天记录失败:`, err);
    }
  }
  deleteConversationFiles(key);
  for (const [id, entry] of uploads) if (entry.key === key) uploads.delete(id);
  clearScheduled(key);
  hub.emitEvent(key, { type: "meta" });
}

/**
 * 认领上传的附件。有任何一个已失效（id 不认识、不属于这条会话、文件已被删 —— 比如
 * 另一个浏览器在这期间开了新会话、清掉了上传目录）就整条拒绝，让前端提示重新上传，
 * 而不是悄悄少发一个附件。
 */
export function takeUploads(key: string, ids: unknown): SavedAttachment[] {
  if (!Array.isArray(ids)) return [];
  const entries = ids.map((id) => (typeof id === "string" ? uploads.get(id) : undefined));
  const bad = entries.filter((e) => !e || e.key !== key || !fs.existsSync(e.attachment.path)).length;
  if (bad > 0) throw new HttpError(410, `有 ${bad} 个附件已失效（可能会话被重置过），请重新上传`);
  for (const id of ids) uploads.delete(id as string);
  return entries.map((e) => e!.attachment);
}

/** 已发送的附件重新领一个上传编号，让撤回的消息能带着原附件再次发送 */
function editableDraft(key: string, user: User, message: { text: string; attachments: AttachmentInfo[] }) {
  let missing = 0;
  const restored = message.attachments.flatMap((file) => {
    const resolved = resolveUploadFile(file.path);
    const sourceKey = resolved && uploadKeyOf(resolved);
    const source = sourceKey && getConversation(sourceKey);
    if (!resolved || !source || !canSeeConv(user, source)) {
      missing++;
      return [];
    }
    try {
      const head = Buffer.alloc(12);
      const fd = fs.openSync(resolved, "r");
      try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
      const attachment: SavedAttachment = { ...file, path: resolved, size: fs.statSync(resolved).size, mediaType: sniff(head)?.mediaType };
      const id = crypto.randomBytes(12).toString("hex");
      uploads.set(id, { key, attachment, at: Date.now() });
      return [{ id, name: file.name, kind: file.kind, size: attachment.size, path: resolved, ...(file.kind === "image" ? { url: `/api/file?path=${encodeURIComponent(resolved)}` } : {}) }];
    } catch {
      missing++;
      return [];
    }
  });
  return { text: message.text, uploads: restored, missing };
}

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of uploads) if (now - entry.at > 60 * 60 * 1000) uploads.delete(id);
}, 10 * 60 * 1000).unref();

/**
 * 附件文件。只有按文件头确认是常见图片的才 inline 显示（缩略图 / 大图要用），其余一律当下载，
 * 免得用户传上来的 HTML / SVG 在本站域名下被浏览器当网页执行
 */
const INLINE_IMAGE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function serveUpload(res: ServerResponse, user: User, requested: string, download: boolean): void {
  const file = requested ? resolveUploadFile(requested) : undefined;
  // 只能看自己会话里的附件。会话已经没了的，只有管理员能看
  const key = file ? uploadKeyOf(file) : undefined;
  const conv = key ? getConversation(key) : undefined;
  const allowed = key?.startsWith("channel:")
    ? canAccessBotChannel(user, key.slice("channel:".length))
    : conv
      ? canSeeConv(user, conv)
      : isAdmin(user);
  if (!file || !allowed) throw new HttpError(404, "文件不存在（可能会话重置时已清理）");
  const head = Buffer.alloc(12);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, head, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }
  const type = sniff(head)?.mediaType;
  const inline = !download && !!type && INLINE_IMAGE.has(type);
  const name = path.basename(file);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "Content-Type": inline ? type! : "application/octet-stream",
    "Content-Length": fs.statSync(file).size,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox",
    "Cache-Control": "private, max-age=3600",
  });
  fs.createReadStream(file).pipe(res);
}

// ---------- agent 回复里提到的文件 ----------

/** 每条会话 agent 回复的全文（从 agent 记录里读，比较慢）：缓存一会儿，一屏好几张图不用每张都读一遍 */
type HistorySnapshot = { seq: number; messages: WeakRef<HistoryMessage[]> };
const replyTextCache = new Map<string, { at: number; text: string; snapshot?: HistorySnapshot }>();
const replyTextInflight = new Map<string, Promise<string>>();

function cacheReplyText(key: string, messages: HistoryMessage[], snapshot?: HistorySnapshot): string {
  const text = messages.filter((m) => m.role === "assistant").map((m) => m.text).join("\n");
  replyTextCache.delete(key);
  replyTextCache.set(key, { at: Date.now(), text, snapshot });
  // 只留最近的几十条会话
  for (const k of replyTextCache.keys()) {
    if (replyTextCache.size <= 50) break;
    replyTextCache.delete(k);
  }
  return text;
}

function historyReplyText(key: string): Promise<string> {
  const existing = replyTextInflight.get(key);
  if (existing) return existing;
  const job = hub
    .history(key)
    .then((messages) => cacheReplyText(key, messages))
    .finally(() => {
      if (replyTextInflight.get(key) === job) replyTextInflight.delete(key);
    });
  replyTextInflight.set(key, job);
  return job;
}

// Cursor points to the first already delivered message. Appends keep it valid;
// rewinds or session switches that move the boundary require a fresh first page.
function historyCursor(messages: HistoryMessage[], index: number) {
  const m = messages[index];
  if (!m) return null;
  const digest = crypto.createHash("sha256").update(JSON.stringify([m.role, m.anchor, m.ts, m.question?.id, m.text])).digest("hex").slice(0, 24);
  return index + "." + digest;
}

function historyPage(messages: HistoryMessage[], end: number, limit: number) {
  const start = Math.max(0, end - limit);
  return { messages: messages.slice(start, end), before: start ? historyCursor(messages, start) : null };
}

/** 这条会话的 agent 回复里写没写过这个路径。缓存里没有、缓存又不是刚读的，就重读一次再说 */
async function replyMentions(key: string, requested: string): Promise<boolean> {
  if (mentions(hub.recentReplyText(key), requested)) return true;
  const cached = replyTextCache.get(key);
  if (cached && mentions(cached.text, requested)) return true;
  if (cached && Date.now() - cached.at < 3000) return false;
  return mentions(await historyReplyText(key), requested);
}

/**
 * 回复里的文件：stat=1 只回名字和大小；其余返回内容，支持 Range（视频拖进度、iOS 放视频都要它）。
 * 图片、PDF、音视频按类型 inline，别的一律当下载 —— HTML 之类不能在本站域名下被当网页打开
 */
// ---------- 飞书扫码创建应用 ----------

type Registration = {
  status: "pending" | "success" | "access_denied" | "expired" | "timeout" | "error";
  qrUrl: string;
  qrSvg: string;
  message?: string;
  botId?: string;
};
const registrations = new Map<string, Registration>();

async function startRegistration(name: string, agents: string[], selection?: ReturnType<typeof botExpertSelection>, boundBotId?: string): Promise<{ id: string } & Registration> {
  await initRegistration("feishu");
  const begin = await beginRegistration("feishu");
  const id = crypto.randomBytes(8).toString("hex");
  const reg: Registration = { status: "pending", qrUrl: begin.qrUrl, qrSvg: await qrSvg(begin.qrUrl) };
  registrations.set(id, reg);
  void pollRegistration({ deviceCode: begin.deviceCode, interval: begin.interval, expireIn: begin.expireIn })
    .then((outcome) => {
      if (outcome.status !== "success") {
        reg.status = outcome.status;
        if (outcome.status === "error") reg.message = outcome.message;
        return;
      }
      const cfg = structuredClone(config());
      const botId = `bot_${crypto.randomBytes(3).toString("hex")}`;
      const list = agents.filter((a) => (AGENT_IDS as readonly string[]).includes(a));
      cfg.feishu.bots.push({
        id: botId,
        name: name || "飞书机器人",
        enabled: true,
        appId: outcome.result.appId,
        appSecret: outcome.result.appSecret,
        domain: outcome.result.domain,
        allowFrom: outcome.result.openId ? [outcome.result.openId.toLowerCase()] : [],
        agents: list.length ? list : ["claude"],
        defaultAgent: list[0] ?? "claude",
        ...selection,
        ...(boundBotId ? { boundBotId } : {}),
      });
      saveConfig(cfg);
      reg.status = "success";
      reg.botId = botId;
    })
    .catch((err) => {
      reg.status = "error";
      reg.message = err instanceof Error ? err.message : String(err);
    });
  setTimeout(() => registrations.delete(id), 30 * 60 * 1000).unref();
  return { id, ...reg };
}

// ---------- 配置读写 ----------

const MASK = "••••••";

function maskSecret(secret: string): string {
  return secret ? `${MASK}${secret.slice(-4)}` : "";
}

function publicConfig(): unknown {
  const cfg = structuredClone(config()) as AppConfig & { web: { passwordHash?: string } };
  return {
    ...cfg,
    web: { ...cfg.web, passwordHash: undefined },
    feishu: { ...cfg.feishu, bots: cfg.feishu.bots.map((b) => ({ ...b, appSecret: maskSecret(b.appSecret) })) },
    // VNC 密码最多 8 位，不能像 appSecret 那样露出后 4 位
    remote: { ...cfg.remote, vncPassword: cfg.remote.vncPassword ? MASK : "" },
    backup: publicBackupConfig(cfg.backup),
  };
}

/** selfOrigin：发起保存的页面的地址（多服务器列表里不能加自己） */
function applyConfig(input: Partial<AppConfig>, userId: string, selfOrigin?: string): void {
  const current = config();
  const next = structuredClone(current);
  if (input.servers !== undefined) {
    try {
      next.servers = cleanServers(input.servers, current.servers, selfOrigin);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  }
  if (typeof input.workspaceRoot === "string" && input.workspaceRoot.trim()) next.workspaceRoot = input.workspaceRoot.trim();
  if (typeof input.approvalTimeoutMs === "number") next.approvalTimeoutMs = Math.max(60_000, input.approvalTimeoutMs);
  if (typeof input.sessionTtlMs === "number") next.sessionTtlMs = Math.max(0, input.sessionTtlMs);
  if (input.agents) {
    // 按 agent 逐个合并：只改了其中几项（比如没带 models）时，其余的保持原样
    for (const id of AGENT_IDS) {
      const patch = structuredClone(input.agents[id]) as Partial<AppConfig["agents"][typeof id]> | undefined;
      if (!patch) continue;
      if (patch.models !== undefined) {
        patch.models = Array.isArray(patch.models) ? [...new Set(patch.models.filter((m) => typeof m === "string" && m))] : [];
      }
      if (id === "workbuddy" && "environment" in patch && !(WORKBUDDY_ENVIRONMENTS as readonly unknown[]).includes(patch.environment)) {
        throw new HttpError(400, "WorkBuddy 站点只能是 WorkBuddy、CodeBuddy 国内版、国际版或 iOA");
      }
      if (id === "workbuddy" && "cliPath" in patch) {
        const cli = (patch as { cliPath?: unknown }).cliPath;
        if (typeof cli !== "string" || cli.length > 500) throw new HttpError(400, "CLI 路径要写绝对路径（支持 ~/），留空自动找");
        const expanded = expandHomePath(cli);
        if (expanded && !path.isAbsolute(expanded)) throw new HttpError(400, "CLI 路径要写绝对路径（支持 ~/），留空自动找");
        (patch as { cliPath: string }).cliPath = expanded;
      }
      if (id === "pi" && "defaultEffort" in patch && !["", "off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String((patch as { defaultEffort?: unknown }).defaultEffort))) {
        throw new HttpError(400, "Pi 的思考程度只能是 off / minimal / low / medium / high / xhigh / max");
      }
      if (id === "pi" && "defaultModel" in patch && (typeof patch.defaultModel !== "string" || patch.defaultModel.length > 300)) throw new HttpError(400, "默认模型不对");
      if (accountBoundEngine(id)) {
        const p = patch as Partial<AppConfig["agents"][typeof id]>;
        const owner = current.agents[id].owner;
        if (owner && owner !== userId) throw new HttpError(403, "只有绑定账号可以修改此引擎");
        if (p.enabled !== undefined && typeof p.enabled !== "boolean") throw new HttpError(400, "启用状态不对");
        if (p.path !== undefined && (typeof p.path !== "string" || p.path.length > 500)) throw new HttpError(400, "CLI 路径不对");
        for (const value of [p.defaultModel, p.defaultEffort]) {
          if (value !== undefined && (typeof value !== "string" || value.length > 300)) throw new HttpError(400, "模型设置不对");
        }
        p.owner = owner || (p.enabled ? userId : "");
      }
      if (id === "dsh") {
        const p = patch as Record<string, unknown>;
        for (const key of ["path", "home", "patch"] as const) {
          if (!(key in p)) continue;
          const v = p[key];
          if (typeof v !== "string" || v.length > 500) throw new HttpError(400, "路径不对");
          const t = expandHomePath(v);
          // dsh 可执行文件可以只写命令名（按 PATH 找），另外两个要么留空、要么绝对路径
          if (t && key !== "path" && !path.isAbsolute(t)) throw new HttpError(400, key === "home" ? "DSH_HOME 要写绝对路径（支持 ~/），留空用 ~/.dsh" : "patch 文件要写绝对路径（支持 ~/），留空不加");
          p[key] = key === "path" ? t || "dsh" : t;
        }
        if ("defaultEffort" in p && !["", "off", "low", "high", "max"].includes(String(p.defaultEffort))) throw new HttpError(400, "dsh 的思考程度只能是 off / low / high / max");
        if ("defaultModel" in p && (typeof p.defaultModel !== "string" || p.defaultModel.length > 300)) throw new HttpError(400, "默认模型不对");
      }
      if (id === "omp") {
        const p = patch as Record<string, unknown>;
        for (const key of ["path", "home", "config"] as const) {
          if (!(key in p)) continue;
          const v = p[key];
          if (typeof v !== "string" || v.length > 500) throw new HttpError(400, "路径不对");
          const t = expandHomePath(v);
          if (key === "path") {
            if (t && /[\\/]/.test(t) && !path.isAbsolute(t)) {
              throw new HttpError(400, "omp 可执行文件只能写命令名（如 omp）或绝对路径（支持 ~/）");
            }
            p[key] = t || "omp";
          } else {
            if (t && !path.isAbsolute(t)) {
              throw new HttpError(400, key === "home" ? "OMP 目录要写绝对路径（支持 ~/），留空用 ~/.omp/agent" : "配置覆盖文件要写绝对路径（支持 ~/），留空不加");
            }
            if (key === "home" && t && path.resolve(t) === path.resolve(dataDir, "pi")) {
              throw new HttpError(400, "OMP 目录不能与内置 pi 数据目录（data/pi）重合");
            }
            p[key] = t;
          }
        }
        if ("defaultEffort" in p && !["", "off", "auto", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(p.defaultEffort))) {
          throw new HttpError(400, "OMP 的思考程度只能是 off / auto / minimal / low / medium / high / xhigh / max");
        }
        if ("defaultModel" in p && (typeof p.defaultModel !== "string" || p.defaultModel.length > 300)) throw new HttpError(400, "默认模型不对");
      }
      Object.assign(next.agents[id], patch);
    }
  }
  if (input.web) {
    // 密码只能走专门的接口改
    // 监听地址、端口已经在 applyListen 里校验并换好了，这里只收形状对的
    const { passwordHash: _ignored, host, port, ...web } = input.web as AppConfig["web"];
    next.web = { ...next.web, ...web, passwordHash: current.web.passwordHash };
    if (typeof host === "string" && host.trim()) next.web.host = host.trim();
    if (Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535) next.web.port = Number(port);
    const q = Number(next.web.quotaRefreshMin);
    next.web.quotaRefreshMin = Number.isFinite(q) ? Math.max(0, Math.min(1440, Math.round(q))) : 10;
    next.web.quotaEnabled = next.web.quotaEnabled !== false;
  }
  if (input.remote) {
    const r = input.remote as Partial<AppConfig["remote"]>;
    if (typeof r.terminal === "boolean") next.remote.terminal = r.terminal;
    if (typeof r.desktop === "boolean") next.remote.desktop = r.desktop;
    const k = Number(r.keepAliveMin);
    if (r.keepAliveMin !== undefined && Number.isFinite(k)) next.remote.keepAliveMin = Math.max(1, Math.min(1440, Math.round(k)));
    if (r.desktopSource === "auto" || r.desktopSource === "vnc") next.remote.desktopSource = r.desktopSource;
    if (typeof r.display === "string") {
      const d = r.display.trim();
      if (d && !/^:\d{1,3}(\.\d)?$/.test(d)) throw new HttpError(400, "X 显示要写成 :0、:1 这样，留空自动找");
      next.remote.display = d;
    }
    if (typeof r.vncHost === "string" && r.vncHost.trim()) next.remote.vncHost = r.vncHost.trim();
    const port = Number(r.vncPort);
    if (r.vncPort !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535) next.remote.vncPort = port;
    if (typeof r.vncUsername === "string") next.remote.vncUsername = r.vncUsername.trim();
    // 回传的是打了码的旧值：不改
    if (typeof r.vncPassword === "string" && !r.vncPassword.startsWith(MASK)) next.remote.vncPassword = r.vncPassword;
  }
  if (input.deviceControl) {
    const dc = input.deviceControl as Partial<Record<DeviceToolId, Partial<AppConfig["deviceControl"]["browser"]>>>;
    let dcChanged = false;
    for (const id of DEVICE_TOOL_IDS) {
      const patch = dc[id];
      if (!patch || typeof patch !== "object") continue;
      if (typeof patch.enabled === "boolean") {
        next.deviceControl[id].enabled = patch.enabled;
        dcChanged = true;
      }
      if (typeof patch.ask === "boolean") {
        next.deviceControl[id].ask = patch.ask;
        dcChanged = true;
      }
      if (patch.path !== undefined) {
        if (typeof patch.path !== "string" || patch.path.length > 500 || /[\x00-\x1f\x7f]/.test(patch.path)) {
          throw new HttpError(400, "可执行文件路径格式不对");
        }
        const expanded = expandHomePath(patch.path);
        if (expanded && /[\\/]/.test(expanded) && !path.isAbsolute(expanded)) {
          throw new HttpError(400, "路径只能写命令名或绝对路径（支持 ~/），留空自动查找");
        }
        next.deviceControl[id].path = expanded;
        dcChanged = true;
      }
    }
    if (dcChanged) {
      invalidateDeviceControlCache();
    }
  }
  if (input.commands) {
    // 只收字符串数组，别的一律当没传
    const names = (v: unknown) =>
      Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length < 128))] : null;
    for (const id of AGENT_IDS) {
      const prefs = (input.commands as Record<string, { order?: unknown; hidden?: unknown; custom?: unknown } | undefined>)[id];
      if (!prefs) continue;
      let custom = next.commands[id].custom;
      if (prefs.custom !== undefined) {
        try {
          custom = cleanCustomCommands(prefs.custom, true);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
      next.commands[id] = {
        order: names(prefs.order) ?? next.commands[id].order,
        hidden: names(prefs.hidden) ?? next.commands[id].hidden,
        custom,
      };
    }
  }
  if (input.feishu) {
    if (typeof input.feishu.watchdogMs === "number") next.feishu.watchdogMs = input.feishu.watchdogMs;
    if (Array.isArray(input.feishu.bots)) {
      next.feishu.bots = input.feishu.bots.map((b) => {
        const old = current.feishu.bots.find((o) => o.id === b.id);
        // 前端拿到的是打码后的密钥，原样传回来表示「没改」
        const secret = !b.appSecret || b.appSecret.startsWith(MASK) ? (old?.appSecret ?? "") : b.appSecret;
        const boundBotId = typeof b.boundBotId === "string" && b.boundBotId.trim() ? b.boundBotId.trim() : undefined;
        if (boundBotId) {
          const targetBot = getBot(boundBotId);
          if (!targetBot || targetBot.archivedAt) throw new HttpError(400, "专属绑定的 Bot 不存在或已删除");
        }
        try {
          if (old?.experts && JSON.stringify([b.experts, b.defaultExpert]) === JSON.stringify([old.experts, old.defaultExpert])) {
            return { ...b, appSecret: secret, agents: old.agents, defaultAgent: old.defaultAgent, ...(boundBotId ? { boundBotId } : { boundBotId: undefined }) };
          }
          return { ...b, appSecret: secret, ...(b.experts === undefined ? {} : botExpertSelection(b.experts, b.defaultExpert)), ...(boundBotId ? { boundBotId } : { boundBotId: undefined }) };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      });
    }
  }
  saveConfig(next);
}

// ---------- 监听地址（局域网访问、端口） ----------

/** 设置页「网络访问」要显示的：这台机器的局域网地址、当前请求是不是从本机来的 */
function networkInfo(req: IncomingMessage) {
  return { lan: lanAddresses(), local: fromThisMachine(req.socket.remoteAddress), listening: listening() };
}

/**
 * 改了监听地址 / 端口：先真的换过去，成功了配置才保存（applyConfig 里只是照抄）。
 * 端口被占用之类的失败直接报给页面，旧地址照常工作。
 */
async function applyListen(req: IncomingMessage, web: Partial<AppConfig["web"]> | undefined): Promise<void> {
  if (!web || (web.host === undefined && web.port === undefined)) return;
  const current = config().web;
  const host = web.host === undefined ? current.host : String(web.host).trim();
  const port = web.port === undefined ? current.port : Number(web.port);
  if (!host) throw new HttpError(400, "监听地址不能为空");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, "端口要是 1 到 65535 之间的整数");
  if (host === current.host && port === current.port) return;
  // 从局域网里的另一台设备上关掉局域网访问：这个页面马上就连不上了，而且没法在这台设备上改回来
  if (isLoopbackHost(host) && !isLoopbackHost(current.host) && !fromThisMachine(req.socket.remoteAddress)) {
    throw new HttpError(400, "你现在是从局域网里的另一台设备访问的，关掉局域网访问后这个页面会立刻断开、也没法再改回来。请在运行 agent-loft 的这台机器上操作。");
  }
  if (config().web.enabled) {
    try {
      await rebind(host, port);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  }
}

// ---------- 鉴权 ----------

function setCookie(req: IncomingMessage, res: ServerResponse, token: string, maxAgeSec: number): void {
  const parts = [
    `${COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
    ...(isHttps(req) ? ["Secure"] : []),
  ];
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function authed(req: IncomingMessage): boolean {
  return !!currentUser(req);
}

/** 这个请求是哪个用户的（没登录 / 登录态失效返回 undefined） */
export function currentUser(req: IncomingMessage): User | undefined {
  return bearerSession(req)?.user ?? sessionUser(cookies(req)[COOKIE]);
}

function newSession(req: IncomingMessage, res: ServerResponse, userId: string): void {
  setCookie(req, res, createSession(userId, clientIp(req), String(req.headers["user-agent"] ?? "")), 30 * 24 * 3600);
}

/**
 * 只有管理员能用的接口：所有设置（Agent、飞书、配对、总是允许名单、网络、升级、重启）和用户管理。
 * 写在一处，方便核对。普通成员只能用自己的会话、通知、密码和登录设备。
 */
function adminOnly(p: string): boolean {
  return (
    p === "/api/config" ||
    p === "/api/device-control" ||
    p.startsWith("/api/device-control/") ||
    p === "/api/server/upgrade" ||
    p.startsWith("/api/engine-packages/") ||
    p === "/api/agents/codex/install" ||
    p === "/api/agents/omp/install" ||
    p === "/api/agents/omp/models-config" ||
    p.startsWith("/api/agents/omp/models-config/") ||
    p.startsWith("/api/agents/workbuddy/") ||
    p.startsWith("/api/agents/pi/") ||
    p.startsWith("/api/pairing") ||
    p.startsWith("/api/claude/") ||
    p.startsWith("/api/feishu/") ||
    p.startsWith("/api/system") ||
    p.startsWith("/api/users")
  );
}

function publicMe(user: Pick<User, "id" | "name" | "role" | "disabled" | "files" | "gitRemote" | "deviceBrowser" | "deviceDesktop">) {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    ...(canUseFiles(user) ? { files: true } : {}),
    ...(canUseGitRemote(user) ? { gitRemote: true } : {}),
    ...(canUseDeviceBrowser(user) ? { deviceBrowser: true } : {}),
    ...(canUseDeviceDesktop(user) ? { deviceDesktop: true } : {}),
  };
}

/** users.ts 抛的是给人看的错误，转成 400 */
function userOp<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }
}

// ---------- 记忆、飞书绑定 ----------

/** 飞书 open_id 只给人看个尾巴：认得出是哪个就够了 */
function maskOpenId(openId: string): string {
  return openId.length > 10 ? `${openId.slice(0, 3)}…${openId.slice(-6)}` : openId;
}

function feishuLinksOf(userId: string) {
  const bots = config().feishu.bots;
  return listLinks(userId).map((l) => ({
    botId: l.botId,
    botName: bots.find((b) => b.id === l.botId)?.name ?? "（已删除的机器人）",
    openId: l.openId,
    openIdShort: maskOpenId(l.openId),
    boundAt: l.boundAt,
  }));
}

/** 给设置页看的绑定情况：不带 token、令牌，微信号也只露一点 */
function weixinAccountView(userId: string) {
  const account = getWeixinAccount(userId);
  if (!account) return { linked: false };
  const { choices } = weixinExpertChoices(userId);
  const conv = getConversation(weixinKey(userId));
  let resolved = resolveWeixinBoundBot(userId);
  if (resolved.state === "stale") {
    clearStaleWeixinBotBinding(userId);
    resolved = { state: "none" };
  }
  const bots = weixinBotChoices(userId);
  return {
    linked: true,
    wechatShort: maskOpenId(account.ilinkUserId),
    boundAt: account.boundAt,
    lastInboundAt: account.lastInboundAt,
    status: weixinStatus(userId) ?? { state: "stopped", since: account.boundAt },
    expert: conv ? (conv.expert ?? conv.agent) : (choices[0]?.id ?? null),
    experts: choices.map(({ id, label }) => ({ id, label })),
    boundBotId: resolved.state === "ok" || resolved.state === "unavailable" ? resolved.bot.id : null,
    boundConvKey: resolved.state === "ok" || resolved.state === "unavailable" ? resolved.convKey : null,
    boundBotName: resolved.state === "ok" || resolved.state === "unavailable" ? resolved.bot.name : null,
    ...(resolved.state === "unavailable" ? { boundBotUnavailable: resolved.reason } : {}),
    bots,
  };
}

/**
 * 解除绑定后，那个人和机器人的私聊立刻不再是他的：交还给管理员的地盘，旧会话不带过去
 * （见 hub.reassignOwner）。不等他下次发消息 —— 万一他再也不发，那条对话就一直挂在他名下。
 */
function releaseFeishuChats(userId: string, botId?: string): void {
  for (const c of listConversations()) {
    if (c.channel !== "feishu" || c.owner !== userId || (botId && c.channelId !== botId)) continue;
    hub.reassignOwner(c.key, undefined);
  }
}

function memoryOp<T>(userId: string, fn: () => T, affectsAgents = true): T {
  try {
    const result = fn();
    // 用户在设置里改了记忆：他名下空闲的会话下次说话时换上新的（只改整理时机、用哪个模型的不用）
    if (affectsAgents) hub.memoryChanged(userId);
    return result;
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }
}

// ---------- 路由 ----------

function conversationOr404(key: string) {
  const conv = getConversation(key);
  if (!conv) throw new HttpError(404, "会话不存在");
  return conv;
}

/** 这条会话能用的 agent：飞书会话受机器人配置约束，Web 会话全部已启用的都行 */
export function allowedAgentsFor(key: string): string[] {
  const conv = getConversation(key);
  const enabled = hub.enabledAgents().map((d) => d.id);
  if (conv?.channel === "feishu") {
    const bot = config().feishu.bots.find((b) => b.id === conv.channelId);
    return bot ? bot.agents.filter((a) => enabled.includes(a)) : enabled;
  }
  return enabled;
}

// 一次性进程内自证探针：供桌面端验证某个远端 URL（如 CF Tunnel 域名）是否指向本机同一进程，不暴露持久化标识
const selfProbeNonces = new Map<string, number>();
const SELF_PROBE_TTL_MS = 30_000;
function pruneSelfProbes(now = Date.now()) {
  for (const [k, exp] of selfProbeNonces) if (exp <= now) selfProbeNonces.delete(k);
}
function issueSelfProbeNonce(): string {
  const now = Date.now();
  pruneSelfProbes(now);
  while (selfProbeNonces.size >= 16) {
    const oldest = selfProbeNonces.keys().next().value;
    if (oldest) selfProbeNonces.delete(oldest);
    else break;
  }
  const nonce = crypto.randomBytes(16).toString("hex");
  selfProbeNonces.set(nonce, now + SELF_PROBE_TTL_MS);
  return nonce;
}
function matchSelfProbeNonce(nonce: string): boolean {
  if (!/^[a-f0-9]{32}$/.test(nonce)) return false;
  const now = Date.now();
  pruneSelfProbes(now);
  const exp = selfProbeNonces.get(nonce);
  return typeof exp === "number" && exp > now;
}

export async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? "GET";
  const p = url.pathname;
  const ip = clientIp(req);
  if (/^\/api\/bot-(?:inbox|reminders|followups|delegations|profile)(?:\/|$)/.test(p)) throw new HttpError(404, "接口已移除");
  const hookMatch = /^\/api\/bot-hooks\/([^/]+)$/.exec(p);
  if (hookMatch && method === "POST") return handleBotWebhook(req, res, decodeURIComponent(hookMatch[1]!));
  if (p === SERVICE_API_ROOT || p.startsWith(SERVICE_API_ROOT + "/")) {
    if (p === INSTANCE_LINK_V1 + "/pair" || p === INSTANCE_LINK_V1 + "/ping" || p === MEMORY_SYNC_V1 + "/pair")
      return linksServiceApi(req, res, p);
    if (
      p === MEMORY_SYNC_V1 + "/push" ||
      p === MEMORY_SYNC_V1 + "/pull" ||
      p === MEMORY_SYNC_V2 + "/catalog" ||
      p === MEMORY_SYNC_V2 + "/push" ||
      p === MEMORY_SYNC_V2 + "/pull"
    )
      return syncApi(req, res, p);
    if (p === MEMO_SYNC_V1 + "/push" || p === MEMO_SYNC_V1 + "/pull" ||
        p === MEMO_SYNC_V2 + "/push" || p === MEMO_SYNC_V2 + "/pull" || p === MEMO_SYNC_V2 + "/catalog")
      return memoSyncApi(req, res, p);
    throw new HttpError(404, "服务接口不存在");
  }
  const user = currentUser(req);

  // ----- 无需登录 -----
  if (p === "/api/mcp/oauth/callback" && method === "GET") {
    const result = await completeMcpOAuthByState({
      state: url.searchParams.get("state"),
      code: url.searchParams.get("code"),
      error: url.searchParams.get("error"),
      errorDescription: url.searchParams.get("error_description"),
    });
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const nonce = crypto.randomBytes(16).toString("base64");
    const title = result.ok ? "授权成功" : "授权未完成";
    const heading = result.ok
      ? `已完成「${result.serverName ?? "MCP"}」授权`
      : result.serverName
        ? `「${result.serverName}」授权失败`
        : "OAuth 授权失败";
    const detail = result.ok
      ? "令牌已安全保存到 Agent Loft，你可以关闭此页面并返回应用。"
      : result.error ?? "请回到 Agent Loft 重新发起登录。";
    const payload = JSON.stringify({
      type: "agent-loft:mcp-oauth",
      ok: result.ok,
      serverId: result.serverId ?? "",
      error: result.error ?? "",
    }).replace(/</g, "\\u003c");
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${esc(title)} · Agent Loft</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f6f7f9; color: #181a1f; padding: 24px; box-sizing: border-box; }
  @media (prefers-color-scheme: dark) { body { background: #14161a; color: #eceff4; } .card { background: #1c1f26; border-color: #2c313c; } .sub { color: #9aa3b2; } }
  .card { width: min(440px, 100%); background: #fff; border: 1px solid #e4e7ec; border-radius: 16px; padding: 28px 24px; text-align: center; box-shadow: 0 8px 30px rgba(0,0,0,0.06); }
  .badge { width: 48px; height: 48px; margin: 0 auto 14px; border-radius: 999px; display: grid; place-items: center; font-size: 24px; font-weight: 600; background: ${result.ok ? "rgba(22,163,74,.14)" : "rgba(220,38,38,.14)"}; color: ${result.ok ? "#16a34a" : "#dc2626"}; }
  h1 { margin: 0 0 8px; font-size: 18px; line-height: 1.4; }
  .sub { margin: 0; font-size: 14px; line-height: 1.6; color: #5b6472; word-break: break-word; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">${result.ok ? "✓" : "!"}</div>
    <h1>${esc(heading)}</h1>
    <p class="sub">${esc(detail)}</p>
  </div>
  <script nonce="${nonce}">
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(${payload}, window.location.origin);
      }
      if (${result.ok ? "true" : "false"}) {
        setTimeout(function () { try { window.close(); } catch (_) {} }, 900);
      }
    } catch (_) {}
  </script>
</body>
</html>`;
    res.writeHead(result.ok ? 200 : 400, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
      "Content-Length": Buffer.byteLength(html),
    });
    res.end(html);
    return;
  }
  if (p === "/api/server/identity" && method === "GET") {
    const cfg = config().servers;
    sendJson(res, 200, { ...serverIdentity(), name: selfName(cfg), icon: cfg.selfIcon, version: RUNNING_VERSION, authModes: ["cookie", "device-token"] });
    return;
  }
  if (p === "/api/auth/device/login" && method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const name = typeof body?.deviceName === "string" ? body.deviceName.trim() : "";
    const platform = body?.platform;
    if (!name || name.length > 128 || typeof platform !== "string" || !["macos", "ios", "windows", "android", "linux"].includes(platform)) {
      throw new HttpError(400, "设备名或平台无效");
    }
    const left = takeAttempt(ip);
    if (left) throw new HttpError(429, `尝试次数太多，请 ${Math.ceil(left / 60000)} 分钟后再试`);
    const result = transaction(() => {
      const owner = verifyLogin(typeof body.name === "string" ? body.name : undefined, typeof body.password === "string" ? body.password : "");
      if (!owner) throw new HttpError(403, "用户名或密码不对");
      clearAttempts(ip);
      const pair = createDeviceSession(owner.id, name, platform, ip, req.headers["user-agent"] ?? "",
        typeof body.deviceId === "string" ? body.deviceId : undefined);
      return { ok: true, ...pair, user: publicMe(owner), serverIdentity: serverIdentity() };
    });
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, result);
    return;
  }
  if (p === "/api/auth/device/refresh" && method === "POST") {
    const body = await readJsonBody<{ refreshToken?: unknown }>(req);
    const pair = typeof body?.refreshToken === "string" && rotateDeviceSession(body.refreshToken);
    if (!pair) throw new HttpError(401, "刷新凭据无效，请重新登录");
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, { ok: true, ...pair });
    return;
  }
  if (p === "/api/server/self-probe" && method === "GET") {
    const nonce = url.searchParams.get("nonce") ?? "";
    sendJson(res, 200, { match: matchSelfProbeNonce(nonce) });
    return;
  }
  if (p === "/api/me" && method === "GET") {
    sendJson(res, 200, {
      authed: !!user,
      serverIdentity: serverIdentity(),
      needsSetup: needsSetup(),
      // 不止一个人能登录：登录页要填用户名
      multiUser: listUsers().filter((u) => !u.disabled && !u.botOnly).length > 1,
      ...(user ? { user: publicMe(user), instanceId: ensureIdentity(user.id) } : {}),
    });
    return;
  }
  if (p === "/api/setup" && method === "POST") {
    if (!needsSetup()) throw new HttpError(400, "已经设置过了，直接登录");
    const body = await readJsonBody<{ token?: string; name?: string; password?: string }>(req);
    const left = takeAttempt(ip);
    if (left) throw new HttpError(429, `尝试次数太多，请 ${Math.ceil(left / 60000)} 分钟后再试`);
    if (!checkSetupToken(String(body.token ?? ""))) {
      throw new HttpError(403, "设置码不对。它打印在 agent-loft 的启动日志里");
    }
    const user = userOp(() => setupFirstAdmin(String(body.name ?? ""), String(body.password ?? "")));
    clearAttempts(ip);
    newSession(req, res, user.id);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === "/api/login" && method === "POST") {
    const body = await readJsonBody<{ name?: string; password?: string }>(req);
    const left = takeAttempt(ip);
    if (left) throw new HttpError(429, `尝试次数太多，请 ${Math.ceil(left / 60000)} 分钟后再试`);
    transaction(() => {
      const user = verifyLogin(typeof body.name === "string" ? body.name : undefined, String(body.password ?? ""));
      if (!user) throw new HttpError(403, listUsers().filter((u) => !u.disabled && !u.botOnly).length > 1 ? "用户名或密码不对" : "密码不对");
      clearAttempts(ip);
      newSession(req, res, user.id);
    });
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === "/api/logout" && method === "POST") {
    const token = cookies(req)[COOKIE];
    if (user && token) {
      const body = await readJsonBody<{ localPushEndpoints?: unknown }>(req);
      removeSessionSubscriptions(user.id, pushSessionId(token), body?.localPushEndpoints);
    }
    destroySession(token);
    setCookie(req, res, "", 0);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (!user) throw new HttpError(401, "请先登录");
  if (adminOnly(p) && !isAdmin(user)) throw new HttpError(403, "只有管理员能做这个操作");
  if (p === "/api/account/links" || p.startsWith("/api/account/links/")) return linksAccountApi(req, res, p, user);
  if (p === "/api/account/memory/sync" || p.startsWith("/api/account/memory/sync/")) return syncApi(req,res,p,user.id);
  if (p === "/api/account/memos/sync" || p.startsWith("/api/account/memos/sync/")) return memoSyncApi(req, res, p, user.id);
  if (p === "/api/quick-ask" && method === "POST") return quickAskApi(req, res, user);
  if (p === "/api/bots" || p.startsWith("/api/bots/")) return handleBotsApi(req, res, url, user);
  if (p === "/api/channels" || p.startsWith("/api/channels/")) return handleBotChannelsApi(req, res, url, user);
  const admin = isAdmin(user);
  const visible = (c: Parameters<typeof canSeeConv>[1]) => canSeeConv(user, c);

  if (p === "/api/auth/devices" && method === "GET") {
    const target = url.searchParams.get("userId");
    if (!admin && target && target !== user.id) throw new HttpError(403, "无权访问其他用户的设备");
    sendJson(res, 200, { devices: listDevices(admin ? target || undefined : user.id, bearerSession(req)?.deviceId) });
    return;
  }
  const device = /^\/api\/auth\/devices\/([\w-]+)$/.exec(p);
  if (device && method === "DELETE") {
    if (!revokeDevice(device[1]!, admin ? undefined : user.id)) throw new HttpError(404, "设备不存在");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === "/api/auth/device/logout" && method === "POST") {
    const session = bearerSession(req);
    if (!session) throw new HttpError(401, "需要设备登录");
    revokeDevice(session.deviceId, user.id);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p.startsWith("/api/sync/") && method === "GET") {
    sendJson(res, 200, await syncDelta(url, user, () => currentUser(req)));
    return;
  }

  // ----- 桌面端目录同步与本机自证 -----
  if (p === "/api/servers/directory" && method === "GET") {
    const cfg = config().servers;
    const info = shellInfo(cfg, user);
    sendJson(res, 200, {
      self: {
        id: SELF_ID, name: selfName(cfg), icon: cfg.selfIcon, instanceId: ensureIdentity(user.id),
        serverId: serverIdentity().serverId, serverIdentity: serverIdentity(),
      },
      list: (info?.list ?? []).map(s => s.endpoints?.length ? s : {
        ...s, endpoints: [{ kind: "wan", url: s.url }],
      }),
    });
    return;
  }
  if (p === "/api/server/self-probe" && method === "POST") {
    sendJson(res, 200, { nonce: issueSelfProbeNonce() });
    return;
  }

  // ----- 附件预览 / 下载：只给上传目录里的文件 -----
  if (p === "/api/file" && method === "GET") {
    serveUpload(res, user, url.searchParams.get("path") ?? "", url.searchParams.get("download") === "1");
    return;
  }

  // ----- 总览 -----
  if (p === "/api/bootstrap" && method === "GET") {
    // 会话只给侧栏第一屏要的（见 conv-pages.ts）：「最近」的前 recent 条、展开着的目录各自的前几棵树，
    // 每个 IM 分组最近的一条（微信另含当前会话），再加上正在跑的、等你处理的。其余展开后分页拉取。
    const startedAt = performance.now();
    const all = hub.list(visible).filter((c) => !c.hidden);
    const pending = interactions.listPending().filter((i) => visible(getConversation(i.convKey)) && canHandleInteraction(user.id, i));
    const recent = recentPageOf(all, null, clampLimit(url.searchParams.get("recent"), 5));
    let open: [string, number][] = [];
    try {
      const raw: unknown = JSON.parse(url.searchParams.get("open") ?? "[]");
      if (Array.isArray(raw)) {
        open = raw
          .slice(0, 50)
          .filter((x): x is [string, unknown] => Array.isArray(x) && typeof x[0] === "string")
          .map(([dir, n]) => [dir, clampLimit(n, 5)]);
      }
    } catch {
      // 参数坏了就当没有展开的目录
    }
    const dirPages = new Map(open.map(([dir, n]) => [dir, pageOf(all.filter(inDir(dir)), null, n)]));
    const byKey = new Map(all.map((c) => [c.key, c]));
    const keep = new Map(recent.conversations.map((c) => [c.key, c]));
    for (const page of dirPages.values()) for (const c of page.conversations) keep.set(c.key, c);
    const asking = new Set(pending.map((i) => i.convKey));
    const bots = new Set<string>();
    const weixinUsers = new Set<string>();
    for (const c of all) {
      // all 已按活跃时间从新到旧：每个机器人遇到的第一条就是它最近的
      if (c.channel === "feishu" && !bots.has(c.channelId)) {
        bots.add(c.channelId);
        keep.set(c.key, c);
      }
      if (c.channel === "weixin" && !weixinUsers.has(c.channelId)) {
        weixinUsers.add(c.channelId);
        keep.set(c.key, c);
        const active = byKey.get(weixinKey(c.channelId));
        if (active) keep.set(active.key, active);
      }
      if (c.busy || asking.has(c.key)) keep.set(c.key, c);
    }
    // 正开着的会话（可能是后面几页里的，重连时页面上还显示着它）
    const current = byKey.get(url.searchParams.get("current") ?? "");
    if (current) keep.set(current.key, current);
    // 分叉来源：提示里要写它的标题
    for (const c of [...keep.values()]) {
      const parent = c.forkOf ? byKey.get(c.forkOf) : undefined;
      if (parent) keep.set(parent.key, parent);
    }
    const personalBots = listBotSummariesForUser(user.id);
    const botChannels = listChannelSummariesForUser(user.id);
    for (const pb of personalBots) {
      for (const k of [pb.mainConvKey, pb.dmConvKey, ...pb.threads.map((t) => t.key)]) {
        if (k && byKey.has(k)) keep.set(k, byKey.get(k)!);
      }
    }
    const titlesAt = performance.now();
    const conversations = await hub.backfillFeishuTitles([...keep.values()]);
    setServerTiming(res, { titles: performance.now() - titlesAt, total: performance.now() - startedAt });
    sendJson(res, 200, {
      agents: [...AGENT_IDS].map((id) => {
        const d = hub.driver(id);
        return {
          id,
          label: d?.label ?? id,
          autoCwd: expertWorkspacePath(id, d?.label ?? id),
          enabled: hub.enabledAgents().some((e) => e.id === id),
          allowed: canUseExpert(user.id, id),
          capabilities: d?.capabilities ?? {},
          // 输入框模型列表里显示哪些，空 = 全部
          models: config().agents[id].models.filter((m) => typeof m === "string"),
          // 没装 / 没登录：新对话里不出现（null = 还没查过，当作能用）
          ...(agentAvailability(id) ?? {}),
        };
      }),
      // 飞书机器人是管理员配的，飞书会话也只给管理员看
      bots: admin ? config().feishu.bots.map((b) => ({ id: b.id, name: b.name, agents: b.agents, enabled: b.enabled })) : [],
      // 个人与共享常驻 Bot（侧栏「Bot」固定分区）
      personalBots,
      // Bot 群组（侧栏「群组」固定分区）
      botChannels,
      // 自己的和共享的专家（新对话、定时任务里选）。内置的 Claude Code / Codex 就是上面的 agents
      experts: availableExperts(user.id).map(expertBrief),
      expertOrder: getExpertOrder(user.id),
      workspaceRoot: config().workspaceRoot,
      quotaRefreshMin: config().web.quotaRefreshMin,
      quotaEnabled: config().web.quotaEnabled,
      conversations,
      resultReads: Object.fromEntries(all.flatMap(({ key }) => {
        const at = getConversation(key)?.resultReadAt?.[user.id];
        return at ? [[key, at]] : [];
      })),
      sidebar: {
        recent: { next: recent.next },
        // 展开着的目录带上翻页游标（没带 next 的目录前端还没拉过）
        dirs: dirsOf(all).map((d) => (dirPages.has(d.dir) ? { ...d, next: dirPages.get(d.dir)!.next } : d)),
      },
      // 项目和飞书分组的混合顺序，跟着账号走；沿用目录排序字段兼容旧数据
      botItemOrder: getBotItemOrder(user.id),
      dirOrder: getDirOrder(user.id) ?? null,
      sidebarNav: getSidebarNav(user.id),
      taskTimeZone: storedTaskTimeZone(user.id) ?? null,
      // 新对话没选级别时按哪一级（设置 → Agent），按引擎
      defaultPermission: Object.fromEntries(Object.entries(builtinAgentDefaults(user.id)).map(([engine, d]) => [engine, d.permission])),
      pending,
      user: publicMe(user),
      serverIdentity: serverIdentity(),
      remote: remoteStatus(user),
      // 左上角切换服务器：没加别的服务器是 null
      servers: shellInfo(config().servers, user),
      serverTime: Date.now(),
    });
    return;
  }

  // ----- 侧栏分组顺序：order 整份换掉，append 只把新分组接在最后 -----
  if (p === "/api/ui/dir-order" && method === "PUT") {
    const body = await readJsonBody<{ order?: unknown; append?: unknown }>(req);
    const order = body.order !== undefined ? setDirOrder(user.id, body.order) : appendDirOrder(user.id, body.append);
    sendJson(res, 200, { order });
    return;
  }

  if (p === "/api/ui/bot-item-order" && method === "PUT") {
    const { order } = await readJsonBody<{ order?: unknown }>(req);
    if (!Array.isArray(order) || order.length > 2000 || order.some((id) => typeof id !== "string" || id.length > 200 || !/^(bot|channel):.+$/.test(id))) {
      throw new HttpError(400, "排序必须是 Bot 和群组的 ID 列表");
    }
    sendJson(res, 200, { order: setBotItemOrder(user.id, order) });
    return;
  }

  if (p === "/api/ui/sidebar-nav" && method === "PUT") {
    const body = await readJsonBody<{ items?: unknown }>(req);
    if (!Array.isArray(body.items)) throw new HttpError(400, "菜单配置必须是列表");
    sendJson(res, 200, { items: setSidebarNav(user.id, body.items) });
    return;
  }

  // ----- 系统通知（Web Push） -----
  if (p === "/api/push/subscribe" && !cookies(req)[COOKIE]) {
    throw new HttpError(401, "Web Push 需要网页登录");
  }
  const pushPurpose = (value: unknown) => {
    if (value != null && value !== "workbench") throw new HttpError(400, "无效的通知入口");
    return "workbench" as const;
  };
  if (p === "/api/push" && method === "GET") {
    const session = cookies(req)[COOKIE];
    const subscriptions = listSubscriptions(pushOwnedBy(user.id), session ? pushSessionId(session) : undefined, pushPurpose(url.searchParams.get("purpose")));
    sendJson(res, 200, { publicKey: vapidPublicKey(), subscriptions });
    return;
  }
  if (p === "/api/push/subscribe" && method === "POST") {
    const body = await readJsonBody<{ subscription?: unknown; purpose?: unknown }>(req);
    if (body.purpose == null) {
      // An open pre-Bot workbench tab sends its root page as a same-origin referrer.
      // Do not accept an ambiguous registration from a stale client.
      const referrer = req.headers.referer;
      const page = referrer && URL.canParse(referrer) ? new URL(referrer) : null;
      if (page?.pathname !== "/" || (req.headers["sec-fetch-site"] !== "same-origin" && page.host !== req.headers.host)) {
        throw new HttpError(400, "请刷新页面后重新开启通知。");
      }
    }
    const purpose = pushPurpose(body.purpose);
    try {
      const record = addSubscription(body.subscription, String(req.headers["user-agent"] ?? ""), user.id, pushSessionId(cookies(req)[COOKIE]!), purpose);
      sendJson(res, 200, { ok: true, label: record.label });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  // 多服务器（core/servers.ts）：外壳把这个浏览器的订阅连同签名密钥转给嵌着的各台（web/lib/shell.js），
  // 各台直接推到手机上，不经过外壳。密钥只在加了别的服务器时给
  if (p === "/api/push/relay-key" && method === "GET") {
    if (!shellInfo(config().servers, user)) throw new HttpError(404, "没有可用的其他服务器");
    sendJson(res, 200, vapidKeyPair());
    return;
  }
  if (p === "/api/push/relay" && method === "POST") {
    const body = await readJsonBody<{ subscription?: unknown; vapid?: unknown; via?: unknown }>(req);
    try {
      const record = addRelaySubscription(body, String(req.headers["user-agent"] ?? ""), user.id, config().servers.embedders);
      sendJson(res, 200, { ok: true, label: record.label });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (p === "/api/push/unsubscribe" && method === "POST") {
    const body = await readJsonBody<{ endpoint?: string; purpose?: unknown }>(req);
    const purpose = pushPurpose(body.purpose);
    const mine = pushOwnedBy(user.id);
    const endpoint = String(body.endpoint ?? "");
    const ok = removeSubscription(endpoint, mine, purpose);
    const retained = listSubscriptions(mine, undefined, "bot").some(s => s.endpoint === endpoint);
    sendJson(res, 200, { ok, retained });
    return;
  }
  if (p === "/api/push/test" && method === "POST") {
    const sent = await pushToAll(
      { title: "Agent Loft", body: "测试通知：能看到这条，说明通知已经通了。", tag: "test", url: "/" },
      pushOwnedBy(user.id),
    );
    if (sent === 0) throw new HttpError(502, "没有推送成功：还没有设备开启通知，或推送服务拒绝了（看服务日志）");
    sendJson(res, 200, { sent });
    return;
  }

  // ----- 定时任务 -----
  if (p.startsWith("/api/tasks") && (await handleTasksApi(req, res, p, user))) return;
  if (p.startsWith("/api/memos/")) return handleMemosApi(req, res, url, user, () => currentUser(req));
  if (p.startsWith("/api/library") && (await handleLibraryApi(req, res, p, user))) return;
  if (p.startsWith("/api/skills") && (await handleSkillsApi(req, res, url, user))) return;
  if ((p === "/api/agents/defaults" || p.startsWith("/api/experts") || p.startsWith("/api/mcp")) && (await handleExpertsApi(req, res, p, user))) return;
  if (p.startsWith("/api/terminals") && (await handleTerminalApi(req, res, p, user))) return;
  if ((p === "/api/remote" || p.startsWith("/api/desktop/")) && (await handleDesktopApi(req, res, p, user))) return;

  // ----- 工作区目录 -----
  if (p === "/api/dirs/git-switch" && method === "POST") return switchDraftBranch(req, res, user);
  if (p === "/api/dirs/git" && method === "GET") {
    if (!canUseFiles(user)) {
      sendJson(res, 200, { eligible: false });
      return;
    }
    const raw = url.searchParams.get("path") ?? "";
    const resolved = resolveWorkspacePath(raw || ".");
    if (!resolved) {
      sendJson(res, 200, { eligible: false, reason: `目录不存在，或不在 ${config().workspaceRoot} 之内` });
      return;
    }
    sendJson(res, 200, await probeWorktree(resolved));
    return;
  }
  if (p === "/api/dirs" && method === "GET") {
    const listing = listWorkspaceDirs(url.searchParams.get("path") ?? "");
    if (!listing) throw new HttpError(404, `目录不存在，或不在 ${config().workspaceRoot} 之内`);
    sendJson(res, 200, listing);
    return;
  }
  if (p === "/api/dirs" && method === "POST") {
    const body = await readJsonBody<{ path?: unknown; name?: unknown }>(req);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name === "." || name === ".." || /[\\/\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name) > 255) {
      throw new HttpError(400, "请输入有效的文件夹名称，不能包含斜杠或控制字符");
    }
    if (body.path !== undefined && typeof body.path !== "string") throw new HttpError(400, "目录路径必须是文字");
    const parent = resolveWorkspacePath(typeof body.path === "string" && body.path ? body.path : ".");
    if (!parent) throw new HttpError(404, `目录不存在，或不在 ${config().workspaceRoot} 之内`);
    const target = path.join(parent, name);
    try {
      fs.mkdirSync(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw new HttpError(409, "同名文件或文件夹已存在");
      if (code === "EACCES" || code === "EPERM") throw new HttpError(403, "没有权限在此目录新建文件夹");
      throw new HttpError(400, "无法新建文件夹，请检查名称和所在目录");
    }
    sendJson(res, 201, { path: target });
    return;
  }
  if (p === "/api/dirs" && method === "DELETE") {
    const body = await readJsonBody<{ path?: unknown }>(req);
    if (typeof body.path !== "string" || !body.path.trim()) throw new HttpError(400, "请指定要删除的项目目录");
    const target = resolveWorkspacePath(body.path);
    if (!target) throw new HttpError(404, "目录不存在，或不在工作区之内");
    if (target === path.resolve(config().workspaceRoot)) throw new HttpError(403, "不能删除工作区根目录");
    // 不把「删除链接」变成删除它指向的整个项目；工作区根目录本身可以是链接。
    if (target !== path.resolve(config().workspaceRoot, body.path)) throw new HttpError(400, "请从实际项目目录删除，不能通过符号链接删除项目");
    const within = (dir: string) => dir === target || dir.startsWith(target + path.sep);
    const affected = () => listConversations().filter((c) => {
      const cwd = resolveWorkspacePath(c.cwd) ?? c.cwd;
      const proj = resolveWorkspacePath(projectDirOf(c)) ?? projectDirOf(c);
      const repo = c.worktree?.repoRoot ? (resolveWorkspacePath(c.worktree.repoRoot) ?? c.worktree.repoRoot) : "";
      return within(cwd) || within(proj) || (repo !== "" && within(repo));
    });
    const convs = affected();
    if (convs.some((c) => !visible(c))) throw new HttpError(403, "此目录下有其他用户的会话，不能删除项目");
    const realTarget = fs.realpathSync(target);
    const identity = fs.statSync(target);
    const keys = convs.map((c) => c.key);
    const keySet = new Set(keys);
    const activity = new Map(convs.map((c) => [c.key, c.activeAt]));
    await Promise.all(convs.map((c) => hub.drop(c.key, "项目已删除")));
    // 等待运行中的会话退出后，再核对目录和会话，避免删除等待期间新建的会话。
    const current = affected();
    const changed = current.length !== convs.length || current.some((c) =>
      !keySet.has(c.key) || !visible(c) || c.activeAt !== activity.get(c.key) || hub.liveSessionId(c.key) !== undefined,
    );
    if (resolveWorkspacePath(body.path) !== target || fs.realpathSync(target) !== realTarget || changed) {
      throw new HttpError(409, "项目内容已变化，请重新确认后删除");
    }
    const now = fs.statSync(target);
    if (identity.dev !== now.dev || identity.ino !== now.ino) {
      throw new HttpError(409, "项目内容已变化，请重新确认后删除");
    }
    for (const c of convs) {
      if (c.worktree) {
        const wt = c.worktree;
        updateConversation(c.key, { cwd: wt.projectCwd, worktree: undefined });
        await removeWorktree(wt, { force: true, deleteBranch: false }).catch(() => {});
      }
    }
    try {
      fs.rmSync(target, { recursive: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new HttpError(code === "EACCES" || code === "EPERM" ? 403 : 400, "无法删除项目文件夹，请检查目录权限后重试");
    }
    for (const c of convs) hideConversation(c.key);
    const dirOrder = setDirOrder(user.id, (getDirOrder(user.id) ?? []).filter((dir) => !within(dir)));
    hub.emit("project-deleted", { owner: user.id, path: target, keys });
    sendJson(res, 200, { path: target, keys, dirOrder });
    return;
  }

  // ----- 会话 -----
  // 侧栏按页拉：recent 逐条分页，dir / bot / weixin 按树分页。
  if (p === "/api/conversations/page" && method === "GET") {
    const all = hub.list(visible).filter((c) => !c.hidden);
    const scope = url.searchParams.get("scope");
    if (scope === "weixin") {
      const owner = url.searchParams.get("user") ?? user.id;
      const list = all.filter((c) => c.channel === "weixin" && c.channelId === owner);
      const before = parseCursor(url.searchParams.get("at"), url.searchParams.get("key"));
      sendJson(res, 200, pageOf(list, before, clampLimit(url.searchParams.get("limit"), 5)));
      return;
    }
    if (scope === "bot") {
      const bot = url.searchParams.get("bot") ?? "";
      const list = all.filter((c) => c.channel === "feishu" && c.channelId === bot);
      const before = parseCursor(url.searchParams.get("at"), url.searchParams.get("key"));
      const page = pageOf(list, before, clampLimit(url.searchParams.get("limit"), 5));
      page.conversations = await hub.backfillFeishuTitles(page.conversations);
      sendJson(res, 200, page);
      return;
    }
    if (scope !== "recent" && scope !== "dir") throw new HttpError(400, "scope 只能是 recent / dir / bot / weixin");
    const list = scope === "recent" ? all : all.filter(inDir(url.searchParams.get("dir") ?? ""));
    const before = parseCursor(url.searchParams.get("at"), url.searchParams.get("key"));
    const paginate = scope === "recent" ? recentPageOf : pageOf;
    sendJson(res, 200, paginate(list, before, clampLimit(url.searchParams.get("limit"), scope === "recent" ? 5 : 10)));
    return;
  }
  // 搜索会话（侧栏「搜索」弹窗）：标题、目录名，再搜聊天内容（聊天记录索引，见 chat-history.ts）。
  // expert：只看这个专家的对话（内置的就是 claude / codex）
  if (p === "/api/conversations/search" && method === "GET") {
    const q = (url.searchParams.get("q") ?? "").slice(0, 200);
    const expert = url.searchParams.get("expert");
    const all = hub
      .list(visible)
      .filter(
        (c) =>
          !c.hidden &&
          c.botRole !== "delegation" &&
          c.botRole !== "analysis" &&
          c.botRole !== "channel" &&
          (!expert || c.expert.id === expert),
      );
    const keys = new Set(all.map((c) => c.key));
    let content: { key: string; text: string }[] = [];
    if (q.trim()) {
      try {
        // 一条对话可能命中很多句，多要一些，保证别的对话也排得上
        content = searchHistory(user.id, q, { limit: 300, skip: (k) => !keys.has(k) }).map((hit) => {
          const lower = q.trim().toLowerCase();
          const text = [hit.user, hit.assistant].find((t) => t?.toLowerCase().includes(lower)) ?? hit.user ?? hit.assistant ?? "";
          return { key: hit.key, text };
        });
      } catch {
        // 没有索引、读不了：只按标题搜
      }
    }
    sendJson(res, 200, { results: searchConvs(all, q, content) });
    return;
  }
  if (p === "/api/conversations" && method === "GET") {
    sendJson(res, 200, hub.list(visible));
    return;
  }
  if (p === "/api/interactions/batch" && method === "POST") {
    const body = await readJsonBody<{ op?: string; ids?: unknown; decision?: string }>(req);
    if (body.op !== "decide-batch") throw new HttpError(400, "不支持的操作");
    const rawIds = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
    const ids = [...new Set(rawIds)].slice(0, 50);
    if (ids.length === 0) throw new HttpError(400, "缺少待处理的请求");
    const decision = String(body.decision ?? "") as ApprovalDecision;
    if (decision === "allow-always") throw new HttpError(400, "批量授权不支持「总是允许」");
    for (const id of ids) {
      const target = interactions.get(id);
      const conv = target ? getConversation(target.convKey) : undefined;
      if (!target || !visible(conv) || !canHandleInteraction(user.id, target)) {
        throw new HttpError(404, "包含已失效或无权处理的请求");
      }
    }
    const settled = interactions.decideBatch(ids, decision, "已在 Web 处理", user.id);
    if (settled.length === 0) {
      const firstSettled = interactions.get(ids[0]!)?.settled;
      throw new HttpError(409, firstSettled ? `已经处理过了（${firstSettled.by}）` : "请求已失效或不允许批量放行");
    }
    sendJson(res, 200, { ok: true, count: settled.length });
    return;
  }
  const ixOpMatch = /^\/api\/interactions\/([^/]+)\/op$/.exec(p);
  if (ixOpMatch && method === "POST") {
    const id = decodeURIComponent(ixOpMatch[1]!);
    const body = await readJsonBody<{ op?: string; decision?: string; q?: number; o?: number; v?: boolean; text?: string }>(req);
    const target = interactions.get(id);
    const conv = target ? getConversation(target.convKey) : undefined;
    if (!target || !visible(conv) || !canHandleInteraction(user.id, target)) {
      throw new HttpError(404, "请求已失效");
    }
    const by = "已在 Web 处理";
    let ok = false;
    let error: string | undefined;
    switch (body.op) {
      case "decide":
        if (body.decision === "allow-always" && target.spec.kind === "approval" && target.spec.alwaysGlobal && !isAdmin(user)) {
          throw new HttpError(403, "普通成员不能设全局始终允许，可先选「允许本次」或「本会话允许」");
        }
        ok = !!interactions.decide(id, String(body.decision) as Settlement, by, user.id);
        break;
      case "select":
        ok = !!interactions.select(id, Number(body.q), Number(body.o), body.v !== false, by);
        break;
      case "submit": {
        const r = interactions.submit(id, by);
        ok = !!r && !("missing" in r);
        if (r && "missing" in r) error = "还有问题没选";
        break;
      }
      case "skip":
        ok = !!interactions.skip(id, "已在 Web 跳过，agent 会按合理的默认继续");
        break;
      case "text":
        ok = interactions.answerWithText(id, String(body.text ?? ""), by);
        break;
      default:
        throw new HttpError(400, "不支持的操作");
    }
    if (!ok) {
      const settled = interactions.get(id)?.settled;
      throw new HttpError(409, error || (settled ? `已经处理过了（${settled.by}）` : "请求已失效"));
    }
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === "/api/conversations" && method === "POST") {
    // expert：新对话页上选的专家（内置的 claude / codex，或者自己的、共享的专家 id）。agent 是以前的叫法
    const body = await readJsonBody<{ expert?: string; agent?: string; cwd?: string; inheritFrom?: string; worktree?: boolean | CreateWorktreeOptions }>(req);
    const source = typeof body.inheritFrom === "string" ? getConversation(body.inheritFrom) : undefined;
    if (body.inheritFrom !== undefined && (!source || !visible(source))) throw new HttpError(404, "会话不存在");
    const enabled = hub.enabledAgents().map((d) => d.id);
    const wanted = source ? expertIdOf(source) : body.expert ?? body.agent;
    if (wanted && !canUseExpert(user.id, wanted)) throw new HttpError(400, "这个专家或 Agent 不存在、已取消共享或未获授权");
    const expertId = wanted || hub.expertChoices(user.id, enabled)[0]?.id;
    if (!expertId) throw new HttpError(400, "没有可用的 agent");
    const custom = isBuiltin(expertId) ? undefined : getExpert(expertId);
    const agent = custom ? custom.engine : expertId;
    if (!enabled.includes(agent)) throw new HttpError(400, `${hub.label(agent)} 没有启用，用不了这个专家`);
    if (source && source.agent !== agent) throw new HttpError(400, "专家已更换引擎，无法沿用原会话配置");
    if (body.worktree && !canUseFiles(user)) throw new HttpError(403, "你没有使用工作区面板和隔离工作树的权限，找管理员在 设置 → 实例管理 → 成员与权限 里开通");
    if (body.cwd != null && typeof body.cwd !== "string") throw new HttpError(400, "工作目录必须是路径");
    const selected = source ? projectDirOf(source) : body.cwd?.trim();
    const target = selected || expertWorkspacePath(expertId, custom?.name ?? hub.label(agent));
    if (!selected) {
      try {
        fs.mkdirSync(target, { recursive: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new HttpError(400, `专家目录名称已被文件占用：${target}`);
        throw new HttpError(400, `无法创建专家目录：${target}`);
      }
    }
    let cwd = resolveWorkspacePath(target);
    if (!cwd) throw new HttpError(400, `目录必须存在，且在 ${config().workspaceRoot} 之内：${target}`);
    let worktree;
    if (body.worktree) {
      const wtOpts: CreateWorktreeOptions =
        typeof body.worktree === "object" && body.worktree !== null
          ? {
              ...(typeof body.worktree.branch === "string" ? { branch: body.worktree.branch } : {}),
              ...(typeof body.worktree.baseBranch === "string" ? { baseBranch: body.worktree.baseBranch } : {}),
            }
          : {};
      try {
        const created = await createWorktree(cwd, wtOpts);
        cwd = created.cwd;
        worktree = created.worktree;
      } catch (err) {
        if (err instanceof GitError) {
          sendJson(res, err.status, { error: err.message, ...err.extra });
          return;
        }
        throw err;
      }
    }
    const inherited = source ? hub.info(source.key) : undefined;
    const settings = inherited && {
      model: inherited.model ?? inherited.runtimeModel,
      effort: inherited.effort ?? inherited.runtimeEffort,
      fastModel: inherited.fastModel,
      permission: inherited.permission,
      plan: inherited.plan,
    };
    const key = `web:${crypto.randomBytes(6).toString("hex")}`;
    ensureConversation({
      key, channel: "web", channelId: "web", agent, expert: custom?.id, cwd, ...(worktree ? { worktree } : {}), owner: user.id, settings,
    });
    sendJson(res, 200, hub.info(key));
    return;
  }

  const convMatch = /^\/api\/conversations\/([^/]+)(?:\/([a-z-]+))?$/.exec(p);
  if (convMatch) {
    const key = decodeURIComponent(convMatch[1]!);
    const sub = convMatch[2];
    if (sub === "terminal" && method === "POST") {
      const body = await readJsonBody<{ expectedCwd?: unknown }>(req);
      const caller = currentUser(req);
      if (!caller || !canUseTerminal(caller)) throw new HttpError(403, "你没有使用终端的权限");
      // 工作树被清理时，store 会把会话切回主目录。旧页面不能在回退目录中意外启动 shell。
      const conv = conversationOr404(key);
      if (conv.hidden || !canSeeConv(caller, conv)) throw new HttpError(404, "会话不存在");
      if (conv.cwd !== body?.expectedCwd) throw new HttpError(409, "当前会话目录已变化或已不存在，请刷新对话后重试");
      try {
        sendJson(res, 200, createTerminal(caller, { cwd: conv.cwd }, key));
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const conv = conversationOr404(key);
    // 别人的会话：当它不存在
    if (!visible(conv)) throw new HttpError(404, "会话不存在");
    if (conv.botRole === "channel" && method !== "GET") throw new HttpError(403, "请通过群组操作任务");

    if (sub === "session-allows") {
      if (method === "GET") {
        sendJson(res, 200, { allows: listConversationToolAllows(key) });
        return;
      }
      if (method === "DELETE") {
        const toolKey = url.searchParams.get("toolKey")?.trim();
        if (toolKey) revokeConversationToolAllow(key, toolKey);
        else clearConversationToolAllows(key);
        sendJson(res, 200, { ok: true, allows: listConversationToolAllows(key) });
        return;
      }
    }

    if (sub && (await handleWorkspaceApi(req, res, url, sub, conv, user))) return;

    if (sub === "continue" && method === "POST") {
      const body = await readJsonBody<{ agent?: unknown; sessionId?: unknown }>(req);
      const binding = agentBinding(conv);
      // 页面上的提示可能已经过时，不能把「继续旧上下文」用到后来切换的会话上。
      if (body.agent !== conv.agent || body.sessionId !== binding.sessionId || !(binding.sessionId || binding.forkFrom)) {
        throw new HttpError(409, "会话已经变化，请重新打开后重试");
      }
      touchConversation(key);
      hub.emitEvent(key, { type: "meta" });
      sendJson(res, 200, hub.info(key));
      return;
    }

    if ((sub === "cancel-queued" || sub === "rewind") && method === "POST") {
      const body = await readJsonBody<{ id?: unknown; anchor?: unknown; sessionId?: unknown }>(req);
      const id = typeof body.id === "string" ? body.id : undefined;
      const anchor = typeof body.anchor === "string" ? body.anchor : undefined;
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
      if (sub === "cancel-queued" && !id) throw new HttpError(400, "缺少消息位置");
      if (sub === "rewind" && !(id || anchor)) {
        if (!hub.info(key)?.canRewind) {
          try {
            await hub.rewind(key, { sessionId });
          } catch (err) {
            throw new HttpError(409, err instanceof Error ? err.message : String(err));
          }
        }
        throw new HttpError(400, "缺少消息位置");
      }
      try {
        const message = sub === "cancel-queued" ? hub.cancelQueued(key, id!) : await hub.rewind(key, { id, anchor, sessionId });
        sendJson(res, 200, { draft: editableDraft(key, user, message), queued: "queued" in message && message.queued, info: hub.info(key) });
      } catch (err) {
        throw new HttpError(409, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (!sub && method === "PATCH") {
      const body = await readJsonBody<{ title?: string; hidden?: boolean }>(req);
      updateConversation(key, {
        // 手动改过名，就不再拿 agent 生成的标题覆盖
        ...(typeof body.title === "string" ? { title: body.title.trim().slice(0, 80), titleAuto: false } : {}),
        ...(typeof body.hidden === "boolean" ? { hidden: body.hidden } : {}),
      });
      hub.emitEvent(key, { type: "meta" });
      sendJson(res, 200, hub.info(key));
      return;
    }
    if (!sub && method === "DELETE") {
      // agent 侧的文字记录保留；托管附件和资料库文件立即清理，恢复会话也不会恢复文件。
      const wtMode = url.searchParams.get("worktree");
      if ((wtMode === "remove" || wtMode === "force") && conv.worktree) {
        if (!canUseFiles(user)) throw new HttpError(403, "你没有清理隔离工作树的权限");
        await hub.drop(key, "会话已删除");
        const wt = conv.worktree;
        try {
          await removeWorktree(wt, { force: wtMode === "force", deleteBranch: true });
        } catch (err) {
          if (err instanceof GitError) {
            sendJson(res, err.status, { error: err.message, ...err.extra });
            return;
          }
          throw err;
        }
        updateConversation(key, { cwd: resolveWorkspacePath(wt.projectCwd) ?? config().workspaceRoot, worktree: undefined });
      } else {
        await hub.drop(key, "会话已删除");
      }
      hideConversation(key);
      sendJson(res, 200, { ok: true });
      return;
    }
    // ----- 定时发送：列表随会话信息（info.scheduled）下发，这里只管增删 -----
    if (sub === "scheduled" && method === "POST") {
      const body = await readJsonBody<{ text?: string; at?: number }>(req);
      const text = typeof body.text === "string" ? body.text : "";
      const at = Number(body.at);
      if (!text.trim()) throw new HttpError(400, "定时发送的内容不能为空");
      if (!Number.isFinite(at) || at < Date.now() - 60_000) throw new HttpError(400, "发送时间要在现在之后");
      if (at > Date.now() + 30 * 86400_000) throw new HttpError(400, "最多只能排到 30 天以后");
      try {
        addScheduled(key, text, at);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      hub.emitEvent(key, { type: "meta" });
      sendJson(res, 200, hub.info(key));
      return;
    }
    if (sub === "scheduled" && method === "DELETE") {
      const id = url.searchParams.get("id") ?? "";
      if (!removeScheduled(key, id)) throw new HttpError(404, "这条定时消息已经发出或取消了");
      hub.emitEvent(key, { type: "meta" });
      sendJson(res, 200, hub.info(key));
      return;
    }
    if (sub === "history" && method === "GET") {
      const paged = url.searchParams.has("limit");
      const limit = Number(url.searchParams.get("limit"));
      if (paged && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new HttpError(400, "历史分页大小无效");
      const before = url.searchParams.get("before");
      if (before !== null) {
        if (!paged || !/^[1-9]\d{0,9}\.[a-f0-9]{24}$/.test(before)) throw new HttpError(400, "历史分页位置无效");
        const end = Number(before.split(".")[0]);
        const cached = replyTextCache.get(key)?.snapshot;
        const same = cached && hub.eventsSince(key, cached.seq)?.length === 0;
        const records = (same ? cached.messages.deref() : undefined) ?? await hub.history(key);
        if (before !== historyCursor(records, end)) throw new HttpError(409, "会话历史已变化，请重新加载");
        sendJson(res, 200, historyPage(records, end, limit));
        return;
      }
      // 读历史是异步的。要保证「历史快照 + 进行中这一轮的事件 + 之后的补发」首尾相接、
      // 不重不漏，只在两种情况下接受这次读到的快照：
      //   a) 读的过程中这条会话没有任何新事件；
      //   b) 读之前和读之后是同一轮还在进行（快照里缺的部分由 live 事件补上）。
      // 其余情况（读的过程中有一轮结束了、或者开始了新的一轮）都重读。
      const turnStartSeq = () => hub.liveTurn(key)[0]?.seq ?? 0;
      const startedAt = performance.now();
      let readMs = 0;
      let messages: Awaited<ReturnType<typeof hub.history>> = [];
      let consistent = false;
      for (let i = 0; i < 5 && !consistent; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 200));
        const before = hub.currentSeq();
        const startBefore = turnStartSeq();
        const readAt = performance.now();
        messages = await hub.history(key);
        readMs += performance.now() - readAt;
        const changed = (hub.eventsSince(key, before) ?? [null]).length > 0;
        const startAfter = turnStartSeq();
        consistent = !changed || (startBefore !== 0 && startBefore === startAfter);
      }
      // 拿不到一致的快照：宁可让客户端稍后重试，也不能返回一份缺了回复、游标却已越过它的快照
      if (!consistent) throw new HttpError(503, "这条会话正在快速变化，稍后重试");
      // 以下同步执行：live 和 seq 是同一时刻的，客户端从 seq 往后订阅正好接上
      const live = hub.liveTurn(key);
      const seq = hub.currentSeq();
      // 进行中的这一轮，agent 的记录里可能已经写进去了一部分，和 live 重复：
      // 记录里最后一条用户消息就是这一轮的那条时，从它起砍掉，交给 live 来画
      const liveUser = live.find((e) => e.ev.type === "user" && !e.ev.queued)?.ev;
      // 快照期间输入还没交给引擎，即使内容相同，记录里的也是上一轮。
      if (hub.isBusy(key) && liveUser?.type === "user") {
        const anchor = live.findLast((e) => e.ev.type === "user_anchor" && e.ev.id === liveUser.id)?.ev;
        const lastUser = messages.map((m) => m.role).lastIndexOf("user");
        const norm = (t: string) => t.replace(/\s+/g, " ").trim();
        const want = norm(liveUser.text ?? "");
        const sameAnchor = anchor?.type === "user_anchor" && messages[lastUser]?.anchor === anchor.anchor;
        if (lastUser >= 0 && (sameAnchor || (want && norm(messages[lastUser]!.text).startsWith(want.slice(0, 200))))) {
          messages = messages.slice(0, lastUser);
        }
      }
      const page = paged ? historyPage(messages, messages.length, limit) : { messages };
      cacheReplyText(key, messages, paged && messages.length > limit ? { seq, messages: new WeakRef(messages) } : undefined);
      const lastTodoEvent = paged && messages.findLast(m => m.role === "user" || m.todos !== undefined);
      setServerTiming(res, { read: readMs, total: performance.now() - startedAt });
      const currentTurnId = hub.currentInputId(key);
      const currentSteerId = currentTurnId && hub.canSteer(key) ? currentTurnId : undefined;
      sendJson(res, 200, {
        info: hub.info(key),
        ...page,
        ...(paged ? { todos: (lastTodoEvent && lastTodoEvent.todos) || null } : {}),
        live,
        ...(currentTurnId ? { turnId: currentTurnId } : {}),
        ...(currentSteerId ? { steerId: currentSteerId } : {}),
        // 进行中这一轮弹过的卡（已经处理了的也要）：重放到 ix 事件时放回原位
        interactions: live.flatMap((e) => (e.ev.type === "ix" ? [interactions.get(e.ev.id)].filter((i) => !!i && canHandleInteraction(user.id, i)) : [])),
        seq,
        pending: interactions.listPending(key).filter(i => canHandleInteraction(user.id, i)),
        allowedAgents: allowedAgentsFor(key),
        serverTime: Date.now(),
      });
      return;
    }
    // agent 回复里提到的文件：只认回复里写过的路径，敏感文件（私钥、凭据…）不给
    if (sub === "file" && method === "GET") {
      const requested = url.searchParams.get("path") ?? "";
      const file = resolveReplyFile(requested, conv.cwd);
      if (!file || !(await replyMentions(key, requested))) throw new HttpError(404, "文件不存在，或者不能查看");
      const stat = url.searchParams.get("stat") === "1";
      const workspacePath = stat && canUseFiles(user) ? workspaceReplyPath(conv.cwd, requested, file) : undefined;
      serveReplyFile(req, res, file, { stat, download: url.searchParams.get("download") === "1", workspacePath });
      return;
    }
    // 回复里的 HTML（Codex visualize 画的图表、agent 写的网页）：套好外壳放进沙箱显示，规矩和上面一样
    if (sub === "html" && method === "GET") {
      const requested = url.searchParams.get("path") ?? "";
      const file = resolveReplyFile(requested, conv.cwd);
      if (!file || !/\.html?$/i.test(file) || !(await replyMentions(key, requested))) throw new HttpError(404, "文件不存在，或者不能查看");
      serveHtmlFile(res, file);
      return;
    }
    if (sub === "upload" && method === "POST") {
      const data = await readBody(req, 50 * 1024 * 1024);
      if (getConversation(key)?.hidden) throw new HttpError(404, "会话已删除");
      const name = url.searchParams.get("name") ?? undefined;
      const type = req.headers["content-type"];
      const id = crypto.randomBytes(8).toString("hex");
      const attachment = saveBuffer({
        key,
        data,
        subdir: id,
        ...(name ? { name } : {}),
        ...(type && type !== "application/octet-stream" ? { mediaType: type.split(";")[0]! } : {}),
      });
      uploads.set(id, { key, attachment, at: Date.now() });
      sendJson(res, 200, { id, name: attachment.name, kind: attachment.kind, size: attachment.size });
      return;
    }
    // 从资料库拿来用：{ ids: [...] }，放进这条对话的上传目录，和刚上传的一样领个编号，发消息时认领
    if (sub === "attach" && method === "POST") {
      const body = await readJsonBody<{ ids?: unknown }>(req);
      if (getConversation(key)?.hidden) throw new HttpError(404, "会话已删除");
      if (!Array.isArray(body.ids) || body.ids.length === 0) throw new HttpError(400, "要给出用哪些文件");
      const out = body.ids.slice(0, 20).map((fid) => {
        const file = typeof fid === "string" ? getLibraryFile(fid) : undefined;
        if (!file || file.source === "copy" || !canSeeFile(user, file) || !fs.existsSync(file.path)) throw new HttpError(404, "资料库里没有这个文件（可能已经删了）");
        const attachment = attachToConversation(file, key);
        const id = crypto.randomBytes(8).toString("hex");
        uploads.set(id, { key, attachment, at: Date.now() });
        return {
          id,
          name: attachment.name,
          kind: attachment.kind,
          size: attachment.size,
          ...(attachment.kind === "image" ? { url: `/api/file?path=${encodeURIComponent(attachment.path)}` } : {}),
        };
      });
      sendJson(res, 200, { uploads: out });
      return;
    }
    if (sub === "fork" && method === "POST") {
      const body = await readJsonBody<{ anchor?: string }>(req);
      const anchor = typeof body.anchor === "string" && body.anchor ? body.anchor : undefined;
      const newKey = await hub.forkConversation(key, anchor, user.id);
      sendJson(res, 200, { info: hub.info(newKey) });
      return;
    }
    if (sub === "handoff" && method === "POST") {
      // 交接给别的智能体：expert 是内置的 claude / codex，或者自己的、共享的专家 id
      const body = await readJsonBody<{ expert?: unknown; stop?: unknown; worktree?: boolean | CreateWorktreeOptions }>(req);
      if (conv.hidden) throw new HttpError(404, "会话已删除");
      const expertId = typeof body.expert === "string" ? body.expert : "";
      if (!expertId || !canUseExpert(user.id, expertId)) throw new HttpError(400, "这个专家或 Agent 不存在、已取消共享或未获授权");
      if (body.worktree && !canUseFiles(user)) throw new HttpError(403, "你没有使用工作区面板和隔离工作树的权限，找管理员在 设置 → 实例管理 → 成员与权限 里开通");
      const custom = isBuiltin(expertId) ? undefined : getExpert(expertId);
      const agent = custom ? custom.engine : expertId;
      if (!hub.enabledAgents().some((d) => d.id === agent)) throw new HttpError(400, `${hub.label(agent)} 没有启用，用不了这个专家`);
      const wtOpt: boolean | CreateWorktreeOptions | undefined = body.worktree
        ? typeof body.worktree === "object" && body.worktree !== null
          ? {
              ...(typeof body.worktree.branch === "string" ? { branch: body.worktree.branch } : {}),
              ...(typeof body.worktree.baseBranch === "string" ? { baseBranch: body.worktree.baseBranch } : {}),
            }
          : true
        : undefined;
      try {
        const newKey = await hub.handoffConversation(
          key,
          { agent, ...(custom ? { expert: custom.id } : {}), label: custom ? custom.name : hub.label(agent) },
          { owner: user.id, stop: body.stop === true, ...(wtOpt ? { worktree: wtOpt } : {}) },
        );
        sendJson(res, 200, { info: hub.info(newKey) });
      } catch (err) {
        if (err instanceof GitError) {
          sendJson(res, err.status, { error: err.message, ...err.extra });
          return;
        }
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (sub === "feishu" && method === "POST") {
      // 在飞书继续：把选中的飞书聊天挂到这条 Web 会话上。飞书机器人是管理员的
      if (!admin) throw new HttpError(403, "只有管理员能用飞书机器人");
      if (conv.channel !== "web" || conv.hidden) throw new HttpError(400, "只有 Web 会话能到飞书继续");
      const body = await readJsonBody<{ botId?: string; chatId?: string }>(req);
      const bot = feishuBots().find((b) => b.id === body.botId);
      if (!bot) throw new HttpError(404, "这个飞书机器人没有在运行");
      const chatId = String(body.chatId ?? "");
      // 只能挂到这个机器人聊过的聊天上，不能拿它往任意 chat_id 发消息
      if (!bot.hasChat(chatId)) {
        throw new HttpError(404, "这个机器人没在那个聊天里说过话");
      }
      sendJson(res, 200, { text: await bot.attachTo(bot.keyOf(chatId), key) });
      return;
    }
    if (sub === "sessions" && method === "GET") {
      sendJson(res, 200, await hub.sessions(key, url.searchParams.get("all") === "1", sessionVisibleTo(user)));
      return;
    }
    if (sub === "models" && method === "GET") {
      sendJson(res, 200, await hub.models(key));
      return;
    }
    if (sub === "engine" && method === "POST") {
      const body = await readJsonBody<{ agent?: string; model?: string; effort?: string; setAsBotDefault?: boolean }>(req);
      const targetAgent = typeof body.agent === "string" ? body.agent.trim() : "";
      if (!targetAgent) throw new HttpError(400, "请指定要切换的引擎");
      const result = await hub
        .switchEngine(key, {
          agent: targetAgent,
          ...(body.model !== undefined ? { model: String(body.model) } : {}),
          ...(body.effort !== undefined ? { effort: String(body.effort) } : {}),
          actorId: user.id,
        })
        .catch((err: Error) => {
          throw new HttpError(400, err.message);
        });
      let defaultUpdated = false;
      if (body.setAsBotDefault && conv.botId) {
        const bot = getBot(conv.botId);
        if (!bot || bot.owner !== user.id) throw new HttpError(403, "只有 Bot 所有者可以修改默认引擎");
        try {
          setBotDefaultEngine(
            user.id,
            conv.botId,
            targetAgent,
            hub.enabledAgents().map((d) => d.id),
          );
          defaultUpdated = true;
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
      sendJson(res, 200, {
        ...result,
        defaultUpdated,
      });
      return;
    }
    if (sub === "status" && method === "GET") {
      sendJson(res, 200, { text: await hub.status(key), runtime: await hub.runtime(key) });
      return;
    }
    if (sub === "action" && method === "POST") {
      const body = await readJsonBody<{ action?: string; value?: string; cwd?: string; expectedTurnId?: string }>(req);
      const value = String(body.value ?? "");
      const previousWeixinKey = conv.channel === "weixin" ? weixinKey(conv.channelId) : undefined;
      let text: string;
      if ((body.action === "stop" || body.action === "jump") &&
          body.expectedTurnId !== hub.currentInputId(key)) throw new HttpError(409, "当前轮次已变化，请重新选择");
      switch (body.action) {
        case "new":
          text = await hub.newSession(key, value || undefined);
          break;
        case "fork":
          text = await hub.fork(key);
          break;
        case "resume":
          text = (sessionVisibleTo(user)?.(value) ?? true)
            ? await hub.resume(key, value, body.cwd)
            : `找不到会话 ${value}。\n发 /sessions 看看有哪些可恢复的。`;
          break;
        case "model":
          text = await hub.setModel(key, value);
          break;
        case "fastModel":
          text = await hub.setFastModel(key, value || undefined).catch((err: Error) => {
            throw new HttpError(400, err.message);
          });
          break;
        case "effort":
          text = await hub.setEffort(key, value);
          break;
        case "permission": {
          if (value && !isPermissionLevel(value)) throw new HttpError(400, "权限级别不对");
          text = await hub.setPermission(key, value ? (value as PermissionLevel) : undefined, admin);
          break;
        }
        case "plan": {
          if (value && value !== "on" && value !== "off") throw new HttpError(400, "计划模式只能是 on 或 off");
          text = await hub.setPlan(key, value ? value === "on" : undefined);
          break;
        }
        // 换专家（开新会话）：只有飞书的对话能换，网页上的 hub 会拒绝
        case "agent":
          text = await hub.setExpert(key, value, allowedAgentsFor(key));
          break;
        case "stop":
          text = await hub.stop(key);
          break;
        // 打断并发送：value 是排队中那条消息的编号
        case "jump":
          text = await hub.jump(key, value);
          break;
        case "cd":
          text = await hub.cd(key, value);
          break;
        default:
          throw new HttpError(400, "未知操作");
      }
      const currentWeixinKey = previousWeixinKey ? weixinKey(conv.channelId) : undefined;
      const nextKey = currentWeixinKey && currentWeixinKey !== previousWeixinKey ? currentWeixinKey : key;
      // IM 会话上的操作，在对应渠道里也说一声。
      if (conv.channel !== "web") hub.notice(nextKey, `💻 Web：${text}`);
      sendJson(res, 200, { text, info: hub.info(nextKey) });
      return;
    }
  }

  // ----- 设置 -----
  if (p === "/api/config" && method === "GET") {
    sendJson(res, 200, { ...(publicConfig() as object), network: networkInfo(req) });
    return;
  }
  if (p === "/api/config" && method === "PUT") {
    const input = await readJsonBody<Partial<AppConfig>>(req);
    await applyListen(req, input.web);
    applyConfig(input, user.id, typeof req.headers.origin === "string" ? req.headers.origin : undefined);
    sendJson(res, 200, { ...(publicConfig() as object), network: networkInfo(req) });
    return;
  }
  // ----- 设备控制（浏览器 agent-browser / 桌面 cua-driver） -----
  if (p === "/api/device-control" && method === "GET") {
    res.setHeader("cache-control", "no-store");
    sendJson(res, 200, await getDeviceControlStatus(url.searchParams.get("refresh") === "1"));
    return;
  }
  {
    const dcRoute = /^\/api\/device-control\/(browser|desktop)\/(install|uninstall)$/.exec(p);
    if (dcRoute && method === "POST") {
      const id = dcRoute[1] as DeviceToolId;
      const action = dcRoute[2];
      res.setHeader("cache-control", "no-store");
      try {
        if (action === "install") {
          const body = await readJsonBody<{ autoEnable?: boolean }>(req).catch(() => ({} as { autoEnable?: boolean }));
          const status = await startDeviceToolInstall(id, { autoEnable: body?.autoEnable !== false });
          sendJson(res, 202, status);
        } else {
          const status = await uninstallDeviceTool(id);
          sendJson(res, 200, status);
        }
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }
  }
  // 侧栏的账号额度：各 agent 自己缓存（60 秒），这里并发问一遍，单个失败 / 超时不影响别的
  if (p === "/api/server/version" && method === "GET") {
    sendJson(res, 200, await versionInfo(url.searchParams.get("refresh") === "1"));
    return;
  }
  if (p === "/api/server/upgrade" && method === "GET") {
    sendJson(res, 200, upgradeStatus());
    return;
  }
  if (p === "/api/server/upgrade" && method === "POST") {
    if (url.searchParams.has("background")) {
      beginUpgrade();
      sendJson(res, 202, upgradeStatus());
      return;
    }
    sendJson(res, 200, await upgrade().catch((err) => {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }));
    return;
  }
  const restartEngine = /^\/api\/engine-packages\/(claude|pi|workbuddy|codex|agy|dsh|omp|trae)\/restart$/.exec(p);
  if (restartEngine && method === "POST") {
    const id = restartEngine[1]!;
    const state = engineIds.includes(id as PackageEngine) ? packageStatus(id as PackageEngine) : cliStatus(id as CliEngine);
    if (!state.restart) throw new HttpError(400, "当前引擎没有等待生效的版本");
    if (!serviceManager()) throw new HttpError(400, "请在任务完成后手动重启前台服务");
    if (upgradeStatus().upgrading || cliUpdating() || engineIds.some(e => packageStatus(e).busy)
      || listConversations().some(c => hub.liveInUse(c.key))) {
      throw new HttpError(400, "仍有对话、通话或安装在进行，请等结束后重试");
    }
    res.once("finish", () => process.emit("SIGTERM", "SIGTERM"));
    sendJson(res, 200, { ok: true });
    return;
  }
  const cliRoute = /^\/api\/engine-packages\/(codex|agy|dsh|omp|trae)(?:\/(check|install))?$/.exec(p);
  if (cliRoute) {
    const id = cliRoute[1] as CliEngine;
    try {
      if (!cliRoute[2] && method === "GET") sendJson(res, 200, cliStatus(id));
      else if (cliRoute[2] === "check" && method === "POST") sendJson(res, 200, await checkCliUpdate(id));
      else if (cliRoute[2] === "install" && method === "POST") {
        const body = await readJsonBody<{ version: string }>(req);
        beginCliUpdate(id, body.version, invalidateHealth);
        sendJson(res, 202, cliStatus(id));
      } else throw new HttpError(405, "请求方法无效");
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  const sdkRoute = /^\/api\/engine-packages\/(claude|pi|workbuddy)(?:\/(check|install|rollback))?$/.exec(p);
  if (sdkRoute) {
    const id = sdkRoute[1] as PackageEngine;
    const action = sdkRoute[2];
    try {
      if (!action && method === "GET") {
        sendJson(res, 200, packageStatus(id));
      } else if (action === "check" && method === "POST") {
        sendJson(res, 200, await checkPackages(id));
      } else if (action === "install" && method === "POST") {
        const body = await readJsonBody<{ version?: string }>(req);
        if (typeof body.version !== "string") throw new Error("请选择 SDK 版本");
        beginPackage(id, body.version, invalidateHealth);
        sendJson(res, 202, packageStatus(id));
      } else if (action === "rollback" && method === "POST") {
        await rollbackPackage(id);
        sendJson(res, 200, packageStatus(id));
      } else throw new HttpError(405, "请求方法无效");
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (p === "/api/agents/codex/install" && method === "POST") {
    const result = await installCodex();
    if (result.ok) useInstalledCodex();
    invalidateHealth();
    sendJson(res, 200, result);
    return;
  }
  // OMP（Oh My Pi）：服务端异步安装与探测
  if (p === "/api/agents/omp/install" && method === "GET") {
    res.setHeader("cache-control", "no-store");
    sendJson(res, 200, await getOmpInstallStatus());
    return;
  }
  if (p === "/api/agents/omp/install" && method === "POST") {
    try {
      const status = await startOmpInstall();
      res.setHeader("cache-control", "no-store");
      sendJson(res, status.busy ? 202 : 200, status);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  // OMP 模型配置（~/.omp/agent/models.yml）：表单 + YAML 双模式读写与模型自动探测
  if (p === "/api/agents/omp/models-config" && method === "GET") {
    try {
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, readOmpModelsConfig());
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (p === "/api/agents/omp/models-config/yaml" && method === "PUT") {
    const body = await readJsonBody<{ raw?: unknown }>(req);
    try {
      const next = saveOmpModelsYaml(typeof body.raw === "string" ? body.raw : "");
      invalidateHealth();
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, next);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (p === "/api/agents/omp/models-config/discover" && method === "POST") {
    const body = await readJsonBody<{ baseUrl?: unknown; api?: unknown; apiKey?: unknown; id?: unknown }>(req);
    try {
      const result = await discoverOmpModels(
        String(body.baseUrl ?? ""),
        String(body.api ?? ""),
        typeof body.apiKey === "string" ? body.apiKey : undefined,
        typeof body.id === "string" ? body.id : undefined,
      );
      sendJson(res, 200, result);
    } catch (err) {
      throw new HttpError(400, `读不到模型列表：${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  const ompProvider = /^\/api\/agents\/omp\/models-config\/providers\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,60})$/.exec(p);
  if (ompProvider && method === "PUT") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      const next = saveOmpProvider({ ...(body as object), id: ompProvider[1]! } as never);
      invalidateHealth();
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, next);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (ompProvider && method === "DELETE") {
    try {
      const next = deleteOmpProvider(ompProvider[1]!);
      invalidateHealth();
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, next);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  // WorkBuddy 网页登录：先拿登录链接（用户在自己的浏览器里打开），之后轮询状态
  if (p === "/api/agents/workbuddy/login" && method === "POST") {
    try {
      sendJson(res, 200, { url: await workbuddyLogin() });
    } catch (err) {
      throw new HttpError(400, `拿不到登录链接：${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  if (p === "/api/agents/workbuddy/login" && method === "GET") {
    sendJson(res, 200, workbuddyLoginState());
    return;
  }
  if (p === "/api/agents/workbuddy/logout" && method === "POST") {
    await workbuddyLogout().catch((err) => {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    });
    invalidateHealth();
    sendJson(res, 200, { ok: true });
    return;
  }
  // pi 的模型服务商：列出来、填 / 删 API Key。凭据存在 data/pi/auth.json（0600），不回传给前端
  if (p === "/api/agents/pi/providers" && method === "GET") {
    try {
      sendJson(res, 200, { providers: await piProviders() });
    } catch (err) {
      throw new HttpError(500, `读不到 Pi 的服务商：${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  const piProvider = /^\/api\/agents\/pi\/providers\/([a-z0-9][a-z0-9._-]{0,63})$/.exec(p);
  if (piProvider && method === "PUT") {
    const body = await readJsonBody<{ key?: unknown }>(req);
    const key = typeof body.key === "string" ? body.key.trim() : "";
    if (!key || key.length > 4096 || /\s/.test(key)) throw new HttpError(400, "API Key 不能为空，也不能带空格");
    try {
      await piSetApiKey(piProvider[1]!, key);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    invalidateHealth();
    sendJson(res, 200, { ok: true });
    return;
  }
  if (piProvider && method === "DELETE") {
    try {
      await piRemoveCredential(piProvider[1]!);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    invalidateHealth();
    sendJson(res, 200, { ok: true });
    return;
  }
  // pi 的自定义服务商（data/pi/models.json）：列、存、删、问服务要模型列表
  if (p === "/api/agents/pi/custom" && method === "GET") {
    sendJson(res, 200, { providers: piListCustom(), apis: PI_CUSTOM_APIS });
    return;
  }
  if (p === "/api/agents/pi/custom-discover" && method === "POST") {
    const body = await readJsonBody<{ baseUrl?: unknown; api?: unknown; apiKey?: unknown; id?: unknown }>(req);
    try {
      const result = await piDiscoverModels(String(body.baseUrl ?? ""), String(body.api ?? ""), typeof body.apiKey === "string" ? body.apiKey : undefined, typeof body.id === "string" ? body.id : undefined);
      sendJson(res, 200, result);
    } catch (err) {
      throw new HttpError(400, `读不到模型列表：${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  const piCustom = /^\/api\/agents\/pi\/custom\/([a-z0-9][a-z0-9-]{0,40})$/.exec(p);
  if (piCustom && method === "PUT") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    try {
      await piSaveCustom({ ...(body as object), id: piCustom[1]! } as never);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    invalidateHealth();
    sendJson(res, 200, { ok: true });
    return;
  }
  if (piCustom && method === "DELETE") {
    try {
      await piDeleteCustom(piCustom[1]!);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    invalidateHealth();
    sendJson(res, 200, { ok: true });
    return;
  }
  // pi 的订阅账号登录：开始一次、轮询状态、交回答（选登录方式 / 粘贴回调地址）、取消
  if (p === "/api/agents/pi/oauth" && method === "POST") {
    const body = await readJsonBody<{ provider?: unknown }>(req);
    if (typeof body.provider !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(body.provider)) throw new HttpError(400, "服务商不对");
    try {
      sendJson(res, 200, { state: await piStartOAuth(body.provider) });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (p === "/api/agents/pi/oauth" && method === "GET") {
    sendJson(res, 200, { state: piOAuthState() });
    return;
  }
  if (p === "/api/agents/pi/oauth/answer" && method === "POST") {
    const body = await readJsonBody<{ id?: unknown; value?: unknown }>(req);
    if (typeof body.id !== "string" || typeof body.value !== "string" || body.value.length > 8192) throw new HttpError(400, "回答不对");
    try {
      piAnswerOAuth(body.id, body.value.trim());
    } catch (err) {
      throw new HttpError(409, err instanceof Error ? err.message : String(err));
    }
    sendJson(res, 200, { state: piOAuthState() });
    return;
  }
  if (p === "/api/agents/pi/oauth" && method === "DELETE") {
    piCancelOAuth();
    sendJson(res, 200, { state: piOAuthState() });
    return;
  }
  if (p === "/api/agents/health" && method === "GET") {
    sendJson(res, 200, { agents: await agentHealth(url.searchParams.get("refresh") === "1") });
    return;
  }
  if (p === "/api/usage" && method === "GET") {
    // 按天的 token / 费用账（设置 →「用量」）。?from=&to= 是 YYYY-MM-DD（含两头）。
    // 管理员看所有人的，以及服务端本机直接用的桌面端 / CLI；成员只看自己对话的。
    // 本机记录不属于任何 Web 用户，不能当作未归属的对话暴露给成员。
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    if (!day.test(from) || !day.test(to)) throw new HttpError(400, "from / to 要是 YYYY-MM-DD");
    const admin = isAdmin(user);
    const rows = dailyUsage(from, to, admin ? undefined : (owner) => ownedBy(user, owner));
    if (admin) rows.push(...await localUsage(from, to));
    const names: Record<string, string> = {};
    for (const r of rows) if (r.owner && !(r.owner in names)) names[r.owner] = getUser(r.owner)?.name ?? "已删除的用户";
    sendJson(res, 200, { rows, users: names, admin, localUsageIncluded: admin });
    return;
  }
  if (p === "/api/quota" && method === "GET") {
    // ?agent=claude,codex：只问这几个。桌面端连着多台同账号的服务器时，同一个账号只在一台上问
    // 设置里关了查额度：不去问任何 agent
    if (!config().web.quotaEnabled) {
      sendJson(res, 200, { quotas: [], at: Date.now(), disabled: true });
      return;
    }
    const only = url.searchParams.get("agent")?.split(",").filter(Boolean);
    const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("force") === "1";
    const results = await Promise.all(
      hub.enabledAgents().filter((d) => !only || only.includes(d.id)).map(async (d) => {
        const allowed = () => d.id !== "agy" || canUseExpert(user.id, "agy");
        if (!d.quota || !allowed()) return null;
        try {
          const quota = await Promise.race([
            d.quota({ force }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000).unref()),
          ]);
          return quota && allowed() ? { agent: d.id, label: d.label, ...quota } : null;
        } catch {
          return null;
        }
      }),
    );
    sendJson(res, 200, { quotas: results.filter(Boolean), at: Date.now() });
    return;
  }
  if (p === "/api/agents/catalog" && method === "GET") {
    const agents = await hub.agentCatalogs(user.id);
    sendJson(res, 200, { agents });
    return;
  }
  {
    // 设置页的模型下拉框：不需要会话。
    // 未启用的 agent 不去问 —— Codex 的 app-server 一问就会被拉起来常驻，违背「未启用」
    const m = /^\/api\/agents\/([a-z0-9_-]+)\/models$/.exec(p);
    if (m && method === "GET") {
      const driver = hub.enabledAgents().find((d) => d.id === m[1]);
      if (!driver) {
        sendJson(res, 409, { error: "未启用，启用并保存后可下拉选择" });
        return;
      }
      if (accountBoundEngine(m[1]) && !canUseExpert(user.id, m[1])) throw new HttpError(403, "此引擎仅限绑定账号使用");
      // defaults：没显式选模型 / 思考程度时实际会用的，输入框据此直接显示模型名而不是「默认」
      const defaults = await driver.defaults().catch(() => ({}));
      sendJson(res, 200, { models: await driver.catalog(), defaults });
      return;
    }
  }
  {
    // 命令表（含隐藏项）。带 key 时按那条会话的目录读（项目里可能有自己的命令），
    // Web 输入框补全用；不带 key 是设置页排序用。
    const m = /^\/api\/agents\/([a-z0-9_-]+)\/commands$/.exec(p);
    if (m && method === "GET") {
      if (!(AGENT_IDS as readonly string[]).includes(m[1]!)) {
        sendJson(res, 404, { error: `没有 agent「${m[1]}」` });
        return;
      }
      const found = getConversation(url.searchParams.get("key") ?? "");
      const conv = found && visible(found) ? found : undefined;
      if (conv?.botId && conv.botRole !== "channel") {
        sendJson(res, 200, { commands: buildScopedCatalog(getBot(conv.botId)?.commands) });
        return;
      }
      const draftCwd = !conv && url.searchParams.get("cwd");
      const cwd = conv?.cwd ?? (draftCwd ? resolveWorkspacePath(draftCwd) : undefined);
      // 草稿的专家目录可能要到首次发送时才创建，此时先列通用命令。
      if (draftCwd && !cwd && url.searchParams.get("autoCwd") !== "1") throw new HttpError(404, "工作目录不存在，或不在工作区之内");
      const commands = await hub.commandCatalog(m[1]!, {
        owner: user.id,
        defaultOrder: admin && url.searchParams.get("defaults") === "1",
        ...(cwd ? { cwd } : {}),
        allowedAgents: hub.enabledAgents().map((d) => d.id),
        // 输入框（包括尚未创建的新对话）只列 Web 能用的；设置页仍列全部
        ...(conv || url.searchParams.get("channel") === "web" ? { channel: "web" } : {}),
        // 成员看不到机器上装的技能
        ...(admin ? {} : { member: true }),
      });
      sendJson(res, 200, { commands });
      return;
    }
  }
  if (p === "/api/password" && method === "POST") {
    // 改自己的密码：自己所有设备下线，当前这台换一个新的登录态
    const body = await readJsonBody<{ old?: string; password?: string }>(req);
    const left = takeAttempt(ip);
    if (left) throw new HttpError(429, `尝试次数太多，请 ${Math.ceil(left / 60000)} 分钟后再试`);
    if (!verifyPassword(String(body.old ?? ""), user.passwordHash)) throw new HttpError(403, "原密码不对");
    clearAttempts(ip);
    userOp(() => setUserPassword(user.id, String(body.password ?? "")));
    newSession(req, res, user.id);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === "/api/web-sessions" && method === "GET") {
    // 管理员看所有人的设备，成员只看自己的
    sendJson(res, 200, listWebSessions(admin ? undefined : user.id, cookies(req)[COOKIE]));
    return;
  }
  if (p === "/api/web-sessions/revoke" && method === "POST") {
    const body = await readJsonBody<{ id?: string }>(req);
    sendJson(res, 200, { ok: revokeSession(String(body.id ?? ""), admin ? undefined : user.id) });
    return;
  }

  // ----- 我的记忆：每个人只能看、改自己的 -----
  if (p === "/api/account/memory" && method === "GET") {
    const meta = readMeta(user.id);
    const scope = userScope(user.id);
    const profile = readMemoryProfile(scope);
    sendJson(res, 200, {
      ...readMemory(user.id),
      limits: MEMORY_LIMITS,
      counts: countMemoryItems(user.id),
      summaries: countSummaries(user.id),
      profile,
      unsynthesizedCount: listUnsynthesizedItems(scope).length,
      // 等着整理的对话有几段、上次整理和全局整顿的结果（设置页显示）
      pending: pendingCount(user.id),
      ...(meta.lastCuration ? { lastCuration: meta.lastCuration } : {}),
      ...(meta.curateRetry ? { curateRetry: meta.curateRetry } : {}),
      ...(meta.lastConsolidation ? { lastConsolidation: meta.lastConsolidation } : {}),
      // 近 30 天 agent 搜聊天记录的次数和没搜到的次数：判断关键词搜索够不够用
      searchStats: searchStats(user.id, localDate(Date.now() - 30 * 86400_000)),
      // 备份是整个数据库的，只给管理员看
      ...(isAdmin(user) ? { backup: backupStatus() } : {}),
    });
    return;
  }
  if (p === "/api/account/memory/scopes" && method === "GET") {
    const userCounts = countMemoryItems(user.id);
    const userProfile = readMemoryProfile(userScope(user.id));
    const bots = listBotsForUser(user.id).map(({ bot, membership, members }) => {
      const counts = countScopedMemoryItems(botScope(user.id, bot.id));
      return {
        id: bot.id,
        name: bot.name,
        shared: members.length > 1,
        isOwner: membership.role === "owner",
        counts,
      };
    });
    const channels = listBotChannelsForUser(user.id).map(({ channel, membership }) => {
      const sc = channelScope(channel.owner, channel.id);
      const counts = countScopedMemoryItems(sc);
      const prof = readMemoryProfile(sc);
      return {
        id: channel.id,
        name: channel.name,
        icon: channel.icon,
        isolated: channel.isolated,
        isOwner: membership.role === "owner",
        counts,
        profileRev: prof.rev,
        profileUpdatedAt: prof.updatedAt,
      };
    });
    sendJson(res, 200, {
      user: { id: user.id, name: user.name, counts: userCounts, profileRev: userProfile.rev, profileUpdatedAt: userProfile.updatedAt },
      bots,
      channels,
    });
    return;
  }
  if (p === "/api/account/memory/profile" && method === "GET") {
    const scope = userScope(user.id);
    sendJson(res, 200, {
      profile: readMemoryProfile(scope),
      revisions: listMemoryProfileRevisions(scope, 15),
      unsynthesizedCount: listUnsynthesizedItems(scope).length,
    });
    return;
  }
  if (p === "/api/account/memory/profile/synthesize" && method === "POST") {
    const outcome = await synthesizeProfileNow(user.id);
    sendJson(res, 200, {
      ...outcome,
      revisions: listMemoryProfileRevisions(userScope(user.id), 15),
    });
    return;
  }
  if (p === "/api/account/memory/profile/correct" && method === "POST") {
    const body = await readJsonBody<{ mode?: unknown; selectedText?: unknown; correction?: unknown; citedItemIds?: unknown; recompile?: unknown }>(req);
    const mode = body.mode === "forbid" ? "forbid" : "correct";
    const memory = readMemory(user.id);
    const driver = body.recompile === false ? undefined : pickDriver(user.id, memory.curate);
    const model = memory.curate.consolidateModel || memory.curate.model || undefined;
    try {
      const result = await applyProfileCorrection(userScope(user.id), {
        mode,
        selectedText: String(body.selectedText ?? ""),
        ...(typeof body.correction === "string" ? { correction: body.correction } : {}),
        ...(Array.isArray(body.citedItemIds) ? { citedItemIds: body.citedItemIds.map(String) } : {}),
        ...(driver ? { driver } : {}),
        ...(model ? { model } : {}),
        about: memory.about,
      });
      hub.memoryChanged(user.id);
      sendJson(res, 200, {
        ...result,
        revisions: listMemoryProfileRevisions(userScope(user.id), 15),
      });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  {
    const m = /^\/api\/account\/memory\/profile\/revisions\/(\d+)\/restore$/.exec(p);
    if (m && method === "POST") {
      try {
        const profile = restoreMemoryProfileRevision(userScope(user.id), Number(m[1]), "user");
        hub.memoryChanged(user.id);
        sendJson(res, 200, { profile, revisions: listMemoryProfileRevisions(userScope(user.id), 15) });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }
  }
  if (p === "/api/account/memory/profile" && method === "DELETE") {
    clearMemoryProfile(userScope(user.id));
    hub.memoryChanged(user.id);
    sendJson(res, 200, { ok: true, profile: readMemoryProfile(userScope(user.id)), revisions: [] });
    return;
  }
  if (p === "/api/system/backup" && method === "GET") {
    if (!isAdmin(user)) throw new HttpError(403, "只有管理员能查看备份");
    sendJson(res, 200, backupStatus());
    return;
  }
  if ((p === "/api/account/memory/backup" || p === "/api/system/backup") && method === "POST") {
    if (!isAdmin(user)) throw new HttpError(403, "只有管理员能备份");
    try {
      await backupNow();
    } catch (err) {
      throw new HttpError(500, err instanceof Error ? err.message : String(err));
    }
    sendJson(res, 200, backupStatus());
    return;
  }
  if (p === "/api/system/backup/config" && method === "PUT") {
    if (!isAdmin(user)) throw new HttpError(403, "只有管理员能修改备份配置");
    const body = await readJsonBody<Record<string, unknown>>(req, 65_536);
    const current = config();
    let nextBackup;
    try {
      nextBackup = mergeBackupConfigPatch(current.backup, body ?? {});
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    const nextCfg = structuredClone(current);
    nextCfg.backup = nextBackup;
    saveConfig(nextCfg);
    pruneBackupSyncState(new Set(nextBackup.targets.map((t) => t.id)));
    sendJson(res, 200, backupStatus());
    return;
  }
  if (p === "/api/system/backup/sync" && method === "POST") {
    if (!isAdmin(user)) throw new HttpError(403, "只有管理员能同步备份");
    const body = await readJsonBody<{ targetId?: unknown; force?: unknown }>(req, 16_384);
    const targetId = typeof body?.targetId === "string" && body.targetId.trim() ? body.targetId.trim() : undefined;
    const force = body?.force === true;
    const results = await syncBackupsNow({ targetId, force });
    sendJson(res, 200, { results, status: backupStatus() });
    return;
  }
  if (p === "/api/system/backup/test" && method === "POST") {
    if (!isAdmin(user)) throw new HttpError(403, "只有管理员能测试备份存储");
    const body = await readJsonBody<Record<string, unknown>>(req, 16_384);
    const existing = typeof body?.id === "string"
      ? config().backup.targets.find((t) => t.id === body.id)
      : undefined;
    let target;
    try {
      target = parseBackupTarget(body ?? {}, existing);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    try {
      const result = await testBackupTarget(target);
      sendJson(res, 200, result);
    } catch (err) {
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (p === "/api/system/backup/download" && method === "GET") {
    if (!isAdmin(user)) throw new HttpError(403, "只有管理员能下载备份");
    const name = url.searchParams.get("name") ?? "";
    const filePath = resolveLocalBackupFile(name);
    if (!filePath) throw new HttpError(404, "备份文件不存在");
    const st = fs.statSync(filePath);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(st.size),
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "private, no-store",
    });
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
    return;
  }
  if (p === "/api/account/memory/items" && method === "GET") {
    const view = url.searchParams.get("view");
    if (view !== "archive" && view !== "trash") throw new HttpError(400, "view 只能是 archive 或 trash");
    sendJson(res, 200, { items: listMemoryItems(user.id, view) });
    return;
  }
  if (p === "/api/account/memory/log" && method === "GET") {
    const before = Number(url.searchParams.get("before"));
    sendJson(res, 200, { log: readMemoryLog(user.id, { limit: 30, ...(before > 0 ? { before } : {}) }) });
    return;
  }
  {
    const m = /^\/api\/account\/memory\/log\/(\d+)\/undo$/.exec(p);
    if (m && method === "POST") {
      sendJson(res, 200, memoryOp(user.id, () => undoMemoryChange(user.id, Number(m[1]))));
      return;
    }
  }
  if (p === "/api/account/memory/summaries" && method === "GET") {
    const kind = url.searchParams.get("kind");
    const offset = Number(url.searchParams.get("offset")) || 0;
    const rows = listSummaries(user.id, { ...(kind === "conv" || kind === "month" ? { kind } : {}), limit: 30, offset });
    const labels = conversationLabels();
    sendJson(res, 200, {
      summaries: rows
        .filter((s) => s.kind === "month" || !labels.get(s.scope)?.hidden)
        .map((s) => ({ ...s, ...(s.kind === "conv" ? { convTitle: labels.get(s.scope)?.title ?? "" } : {}) })),
    });
    return;
  }
  {
    const m = /^\/api\/account\/memory\/summaries\/(\d+)$/.exec(p);
    if (m && method === "DELETE") {
      sendJson(res, 200, { ok: deleteSummary(user.id, Number(m[1])) });
      return;
    }
  }
  if (p === "/api/account/memory/export" && method === "GET") {
    const body = JSON.stringify({ ...exportMemory(user.id), summaries: exportSummaries(user.id) }, null, 2);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="agent-loft-memory-${localDate(Date.now())}.json"`,
      "Cache-Control": "no-store",
    });
    res.end(body);
    return;
  }
  if (p === "/api/account/history/export" && method === "GET") {
    // 一行一句的 JSONL：聊天记录可能很多，边读边发，不一次读进内存
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="agent-loft-chats-${localDate(Date.now())}.jsonl"`,
      "Cache-Control": "no-store",
    });
    try {
      for (const rows of iterateRecords(user.id)) {
        if (res.destroyed) return;
        const chunk = rows.map((r) => JSON.stringify({ conversation: r.k, agent: r.a, role: r.r === "u" ? "user" : "assistant", text: r.t, at: r.ts })).join("\n");
        if (!res.write(`${chunk}\n`)) await new Promise<void>((resolve) => {
          res.once("drain", resolve);
          res.once("close", resolve);
        });
      }
      res.end();
    } catch (err) {
      // 响应头已经发了，只能断开：对方看到的是下载失败，不是一个缺了后半截的「成功」文件
      console.warn("[记忆] 导出聊天记录失败:", err);
      res.destroy();
    }
    return;
  }
  if (p === "/api/account/memory/import" && method === "POST") {
    const body = await readJsonBody<{ summaries?: unknown }>(req, 50 * 1024 * 1024);
    const result = memoryOp(user.id, () => importMemory(user.id, body));
    let summaries = 0;
    for (const s of Array.isArray(body.summaries) ? (body.summaries as Partial<MemorySummary>[]) : []) {
      if ((s?.kind !== "conv" && s?.kind !== "month") || typeof s.scope !== "string" || typeof s.text !== "string" || !s.text.trim()) continue;
      // 只补没有的：这里已经有的摘要比导入的新
      if (readSummary(user.id, s.kind, s.scope)) continue;
      upsertSummary(user.id, {
        kind: s.kind,
        scope: s.scope,
        title: typeof s.title === "string" ? s.title : "",
        text: s.text,
        ...(typeof s.project === "string" ? { project: s.project } : {}),
        fromTs: Number(s.fromTs) || 0,
        toTs: Number(s.toTs) || 0,
      });
      summaries++;
    }
    sendJson(res, 200, { ...result, summaries });
    return;
  }
  if (p === "/api/account/memory/curate" && method === "POST") {
    // 「现在整理」：聊完了的对话合起来整理一次。要等模型回来，可能要几十秒
    const log = await curateNow(user.id);
    sendJson(res, 200, log);
    return;
  }
  if (p === "/api/account/memory/consolidate" && method === "POST") {
    // 「现在整顿」：通读现有存量记忆，合并碎片、清理重复和过时条目
    const log = await consolidateNow(user.id);
    sendJson(res, 200, log);
    return;
  }
  if (p === "/api/account/memory" && method === "PUT") {
    const body = await readJsonBody<{ enabled?: boolean; about?: string; curate?: Partial<CurateSettings>; chatHistory?: boolean }>(req);
    if (body.curate && typeof body.curate === "object" && typeof body.curate.agent === "string" && body.curate.agent !== "auto" && !canUseExpert(user.id, body.curate.agent)) {
      throw new HttpError(403, "当前账号无权使用该引擎进行记忆整理");
    }
    sendJson(
      res,
      200,
      memoryOp(user.id, () =>
        setMemoryOptions(user.id, {
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(typeof body.about === "string" ? { about: body.about } : {}),
          ...(body.curate && typeof body.curate === "object" ? { curate: body.curate } : {}),
          ...(typeof body.chatHistory === "boolean" ? { chatHistory: body.chatHistory } : {}),
        }),
        typeof body.enabled === "boolean" || typeof body.about === "string" || typeof body.chatHistory === "boolean",
      ),
    );
    return;
  }
  if (p === "/api/account/history" && method === "GET") {
    // 只给数量：索引里有多少句、来自多少段对话
    sendJson(res, 200, countRecords(user.id));
    return;
  }
  if (p === "/api/account/history" && method === "DELETE") {
    // 清掉聊天记录索引。不再回填：清了就是不想让以前的聊天被搜到，只记以后的
    purgeHistory(user.id);
    // 摘要是从聊天记录写出来的，一起清
    purgeSummaries(user.id);
    writeMeta(user.id, { backfilled: true, extracted: {} });
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === "/api/account/memory" && method === "DELETE") {
    memoryOp(user.id, () => clearMemory(user.id));
    sendJson(res, 200, readMemory(user.id));
    return;
  }
  if (p === "/api/account/memory/items" && method === "POST") {
    const body = await readJsonBody<{ text?: string; kind?: string; tier?: string }>(req);
    const kind = body.kind !== undefined ? normalizeKind(body.kind) : undefined;
    const tier = body.tier === "core" || body.tier === "active" ? body.tier : undefined;
    sendJson(
      res,
      200,
      memoryOp(user.id, () =>
        addMemoryItem(user.id, String(body.text ?? ""), "user", {
          ...(kind ? { kind } : {}),
          ...(tier ? { tier } : {}),
        }),
      ),
    );
    return;
  }
  {
    const evMatch = /^\/api\/account\/memory\/items\/(m_[a-f0-9]+)\/evidence$/.exec(p);
    if (evMatch && method === "GET") {
      const detail = getMemoryItemEvidence(userScope(user.id), evMatch[1]!);
      if (!detail) throw new HttpError(404, "这条记忆不存在");
      sendJson(res, 200, detail);
      return;
    }
    const m = /^\/api\/account\/memory\/items\/(m_[a-f0-9]+)$/.exec(p);
    if (m && method === "PATCH") {
      const body = await readJsonBody<{ text?: string; tier?: string; kind?: string }>(req);
      const tier = body.tier === "core" || body.tier === "active" || body.tier === "archive" ? body.tier : undefined;
      if (body.tier !== undefined && !tier) throw new HttpError(400, "tier 只能是 core、active 或 archive");
      const kind = body.kind !== undefined ? normalizeKind(body.kind) : undefined;
      sendJson(
        res,
        200,
        memoryOp(user.id, () => {
          if (tier) setMemoryTier(user.id, m[1]!, tier);
          if (typeof body.text === "string" || kind) {
            const cur = getMemoryItem(user.id, m[1]!);
            return updateMemoryItem(user.id, m[1]!, typeof body.text === "string" ? body.text : (cur?.text ?? ""), {
              ...(kind ? { kind } : {}),
            });
          }
          return getMemoryItem(user.id, m[1]!);
        }),
      );
      return;
    }
    if (m && method === "DELETE") {
      // ?purge=1：回收站里的彻底删除，连改动记录一起；否则进回收站
      const purge = url.searchParams.get("purge") === "1";
      sendJson(res, 200, { ok: !!memoryOp(user.id, () => (purge ? purgeMemoryItem(user.id, m[1]!) : removeMemoryItem(user.id, m[1]!))) });
      return;
    }
    const restore = /^\/api\/account\/memory\/items\/(m_[a-f0-9]+)\/restore$/.exec(p);
    if (restore && method === "POST") {
      sendJson(res, 200, memoryOp(user.id, () => restoreMemoryItem(user.id, restore[1]!)));
      return;
    }
  }

  // ----- 我的飞书账号绑定 -----
  if (p === "/api/account/feishu" && method === "GET") {
    sendJson(res, 200, {
      links: feishuLinksOf(user.id),
      // 能私聊的机器人（发 /bind 用）。机器人的配置细节照旧只给管理员
      bots: config().feishu.bots.filter((b) => b.enabled).map((b) => ({ id: b.id, name: b.name })),
    });
    return;
  }
  if (p === "/api/account/feishu/code" && method === "POST") {
    sendJson(res, 200, createLinkCode(user.id));
    return;
  }
  if (p === "/api/account/feishu" && method === "DELETE") {
    const body = await readJsonBody<{ botId?: string; openId?: string }>(req);
    const botId = String(body.botId ?? "");
    const ok = unlink(botId, String(body.openId ?? ""), user.id);
    if (ok) releaseFeishuChats(user.id, botId);
    sendJson(res, 200, { ok, links: feishuLinksOf(user.id) });
    return;
  }

  // ----- 我的微信 ClawBot -----
  if (p === "/api/account/weixin" && method === "GET") {
    sendJson(res, 200, weixinAccountView(user.id));
    return;
  }
  if (p === "/api/account/weixin" && method === "PATCH") {
    if (!getWeixinAccount(user.id)) throw new HttpError(409, "请先扫码连接微信");
    const body = await readJsonBody<{ expert?: unknown; botId?: unknown; convKey?: unknown }>(req);
    if ("botId" in body || "convKey" in body) {
      const botId = typeof body.botId === "string" ? body.botId.trim() : "";
      if (!botId) {
        patchWeixinAccount(user.id, { boundBotId: undefined, boundConvKey: undefined });
        sendJson(res, 200, { ...weixinAccountView(user.id), message: "已解除 Bot 绑定，微信消息将回到普通微信对话" });
        return;
      }
      const found = getBotForUser(user.id, botId);
      if (!found) throw new HttpError(404, "找不到该 Bot，或你没有使用权限");
      const issue = botUnavailableReason(found.bot, hub.enabledAgents().map((d) => d.id));
      if (issue) throw new HttpError(409, `该 Bot 当前不可用：${issue}`);
      let targetConvKey = typeof body.convKey === "string" && body.convKey.trim() ? body.convKey.trim() : undefined;
      if (targetConvKey) {
        const targetConv = getConversation(targetConvKey);
        if (!targetConv || targetConv.hidden || targetConv.botId !== found.bot.id || !canAccessBotConv(user, targetConv)) {
          throw new HttpError(400, "所选 Bot 对话无效或无权访问");
        }
      } else {
        targetConvKey = ensureDefaultConvKeyForMember(found.bot, found.membership);
      }
      patchWeixinAccount(user.id, { boundBotId: found.bot.id, boundConvKey: targetConvKey });
      sendJson(res, 200, { ...weixinAccountView(user.id), message: `已将微信 ClawBot 绑定到「${found.bot.name}」` });
      return;
    }
    const { choices } = weixinExpertChoices(user.id);
    if (typeof body.expert !== "string" || !choices.some((e) => e.id === body.expert)) throw new HttpError(400, "请选择一个可用的专家");
    const allowed = await ensureWeixinConversation(user.id);
    if (!allowed) throw new HttpError(409, "你现在没有可用的专家");
    const message = await hub.setExpert(weixinKey(user.id), body.expert, allowed);
    const conv = getConversation(weixinKey(user.id));
    if ((conv?.expert ?? conv?.agent) !== body.expert) throw new HttpError(409, message);
    sendJson(res, 200, { ...weixinAccountView(user.id), message });
    return;
  }
  if (p === "/api/account/weixin" && method === "DELETE") {
    removeWeixinAccount(user.id);
    sendJson(res, 200, weixinAccountView(user.id));
    return;
  }
  if (p === "/api/account/weixin/login" && method === "POST") {
    try {
      sendJson(res, 200, await startWeixinLogin(user.id));
    } catch (err) {
      throw new HttpError(502, `连接微信失败：${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  const weixinLogin = /^\/api\/account\/weixin\/login\/([a-f0-9]+)(\/verify)?$/.exec(p);
  if (weixinLogin) {
    const id = weixinLogin[1]!;
    if (weixinLogin[2] && method === "POST") {
      const body = await readJsonBody<{ code?: unknown }>(req);
      const code = String(body.code ?? "").trim();
      if (!/^\d{1,12}$/.test(code)) throw new HttpError(400, "请输入手机微信上显示的数字");
      if (!submitWeixinVerifyCode(id, user.id, code)) throw new HttpError(409, "现在不需要输入数字，或者这次连接已经结束");
      sendJson(res, 200, { ok: true });
      return;
    }
    if (!weixinLogin[2] && method === "GET") {
      const login = weixinLoginStatus(id, user.id);
      if (!login) throw new HttpError(404, "这次连接已结束，请重新开始");
      sendJson(res, 200, login);
      return;
    }
    if (!weixinLogin[2] && method === "DELETE") {
      cancelWeixinLogin(id, user.id);
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  // 修改自己的登录名：只允许改名称，沿用现有设备和会话归属。
  if (p === "/api/account" && method === "PATCH") {
    const body = await readJsonBody<{ name?: unknown }>(req);
    if (typeof body.name !== "string") throw new HttpError(400, "请填写账号名称");
    const updated = userOp(() => patchUser(user.id, { name: body.name as string }));
    sendJson(res, 200, { user: publicMe(updated) });
    return;
  }

  // ----- 用户管理（管理员） -----
  if (p === "/api/users" && method === "GET") {
    const devices = listWebSessions();
    sendJson(res, 200, {
      users: listUsers().map((u) => ({
        ...u,
        devices: devices.filter((d) => d.userId === u.id).length,
        // 只给数量：管理员不能看成员的记忆和绑定的是哪个飞书账号
        feishuLinks: listLinks(u.id).length,
      })),
      me: user.id,
      resources: {
        experts: availableExperts(user.id).filter((e) => e.shared).map((e) => ({ id: e.id, name: e.name })),
        agents: AGENT_IDS.filter(id => !accountBoundEngine(id)).map((id) => ({ id, name: hub.label(id) })),
        servers: config().servers.list.map(({ id, name }) => ({ id, name })),
      },
    });
    return;
  }
  {
    // 管理员能做的只有「清掉」：清空某人的记忆、解除某人的飞书绑定。看不到内容
    const m = /^\/api\/users\/([A-Za-z0-9_]+)\/(memory|feishu)$/.exec(p);
    if (m && method === "DELETE") {
      const id = m[1]!;
      if (!getUser(id)) throw new HttpError(404, "用户不存在");
      if (m[2] === "memory") {
        clearMemory(id);
        hub.memoryChanged(id);
        sendJson(res, 200, { ok: true });
      } else {
        const n = unlinkUser(id);
        releaseFeishuChats(id);
        sendJson(res, 200, { ok: true, removed: n });
      }
      return;
    }
  }
  if (p === "/api/users" && method === "POST") {
    const body = await readJsonBody<{
      name?: string;
      password?: string;
      role?: Role;
      remote?: boolean;
      files?: boolean;
      gitRemote?: boolean;
      deviceBrowser?: boolean;
      deviceDesktop?: boolean;
      permissions?: unknown;
    }>(req);
    sendJson(
      res,
      200,
      userOp(() =>
        createUser({
          name: String(body.name ?? ""),
          password: String(body.password ?? ""),
          role: body.role === "admin" ? "admin" : "member",
          ...(typeof body.remote === "boolean" ? { remote: body.remote } : {}),
          ...(typeof body.files === "boolean" ? { files: body.files } : {}),
          ...(typeof body.gitRemote === "boolean" ? { gitRemote: body.gitRemote } : {}),
          ...(typeof body.deviceBrowser === "boolean" ? { deviceBrowser: body.deviceBrowser } : {}),
          ...(typeof body.deviceDesktop === "boolean" ? { deviceDesktop: body.deviceDesktop } : {}),
          ...(body.permissions !== undefined ? { permissions: body.permissions } : {}),
        }),
      ),
    );
    return;
  }
  const userMatch = /^\/api\/users\/([A-Za-z0-9_]+)$/.exec(p);
  if (userMatch) {
    const id = userMatch[1]!;
    if (!getUser(id)) throw new HttpError(404, "用户不存在");
    if (method === "PATCH") {
      const body = await readJsonBody<{
        name?: string;
        role?: Role;
        disabled?: boolean;
        password?: string;
        remote?: boolean;
        files?: boolean;
        gitRemote?: boolean;
        deviceBrowser?: boolean;
        deviceDesktop?: boolean;
        permissions?: unknown;
      }>(req);
      if (id === user.id && (body.disabled === true || (body.role !== undefined && body.role !== "admin"))) {
        throw new HttpError(400, "不能停用自己，也不能取消自己的管理员");
      }
      const hadBrowserBefore = canUseDeviceBrowser(getUser(id));
      // 一次改完：密码不合格时别的也不改。重置密码 / 停用会让他的设备全部下线
      const updated = userOp(() =>
        patchUser(id, {
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(body.role === "admin" || body.role === "member" ? { role: body.role } : {}),
          ...(typeof body.disabled === "boolean" ? { disabled: body.disabled } : {}),
          ...(typeof body.password === "string" ? { password: body.password } : {}),
          ...(typeof body.remote === "boolean" ? { remote: body.remote } : {}),
          ...(typeof body.files === "boolean" ? { files: body.files } : {}),
          ...(typeof body.gitRemote === "boolean" ? { gitRemote: body.gitRemote } : {}),
          ...(typeof body.deviceBrowser === "boolean" ? { deviceBrowser: body.deviceBrowser } : {}),
          ...(typeof body.deviceDesktop === "boolean" ? { deviceDesktop: body.deviceDesktop } : {}),
          ...(body.permissions !== undefined ? { permissions: body.permissions } : {}),
        }),
      );
      // 管理员在用户列表里重置了自己的密码：当前这台换个新登录态，别把自己踢出去
      if (id === user.id && typeof body.password === "string") newSession(req, res, user.id);
      // 降级、停用或设备控制权限变更：他活着的会话不能带着旧权限继续，空闲下来按新身份重新拉起
      if (body.role !== undefined || body.disabled !== undefined || body.deviceBrowser !== undefined || body.deviceDesktop !== undefined) {
        hub.memoryChanged(id);
      }
      // 任何导致浏览器控制实际权限丧失的变更（关闭开关、停用账号、降级成员），统一关闭会话并清理用户浏览器配置
      if (hadBrowserBefore && !canUseDeviceBrowser(getUser(id))) purgeUserBrowserProfile(id);
      sendJson(res, 200, updated);
      return;
    }
    if (method === "DELETE") {
      if (id === user.id) throw new HttpError(400, "不能删除自己");
      // 升级前没记主人的推送订阅算在最早的管理员名下：删人之前先记下是谁
      const legacy = legacyOwnerId();
      const removed = userOp(() => removeUser(id));
      removeSubscriptionsOf((owner) => (owner ?? legacy) === id);
      revokeUserSessions(id);
      // 记忆和飞书绑定一起删：不像会话那样转给管理员（见 core/personal.ts）
      releaseFeishuChats(id);
      purgeUserData(id);
      purgeUserBrowserProfile(id);
      hub.memoryChanged(id);
      sendJson(res, 200, removed);
      return;
    }
  }
  if (p === "/api/pairing" && method === "GET") {
    sendJson(res, 200, { pending: listPending(), approved: listApproved() });
    return;
  }
  if (p === "/api/pairing/approve" && method === "POST") {
    const body = await readJsonBody<{ code?: string }>(req);
    const result = approve(String(body.code ?? ""));
    if (!result.ok) throw new HttpError(404, "配对码不存在或已过期");
    sendJson(res, 200, result);
    return;
  }
  if (p === "/api/pairing/revoke" && method === "POST") {
    const body = await readJsonBody<{ channelId?: string; userId?: string }>(req);
    sendJson(res, 200, { ok: revoke(String(body.channelId ?? ""), String(body.userId ?? "")) });
    return;
  }
  if (p === "/api/claude/allowlist" && method === "GET") {
    sendJson(res, 200, listAllowlist());
    return;
  }
  if (p === "/api/claude/allowlist" && method === "PUT") {
    const body = await readJsonBody<{ list?: string[] }>(req);
    setAllowlist(Array.isArray(body.list) ? body.list.map(String) : []);
    sendJson(res, 200, listAllowlist());
    return;
  }
  if (p === "/api/feishu/slash" && method === "GET") {
    sendJson(res, 200, { bots: feishuBots().map((b) => ({ id: b.id, name: b.cfg.name, status: b.slash.status })) });
    return;
  }
  if (p === "/api/feishu/slash/sync" && method === "POST") {
    for (const b of feishuBots()) b.slash.request(0);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === "/api/feishu/targets" && method === "GET") {
    // 「在飞书继续」能选的地方：每个运行中的机器人，以及它聊过的聊天
    const bots = await Promise.all(
      feishuBots().map(async (b) => ({ id: b.id, name: b.cfg.name, state: b.status.state, chats: await b.knownChats() })),
    );
    sendJson(res, 200, { bots });
    return;
  }
  if (p === "/api/feishu/status" && method === "GET") {
    sendJson(res, 200, feishuBots().map((b) => ({ id: b.id, name: b.cfg.name, ...b.status })));
    return;
  }
  if (p === "/api/feishu/test" && method === "POST") {
    const body = await readJsonBody<{ id?: string; appId?: string; appSecret?: string; domain?: string }>(req);
    const old = config().feishu.bots.find((b) => b.id === body.id);
    const secret = !body.appSecret || body.appSecret.startsWith(MASK) ? old?.appSecret : body.appSecret;
    if (!body.appId || !secret) throw new HttpError(400, "缺少 App ID 或 App Secret");
    const probe = await new FeishuClient(body.appId, secret, body.domain === "lark" ? "lark" : "feishu", "测试").probe();
    sendJson(res, 200, probe);
    return;
  }
  if (p === "/api/feishu/register" && method === "POST") {
    const body = await readJsonBody<{ name?: string; agents?: string[]; experts?: unknown; defaultExpert?: unknown; boundBotId?: unknown }>(req);
    let selection: ReturnType<typeof botExpertSelection> | undefined;
    const boundBotId = typeof body.boundBotId === "string" && body.boundBotId.trim() ? body.boundBotId.trim() : undefined;
    if (boundBotId) {
      const targetBot = getBot(boundBotId);
      if (!targetBot || targetBot.archivedAt) throw new HttpError(400, "专属绑定的 Bot 不存在或已删除");
    }
    try {
      if (body.experts !== undefined) selection = botExpertSelection(body.experts, body.defaultExpert);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    sendJson(res, 200, await startRegistration(String(body.name ?? ""), Array.isArray(body.agents) ? body.agents : [], selection, boundBotId));
    return;
  }
  const regMatch = /^\/api\/feishu\/register\/([a-f0-9]+)$/.exec(p);
  if (regMatch && method === "GET") {
    const reg = registrations.get(regMatch[1]!);
    if (!reg) throw new HttpError(404, "注册会话不存在或已过期");
    sendJson(res, 200, { status: reg.status, message: reg.message, botId: reg.botId });
    return;
  }
  if (p === "/api/system" && method === "GET") {
    sendJson(res, 200, {
      version: process.env.npm_package_version ?? "0.1.0",
      node: process.version,
      uptimeMs: Date.now() - startedAt,
      pid: process.pid,
      underSystemd: !!process.env.INVOCATION_ID,
      backup: backupStatus(),
    });
    return;
  }
  if (p === "/api/system/metrics" && method === "GET") {
    const metrics = await getSystemMetrics(config().workspaceRoot);
    sendJson(res, 200, metrics);
    return;
  }
  if (p === "/api/system/restart" && method === "POST") {
    if (!process.env.INVOCATION_ID) throw new HttpError(400, "当前不是以系统服务运行，重启后不会自动拉起。请在终端里手动重启。");
    sendJson(res, 200, { ok: true });
    setTimeout(() => {
      process.emit("SIGTERM", "SIGTERM");
    }, 300);
    return;
  }

  throw new HttpError(404, "没有这个接口");
}
