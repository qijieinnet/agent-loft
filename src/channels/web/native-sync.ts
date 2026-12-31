import { canAccessBotChannel, listChannelMessages, type BotChannelMessage } from "../../core/bot-channels.js";
import { currentChannelRunOf } from "../../core/bot-channel-orchestrator.js";
import { latestConvSeq, listConvMessagesAfter } from "../../core/conv-messages.js";
import { hub } from "../../core/hub.js";
import { getConversation } from "../../core/store.js";
import type { User } from "../../core/users.js";
import { canSeeKey } from "./access.js";
import { HttpError } from "./http.js";

// WS 进程事件游标与消息表的持久 seq 不混用。
export const EPOCH = Math.random().toString(36).slice(2, 10);

// 增量同步时补齐尚未落库的流式正文与步骤，避免客户端重连/切页把已渲染内容覆盖为空占位消息。
function withLiveChannelContent(message: BotChannelMessage): BotChannelMessage {
  if (message.status !== "streaming" || !message.convKey) return message;
  const run = currentChannelRunOf(message.convKey);
  return run?.messageId === message.id ? { ...message, text: run.text, steps: run.steps } : message;
}

function cursor(url: URL, key: string, fallback: number): number {
  const raw = url.searchParams.get(key);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new HttpError(400, key + " 格式错误");
  return Number(raw);
}

export async function syncDelta(url: URL, user: User, recheck: () => User | undefined) {
  const afterSeq = cursor(url, "afterSeq", 0);
  const limit = Math.min(200, cursor(url, "limit", 100));
  if (!limit) throw new HttpError(400, "limit 必须大于零");
  const channel = /^\/api\/sync\/channels\/([\w-]+)\/delta$/.exec(url.pathname);
  if (channel) {
    const channelId = channel[1]!;
    if (!canAccessBotChannel(user, channelId)) throw new HttpError(403, "无权访问此群组");
    const raw = url.searchParams.get("topicId");
    const topicId = raw === null ? undefined : raw === "main" || !raw ? null : raw;
    const messages = listChannelMessages(channelId, { topicId, afterSeq, limit }).map(withLiveChannelContent);
    const latestSeq = listChannelMessages(channelId, { topicId, limit: 1 })[0]?.seq ?? 0;
    return { channelId, topicId: topicId ?? null, afterSeq, latestSeq, hasMore: (messages.at(-1)?.seq ?? afterSeq) < latestSeq, epoch: EPOCH, messages };
  }
  if (url.pathname !== "/api/sync/delta") throw new HttpError(404, "未找到接口");
  const convKey = url.searchParams.get("convKey") ?? "";
  if (!convKey || !canSeeKey(user, convKey) || getConversation(convKey)?.botRole === "channel") {
    throw new HttpError(404, "会话不存在");
  }
  if (afterSeq === 0 && !latestConvSeq(convKey)) {
    // hub.history 统一执行 seedConvMessagesIfEmpty 和引擎绑定更新。
    await hub.history(convKey);
    const current = recheck();
    if (!current || current.id !== user.id || !canSeeKey(current, convKey)) throw new HttpError(403, "无权访问此会话");
  }
  const messages = listConvMessagesAfter(convKey, afterSeq, undefined, limit);
  const latestSeq = latestConvSeq(convKey);
  return { convKey, afterSeq, latestSeq, hasMore: (messages.at(-1)?.seq ?? afterSeq) < latestSeq, epoch: EPOCH, messages };
}
