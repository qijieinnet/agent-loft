// 跨 Bot 双向协作委托（Request-Reply & Async Handoff）：
//   - 允许任意 Bot 发现当前用户有权使用的其他专业 Bot（查看其职责、权限级别、可用备忘录）；
//   - 经用户审批卡确认后，以目标 Bot 自身的专家配置、权限、MCP、技能与备忘录权限执行查询/子任务；
//   - 默认 wait=true 同步等待目标 Bot 完成，并将结果直接回传给发起方 Bot 继续汇总；
//   - 内置调用链深度上限（<=2）与环路拦截（防止 A→B→A 死循环），支持隔离会话执行不打断目标 Bot 主聊；
//   - 严守多人权限边界：只能委托本人有权访问的 Bot，且只转发明确指令，绝不泄露原对话私人记忆。
import crypto from "node:crypto";
import { recordBotActivity } from "./bot-activity.js";
import {
  botUnavailableReason,
  defaultConvKeyForMember,
  getBot,
  getBotForUser,
  listBotsForUser,
  type Bot,
} from "./bots.js";
import { wrapContext } from "./expert-prompt.js";
import { ACCESS_LABEL, getExpert, isBuiltin } from "./experts.js";
import { hub, type EventEnvelope } from "./hub.js";
import { memoAccessFor, memoSources } from "./memo-sources.js";
import { ensureConversation, flushStore, getConversation, updateConversation } from "./store.js";
import { formatDateTime, serverTimeZone } from "./task-schedule.js";
import { getUser } from "./users.js";

export const DELEGATION_MAX_DEPTH = 2;
export const DELEGATION_DEFAULT_TIMEOUT_MS = 120 * 60_000;
export const DELEGATION_MAX_TIMEOUT_MS = 120 * 60_000;
export const DELEGATION_RESULT_MAX_CHARS = 16_000;

type ActiveChain = { depth: number; chain: string[] };

/** 服务端签发的跨 Bot 委托授权凭据（绑定目标会话 key，供目标 Bot 通过 HMAC 鉴权的 MCP 工具核验） */
export type DelegationGrant = {
  grantId: string;
  targetConvKey: string;
  fromBotId: string;
  fromBotName: string;
  targetBotId: string;
  targetBotName: string;
  requesterId: string;
  requesterName: string;
  requesterIsOwner: boolean;
  approvedViaCard: boolean;
  approvedAt: number;
  mode: "isolated" | "main";
  instruction: string;
};

/** 正在执行的委托目标会话 → 调用链上下文，用于防循环与深度限制 */
const activeChains = new Map<string, ActiveChain>();

/** 正在执行的委托目标会话 → 服务端权威授权凭据（不可由消息文本伪造） */
const delegationGrants = new Map<string, DelegationGrant>();

/** 查询目标会话当前有效的跨 Bot 授权凭据 */
export function getDelegationGrant(convKey: string): DelegationGrant | undefined {
  return delegationGrants.get(convKey);
}

export type DelegatableBotInfo = {
  id: string;
  name: string;
  expertName: string;
  accessLabel: string;
  soul: string;
  isShared: boolean;
  writableMemos: string[];
  readableMemos: string[];
};

/** 列出当前用户在发起对话之外有权委托的其他可用 Bot（附带能力/权限/备忘录提示） */
export function listDelegatableBots(userId: string, excludeBotId: string): DelegatableBotInfo[] {
  const enabled = hub.enabledAgents().map((d) => d.id);
  const sources = memoSources(userId);
  const out: DelegatableBotInfo[] = [];

  for (const { bot, members } of listBotsForUser(userId)) {
    if (bot.id === excludeBotId) continue;
    if (botUnavailableReason(bot, enabled)) continue;
    const ex = isBuiltin(bot.expertId) ? undefined : getExpert(bot.expertId);
    const expertName = ex ? ex.name : hub.label(bot.expertId);
    const accessLabel = ex ? ACCESS_LABEL[ex.access] : bot.tools ? "Bot 指定的技能与 MCP" : "引擎默认配置";
    const readableMemos: string[] = [];
    const writableMemos: string[] = [];
    for (const s of sources) {
      const acc = memoAccessFor(s, bot.expertId);
      if (acc === "write") writableMemos.push(s.name);
      else if (acc === "read") readableMemos.push(s.name);
    }
    out.push({
      id: bot.id,
      name: bot.name,
      expertName,
      accessLabel,
      soul: bot.soul,
      isShared: members.length > 1 || !!bot.sharedConvKey,
      writableMemos,
      readableMemos,
    });
  }
  return out;
}

/** 查询当前会话所处的委托调用链（非委托会话 depth=0） */
export function delegationChainOf(convKey: string, currentBotId: string): ActiveChain {
  return activeChains.get(convKey) ?? { depth: 0, chain: [currentBotId] };
}

/** 校验目标 Bot 是否允许被本次委托（存在性、权限、可用性、深度上限与防环路） */
export function validateDelegation(params: {
  userId: string;
  fromConvKey: string;
  fromBotId: string;
  targetBotId: string;
}): { target: Bot; targetInfo: DelegatableBotInfo; nextChain: ActiveChain } {
  const { userId, fromConvKey, fromBotId, targetBotId } = params;
  if (targetBotId === fromBotId) throw new Error("不能委托给当前 Bot 自己。");
  const cur = delegationChainOf(fromConvKey, fromBotId);
  if (cur.chain.includes(targetBotId)) {
    throw new Error(`检测到循环委托（调用链：${[...cur.chain, targetBotId].join(" → ")}），已拒绝。`);
  }
  if (cur.depth >= DELEGATION_MAX_DEPTH) {
    throw new Error(`跨 Bot 委托嵌套已达上限（最多 ${DELEGATION_MAX_DEPTH} 层），请直接汇总现有信息或让用户处理。`);
  }
  const found = getBotForUser(userId, targetBotId);
  if (!found) throw new Error("找不到目标 Bot，或当前用户无权使用该 Bot。");
  const enabled = hub.enabledAgents().map((d) => d.id);
  const unavailable = botUnavailableReason(found.bot, enabled);
  if (unavailable) throw new Error(`目标 Bot 当前不可用：${unavailable}`);

  const info = listDelegatableBots(userId, fromBotId).find((b) => b.id === targetBotId);
  if (!info) throw new Error("目标 Bot 当前不可委托。");
  return {
    target: found.bot,
    targetInfo: info,
    nextChain: { depth: cur.depth + 1, chain: [...cur.chain, targetBotId] },
  };
}

export type DelegationRunParams = {
  userId: string;
  fromConvKey: string;
  fromBotId: string;
  targetBotId: string;
  instruction: string;
  wait?: boolean;
  mode?: "isolated" | "main";
  timeoutMs?: number;
  /** 仅当调用方已完成平台跨 Bot 授权卡用户确认后才允许置为 true */
  approvedViaCard?: boolean;
};

export type DelegationResult = {
  ok: boolean;
  mode: "isolated" | "main";
  waited: boolean;
  targetBotId: string;
  targetBotName: string;
  targetConvKey: string;
  reply?: string;
  error?: string;
  timedOut?: boolean;
};

/**
 * 执行一次跨 Bot 委托（调用前必须已由调用方完成用户审批卡确认）：
 *   - mode="isolated"（默认）：新建临时隔离会话（botRole="delegation"），不打断目标 Bot 主聊；
 *   - mode="main"：发往目标 Bot 的主对话 / 共享对话；
 *   - wait=true（默认）：监听 Hub 事件流同步等待目标 Bot 完成本轮并把结果直接返回给发起方。
 */
export async function executeBotDelegation(params: DelegationRunParams): Promise<DelegationResult> {
  const { userId, fromConvKey, fromBotId, targetBotId, instruction } = params;
  const wait = params.wait !== false;
  const mode: "isolated" | "main" = params.mode === "main" ? "main" : "isolated";
  const timeoutMs = Math.max(5_000, Math.min(DELEGATION_MAX_TIMEOUT_MS, params.timeoutMs ?? DELEGATION_DEFAULT_TIMEOUT_MS));

  const { target, nextChain } = validateDelegation({ userId, fromConvKey, fromBotId, targetBotId });
  const sourceBot = getBot(fromBotId);
  const found = getBotForUser(userId, targetBotId)!;
  const user = getUser(userId);
  if (!user || user.disabled) throw new Error("账号已停用。");

  let targetConvKey: string;
  if (mode === "main") {
    targetConvKey = defaultConvKeyForMember(target, found.membership);
  } else {
    const baseConv = getConversation(target.mainConvKey);
    const ex = isBuiltin(target.expertId) ? undefined : getExpert(target.expertId);
    const engine = target.engine ?? baseConv?.agent ?? ex?.engine ?? target.expertId;
    targetConvKey = `web:bot-dlg-${crypto.randomBytes(6).toString("hex")}`;
    // 隔离委托会话归属发起用户（保证授权卡与可见性正确）；如果是共享 Bot 且非所有者调用，后续记忆层会按共享隔离处理
    ensureConversation({
      key: targetConvKey,
      channel: "web",
      channelId: "web",
      agent: engine,
      ...(ex ? { expert: ex.id } : baseConv?.expert ? { expert: baseConv.expert } : {}),
      ...(baseConv?.cwd ? { cwd: baseConv.cwd } : {}),
      owner: userId,
      title: `${target.name} · 协助「${sourceBot?.name ?? "Bot"}」`,
      botId: target.id,
      botRole: "delegation",
    });
    updateConversation(targetConvKey, { titleAuto: false });
    flushStore();
  }

  const sourceName = sourceBot?.name ?? fromBotId;
  const isOwner = userId === target.owner;
  const approvedViaCard = params.approvedViaCard === true;
  const grant: DelegationGrant = {
    grantId: `dlg_${crypto.randomBytes(6).toString("hex")}`,
    targetConvKey,
    fromBotId,
    fromBotName: sourceName,
    targetBotId: target.id,
    targetBotName: target.name,
    requesterId: user.id,
    requesterName: user.name,
    requesterIsOwner: isOwner,
    approvedViaCard,
    approvedAt: Date.now(),
    mode,
    instruction,
  };
  const releaseGrant = () => {
    if (delegationGrants.get(targetConvKey)?.grantId === grant.grantId) {
      delegationGrants.delete(targetConvKey);
    }
  };
  delegationGrants.set(targetConvKey, grant);

  const approvalContext = wrapContext([
    `当前服务端时间：${formatDateTime(grant.approvedAt)}（${serverTimeZone()}），涉及「今天 / 本月 / 近期 / 历史区间」等时间判断一律以此为准。`,
    `跨 Bot 委托凭据：grant_id=${grant.grantId}，来源 Bot「${sourceName}」，发起人「${user.name}」（${isOwner ? "本 Bot 所有者本人" : "本共享 Bot 成员"}），平台跨 Bot 授权卡状态：${approvedViaCard ? "已通过" : "未确认"}。`,
    "请先调用只读工具 `bot_verify_delegation` 向 agent-loft 服务端核验当前会话的授权凭据与批准范围；核验返回 `verified: true` 且 `approved_via_card: true` 后，请按核验确认的身份与权限完成上述请求并直接返回结果（共享成员仅限共享资料，严禁泄露所有者私人记忆）。",
  ]);

  const promptText = [
    `【跨 Bot 协助请求 · 来自「${sourceName}」】`,
    "",
    instruction,
    "",
    approvalContext,
  ].join("\n");

  const origin = {
    channel: "bot-delegate",
    channelId: fromBotId,
    name: `${user.name}（经 ${sourceBot?.name ?? "Bot"} 委托）`,
  };

  if (!wait) {
    const onAsyncDone = (env: EventEnvelope) => {
      if (env.key !== targetConvKey) return;
      if (env.ev.type === "result" || env.ev.type === "error") {
        clearTimeout(asyncTimer);
        hub.off("event", onAsyncDone);
        releaseGrant();
      }
    };
    const asyncTimer = setTimeout(() => {
      hub.off("event", onAsyncDone);
      releaseGrant();
    }, timeoutMs);
    asyncTimer.unref?.();
    hub.on("event", onAsyncDone);
    try {
      hub.send(targetConvKey, { text: promptText, attachments: [] }, origin);
    } catch (err) {
      clearTimeout(asyncTimer);
      hub.off("event", onAsyncDone);
      releaseGrant();
      throw err;
    }
    recordBotActivity({
      botId: fromBotId,
      convKey: fromConvKey,
      actor: `user:${userId}`,
      kind: "delegation",
      summary: `异步委托给「${target.name}」`,
      detail: instruction.slice(0, 400),
      outcome: "ok",
    });
    return {
      ok: true,
      mode,
      waited: false,
      targetBotId: target.id,
      targetBotName: target.name,
      targetConvKey,
    };
  }

  // 同步等待目标 Bot 完成本轮并返回结果
  activeChains.set(targetConvKey, nextChain);
  return new Promise<DelegationResult>((resolve) => {
    let settled = false;
    const finish = (res: DelegationResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      hub.off("event", onEvent);
      activeChains.delete(targetConvKey);
      releaseGrant();
      recordBotActivity({
        botId: fromBotId,
        convKey: fromConvKey,
        actor: `user:${userId}`,
        kind: "delegation",
        summary: `委托「${target.name}」${res.ok ? "完成" : res.timedOut ? "超时" : "失败"}`,
        detail: (res.ok ? res.reply : res.error)?.slice(0, 400),
        outcome: res.ok ? "ok" : "failed",
      });
      resolve(res);
    };

    const onEvent = (env: EventEnvelope) => {
      if (env.key !== targetConvKey) return;
      if (env.ev.type === "result") {
        const raw = env.ev.text.trim();
        const reply =
          raw.length > DELEGATION_RESULT_MAX_CHARS
            ? `${raw.slice(0, DELEGATION_RESULT_MAX_CHARS)}\n\n（回复较长已截断，完整记录见会话 ${targetConvKey}）`
            : raw;
        hub.emitEvent(fromConvKey, {
          type: "notice",
          text: `🤝 已收到 Bot「${target.name}」的协助回复（${reply.slice(0, 120)}${reply.length > 120 ? "…" : ""}）`,
        });
        finish({
          ok: true,
          mode,
          waited: true,
          targetBotId: target.id,
          targetBotName: target.name,
          targetConvKey,
          reply: reply || "（目标 Bot 未返回文字内容）",
        });
      } else if (env.ev.type === "error") {
        finish({
          ok: false,
          mode,
          waited: true,
          targetBotId: target.id,
          targetBotName: target.name,
          targetConvKey,
          error: env.ev.message,
        });
      }
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        mode,
        waited: true,
        timedOut: true,
        targetBotId: target.id,
        targetBotName: target.name,
        targetConvKey,
        error: `等待 Bot「${target.name}」回复超时（可能正在等待审批或耗时较长），可在会话 ${targetConvKey} 查看进展。`,
      });
    }, timeoutMs);
    timer.unref?.();

    hub.on("event", onEvent);
    try {
      hub.send(targetConvKey, { text: promptText, attachments: [] }, origin);
    } catch (err) {
      finish({
        ok: false,
        mode,
        waited: true,
        targetBotId: target.id,
        targetBotName: target.name,
        targetConvKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
