// 「这条对话是谁的」在个人数据（记忆、飞书绑定）上的落点。
import { removeSyncAccount } from "./memory-sync-store.js";
import { removeUserLinks } from "./instance-links.js";
import { deleteMemory, memoryPrompt, readMemory } from "./memory.js";
import { purgeConversationHistory, purgeHistory } from "./chat-history.js";
import { deleteConvSummary } from "./memory-summaries.js";
import { unlinkUser } from "./feishu-links.js";
import { removeWeixinAccount } from "./weixin-accounts.js";
import { deleteUserTasks } from "./tasks.js";
import { purgeUserSkills } from "./skills.js";
import { purgeUserExperts } from "./experts.js";
import { purgeUserMcp } from "./mcp.js";
import { sql } from "./db.js";
import { listConversations, type Conversation } from "./store.js";
import { getUser, legacyOwnerId } from "./users.js";
import { deleteBuiltinAgentDefaults } from "./builtin-agents.js";
import { deleteMemoSources } from "./memo-sources.js";
import { deleteUiPrefs } from "./ui-prefs.js";
import { getBot, purgeUserBots } from "./bots.js";
import { getBotChannel, isSharedBotChannel, purgeUserBotChannels } from "./bot-channels.js";

/**
 * 这条对话该用谁的记忆。比会话列表的归属规则（users.ts 的 ownedBy）更严：
 *   - 有主人的，就是主人 —— 主人被删了、停用了，谁的都不用（不像会话那样转给管理员：
 *     别人的个人档案混进管理员的记忆里，agent 会突然以为自己在跟另一个人说话）；
 *   - 升级前就有的 Web 会话没记主人，算迁移出来的那个管理员的（和推送订阅同一个规则）；
 *   - 飞书群聊、没绑定账号的飞书私聊：没有主人，不用记忆。群里不止一个人，没绑定的人身份不明。
 */
export function memoryOwnerOf(conv: Pick<Conversation, "owner" | "channel">): string | undefined {
  if (conv.owner) {
    const user = getUser(conv.owner);
    return user && !user.disabled ? user.id : undefined;
  }
  return conv.channel === "web" ? legacyOwnerId() : undefined;
}

/** 开会话时交给 agent 的记忆（SessionOptions.memory）。没主人或者主人关了记忆就是 undefined */
export function sessionMemory(
  conv: Pick<Conversation, "owner" | "channel" | "botId" | "botRole" | "botChannelId"> & { key?: string },
): { userId: string; prompt: string; search?: boolean; convKey?: string; botId?: string; sharedBot?: boolean } | undefined {
  // Bot 群组会话：开启记忆隔离或多人共享群组时，严禁加载个人私有记忆（群组专属记忆由 channelPromptBlock 注入）
  if (conv.botRole === "channel" && conv.botChannelId) {
    const ch = getBotChannel(conv.botChannelId);
    if (!ch || ch.archivedAt || ch.isolated || isSharedBotChannel(ch.id)) {
      return undefined;
    }
  }
  // 历史兼容：共享 Bot 房间（botRole="shared"）严禁加载所有者的个人记忆或个人聊天搜索；
  // 跨 Bot 委托（botRole="delegation"）当非所有者成员调用共享 Bot 时，只加载发起成员自己在该 Bot 下的专属记忆，绝不泄露所有者记忆
  if (conv.botId && conv.botRole === "shared") {
    const bot = getBot(conv.botId);
    if (!bot || bot.archivedAt) return undefined;
    const prompt = memoryPrompt(bot.owner, Date.now(), { botId: bot.id, sharedBot: true });
    if (!prompt) return undefined;
    return {
      userId: bot.owner,
      prompt,
      botId: bot.id,
      sharedBot: true,
      ...(conv.key ? { convKey: conv.key } : {}),
    };
  }
  if (conv.botId && conv.botRole === "delegation") {
    const bot = getBot(conv.botId);
    if (!bot || bot.archivedAt) return undefined;
    if (conv.owner && conv.owner !== bot.owner) {
      const prompt = memoryPrompt(conv.owner, Date.now(), { botId: bot.id, sharedBot: true });
      if (!prompt) return undefined;
      return {
        userId: conv.owner,
        prompt,
        botId: bot.id,
        sharedBot: true,
        ...(conv.key ? { convKey: conv.key } : {}),
      };
    }
  }
  const userId = memoryOwnerOf(conv);
  if (!userId) return undefined;
  const prompt = memoryPrompt(userId, Date.now(), conv.botId ? { botId: conv.botId } : {});
  if (!prompt) return undefined;
  return {
    userId,
    prompt,
    ...(readMemory(userId).chatHistory ? { search: true } : {}),
    ...(conv.key ? { convKey: conv.key } : {}),
    ...(conv.botId ? { botId: conv.botId } : {}),
  };
}

/**
 * 对话被删了：它的聊天记录索引和摘要一起删掉。从它提炼出来的记忆条目留着 ——
 * 删对话多半只是收拾侧栏，那些事实还是对的；不想要了可以在记忆页按「来源对话已删除」找到它们删掉。
 */
export function purgeConversationData(conv: Pick<Conversation, "key" | "owner" | "channel">): void {
  const userId = memoryOwnerOf(conv) ?? conv.owner;
  if (!userId) return;
  purgeConversationHistory(userId, conv.key);
  deleteConvSummary(userId, conv.key);
}

const HIDDEN_PURGED = "memory-hidden-conversations-purged";

/**
 * 升级时跑一次：以前删对话只是隐藏，聊天记录还留在索引里。把这些补删掉，和现在删对话的效果一致。
 * 要在启动时的升级备份之后调用。返回清了几段对话。
 */
export function purgeHiddenConversationsOnce(): number {
  if (sql("SELECT 1 FROM migrations WHERE name = ?").get(HIDDEN_PURGED)) return 0;
  let n = 0;
  for (const conv of listConversations()) {
    if (!conv.hidden) continue;
    purgeConversationData(conv);
    n++;
  }
  sql("INSERT OR IGNORE INTO migrations (name, at) VALUES (?, ?)").run(HIDDEN_PURGED, Date.now());
  return n;
}

/** 删用户时一起删掉的个人数据：记忆、聊天记录索引、飞书和微信绑定、定时任务、技能（他建的技能，装了的人也就没了）、专家和 MCP */
export function purgeUserData(userId: string): void {
  sql("DELETE FROM agy_questions WHERE owner = ?").run(userId);
  removeSyncAccount(userId);
  removeUserLinks(userId);
  deleteMemory(userId);
  purgeHistory(userId);
  unlinkUser(userId);
  removeWeixinAccount(userId);
  deleteUserTasks(userId);
  purgeUserSkills(userId);
  purgeUserExperts(userId);
  purgeUserMcp(userId);
  deleteMemoSources(userId);
  deleteUiPrefs(userId);
  deleteBuiltinAgentDefaults(userId);
  purgeUserBots(userId);
  purgeUserBotChannels(userId);
}
