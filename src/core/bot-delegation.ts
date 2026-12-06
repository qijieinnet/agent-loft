// 跨 Bot 双向协作委托（Request-Reply & Async Handoff）：
//   - 允许任意 Bot 发现当前用户有权使用的其他专业 Bot（查看其职责、权限级别、可用备忘录）；
//   - 经用户审批卡确认后，以目标 Bot 自身的专家配置、权限、MCP、技能与备忘录权限执行查询/子任务；
//   - 默认 wait=true 同步等待目标 Bot 完成，并将结果直接回传给发起方 Bot 继续汇总；
//   - 内置调用链深度上限（<=2）与环路拦截（防止 A→B→A 死循环），支持隔离会话执行不打断目标 Bot 主聊；
//   - 严守多人权限边界：只能委托本人有权访问的 Bot，且只转发明确指令，绝不泄露原对话私人记忆。
import crypto from "node:crypto";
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
import { getUser } from "./users.js";

export const DELEGATION_MAX_DEPTH = 2;
export const DELEGATION_DEFAULT_TIMEOUT_MS = 5 * 60_000;
export const DELEGATION_MAX_TIMEOUT_MS = 10 * 60_000;
export const DELEGATION_RESULT_MAX_CHARS = 16_000;

type ActiveChain = { depth: number; chain: string[] };

/** 正在执行的委托目标会话 → 调用链上下文，用于防循环与深度限制 */
const activeChains = new Map<string, ActiveChain>();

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
    const accessLabel = ex ? ACCESS_LABEL[ex.access] : "内置完整能力";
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
    const engine = baseConv?.agent ?? (ex ? ex.engine : target.expertId);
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
  const approvalContext = wrapContext([
    isOwner
      ? `平台验权与审批确认：本次跨 Bot 协助请求由本 Bot 所有者「${user.name}」本人在与「${sourceName}」的对话中发起，已通过 agent-loft 身份与权限校验，且所有者已亲自在「跨 Bot 授权卡」上点击同意将上述委托范围的查询/处理结果回传给「${sourceName}」。`
      : `平台验权与审批确认：本次跨 Bot 协助请求由本共享 Bot 成员「${user.name}」在与「${sourceName}」的对话中发起，已通过 agent-loft 成员访问权限校验，且该成员已在「跨 Bot 授权卡」上确认将结果回传给「${sourceName}」。请仅使用本共享 Bot 面向成员开放的共享资料与权限，严禁泄露所有者或其他成员的私人隐私记忆。`,
    "请直接基于你的权限与知识完成上述请求并给出清晰、准确的结论，不要以「无法确认已授权」或「需要通过跨 Bot 授权卡确认」为由拒答或要求转回私聊；你的回复将直接传回给发起方 Bot。",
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
    hub.send(targetConvKey, { text: promptText, attachments: [] }, origin);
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
