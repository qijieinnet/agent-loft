// 设置页和微信入站共用当前会话、同一份专家选择与 Bot 绑定解析；切换后保留旧对话。
import {
  botUnavailableReason,
  canAccessBotConv,
  defaultConvKeyForMember,
  ensureDefaultConvKeyForMember,
  getBotForUser,
  listBotsForUser,
  type Bot,
  type BotMember,
} from "../../core/bots.js";
import { hub } from "../../core/hub.js";
import { getConversation } from "../../core/store.js";
import { getUser } from "../../core/users.js";
import { getWeixinAccount, patchWeixinAccount, weixinKey } from "../../core/weixin-accounts.js";

export type WeixinBotChoice = {
  botId: string;
  botName: string;
  convKey: string;
  label: string;
  isShared: boolean;
  role: "main" | "shared" | "dm";
  unavailable?: string;
};

export function weixinExpertChoices(userId: string) {
  const allowed = hub.enabledAgents().map((d) => d.id);
  return { allowed, choices: hub.expertChoices(userId, allowed) };
}

/** 列出当前用户可在微信 ClawBot 接入的所有个人/共享 Bot 对话入口 */
export function weixinBotChoices(userId: string): WeixinBotChoice[] {
  const user = getUser(userId);
  if (!user || user.disabled) return [];
  const enabled = hub.enabledAgents().map((d) => d.id);
  const out: WeixinBotChoice[] = [];
  for (const { bot, membership, members } of listBotsForUser(userId)) {
    const isShared = members.length > 1;
    const unavailable = botUnavailableReason(bot, enabled);
    const addEntry = (convKey: string | undefined, role: "main" | "shared" | "dm", suffix?: string) => {
      if (!convKey || out.some((item) => item.convKey === convKey)) return;
      const conv = getConversation(convKey);
      if (!conv || conv.hidden || !canAccessBotConv(user, conv)) return;
      out.push({
        botId: bot.id,
        botName: bot.name,
        convKey,
        label: suffix ? `${bot.name}（${suffix}）` : bot.name,
        isShared,
        role,
        ...(unavailable ? { unavailable } : {}),
      });
    };
    let primary: string;
    try {
      primary = ensureDefaultConvKeyForMember(bot, membership);
    } catch {
      primary = defaultConvKeyForMember(bot, membership);
    }
    const primaryRole: "main" | "shared" | "dm" =
      primary === bot.sharedConvKey ? "shared" : primary === bot.mainConvKey ? "main" : "dm";
    const hasLegacyShared = !!bot.sharedConvKey && bot.sharedConvKey !== primary;
    addEntry(primary, primaryRole, hasLegacyShared ? (primaryRole === "main" ? "主对话" : "我的私聊") : undefined);
    if (hasLegacyShared) addEntry(bot.sharedConvKey, "shared", "共享对话");
  }
  return out;
}

export type ResolvedWeixinBot =
  | { state: "none" }
  | { state: "stale"; prevBotId: string }
  | { state: "unavailable"; bot: Bot; membership: BotMember; convKey: string; reason: string }
  | { state: "ok"; bot: Bot; membership: BotMember; convKey: string };

/**
 * 解析当前用户微信 ClawBot 绑定的 Bot 目标：
 *   - 未绑定：state="none"
 *   - Bot 已被删或用户失去成员权限：state="stale"（调用方可按需自动解绑）
 *   - Bot 存在且有权限，但底层专家/引擎不可用：state="unavailable"（不静默退回其他专家）
 *   - 一切正常：state="ok"
 */
export function resolveWeixinBoundBot(userId: string): ResolvedWeixinBot {
  const account = getWeixinAccount(userId);
  if (!account?.boundBotId) return { state: "none" };
  const user = getUser(userId);
  if (!user || user.disabled) return { state: "stale", prevBotId: account.boundBotId };
  const found = getBotForUser(userId, account.boundBotId);
  if (!found) return { state: "stale", prevBotId: account.boundBotId };
  const { bot, membership } = found;

  let convKey = account.boundConvKey;
  if (convKey) {
    const conv = getConversation(convKey);
    if (!conv || conv.hidden || conv.botId !== bot.id || !canAccessBotConv(user, conv)) {
      convKey = undefined;
    }
  }
  if (!convKey) {
    try {
      convKey = ensureDefaultConvKeyForMember(bot, membership);
    } catch {
      convKey = defaultConvKeyForMember(bot, membership);
    }
  }
  const conv = getConversation(convKey);
  if (!conv || conv.hidden || !canAccessBotConv(user, conv)) {
    return { state: "stale", prevBotId: account.boundBotId };
  }

  const enabled = hub.enabledAgents().map((d) => d.id);
  const reason = botUnavailableReason(bot, enabled);
  if (reason) return { state: "unavailable", bot, membership, convKey, reason };
  return { state: "ok", bot, membership, convKey };
}

/** 清理已失效的微信 Bot 绑定（例如 Bot 被删除或成员被移出） */
export function clearStaleWeixinBotBinding(userId: string): boolean {
  const account = getWeixinAccount(userId);
  if (!account?.boundBotId) return false;
  patchWeixinAccount(userId, { boundBotId: undefined, boundConvKey: undefined });
  return true;
}

/** 新会话选第一个可用专家；原专家不可用时换掉。 */
export async function ensureWeixinConversation(userId: string): Promise<string[] | undefined> {
  const { allowed, choices } = weixinExpertChoices(userId);
  const first = choices[0];
  if (!first) return undefined;
  const key = weixinKey(userId);
  const existed = getConversation(key);
  if (!existed) {
    hub.ensure({
      key,
      channel: "weixin",
      channelId: userId,
      defaultAgent: first.engine,
      expert: first.id,
      owner: userId,
    });
  } else if (!choices.some((e) => e.id === (existed.expert ?? existed.agent))) {
    await hub.setExpert(key, first.id, allowed);
  }
  return allowed;
}
