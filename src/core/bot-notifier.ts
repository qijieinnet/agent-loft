// Bot 统一通知中枢（BotNotifier）：
//   - 按 Bot 成员分别读取各自的 notify_policy（渠道、安静时段、自动降级）；
//   - 安静时段内 normal 级别自动抑制（标记 quiet_deferred），urgent 级别穿透；
//   - 微信等易失效渠道（如 24h 窗口过期）投递失败时，按降级链自动补偿投递到 Web / 飞书；
//   - 渠道实现通过注册钩子注入，避免 core 层反向依赖渠道实现，同时便于单元测试。
import {
  canAccessBotConv,
  defaultConvKeyForMember,
  ensureDefaultConvKeyForMember,
  getBot,
  getBotMember,
  listBotMembers,
  type Bot,
  type BotNotifyPolicy,
  type QuietHours,
} from "./bots.js";
import type { EventDeliveryState, TriggerSeverity } from "./bot-triggers.js";
import { sql } from "./db.js";
import { getConversation } from "./store.js";
import type { PushChannel } from "./tasks.js";
import { getUser } from "./users.js";

export type BotNoticePayload = {
  bot: Bot;
  title: string;
  body: string;
  convKey: string;
  severity: TriggerSeverity;
  tag: string;
};

export type WebDeliverFn = (userId: string, payload: { title: string; body: string; key: string; tag: string }) => Promise<boolean>;
export type FeishuDeliverFn = (
  userId: string,
  payload: { title: string; body: string; botId: string; convKey: string; feishuBot?: string; tag: string },
) => Promise<boolean>;
export type WeixinDeliverFn = (userId: string, payload: { title: string; body: string }) => Promise<boolean>;

let webDeliver: WebDeliverFn | null = null;
let feishuDeliver: FeishuDeliverFn | null = null;
let weixinDeliver: WeixinDeliverFn | null = null;

export function registerBotNotifiers(hooks: {
  web?: WebDeliverFn | null;
  feishu?: FeishuDeliverFn | null;
  weixin?: WeixinDeliverFn | null;
}): void {
  if ("web" in hooks) webDeliver = hooks.web ?? null;
  if ("feishu" in hooks) feishuDeliver = hooks.feishu ?? null;
  if ("weixin" in hooks) weixinDeliver = hooks.weixin ?? null;
}

/** 判断指定时间戳是否落在本地安静时段内（支持跨午夜，如 23:00 → 08:00） */
export function isInQuietHours(quiet: QuietHours, now = Date.now()): boolean {
  if (!quiet.enabled) return false;
  const parseMin = (hhmm: string): number | null => {
    const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const start = parseMin(quiet.start);
  const end = parseMin(quiet.end);
  if (start === null || end === null || start === end) return false;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

async function sendToChannel(
  channel: PushChannel,
  userId: string,
  policy: BotNotifyPolicy,
  payload: BotNoticePayload,
): Promise<boolean> {
  if (channel === "web") {
    if (!webDeliver) return false;
    return webDeliver(userId, { title: payload.title, body: payload.body, key: payload.convKey, tag: payload.tag });
  }
  if (channel === "feishu") {
    if (!feishuDeliver) return false;
    return feishuDeliver(userId, {
      title: payload.title,
      body: payload.body,
      botId: payload.bot.id,
      convKey: payload.convKey,
      ...(policy.feishuBot ? { feishuBot: policy.feishuBot } : {}),
      tag: payload.tag,
    });
  }
  if (channel === "weixin") {
    if (!weixinDeliver) return false;
    return weixinDeliver(userId, { title: payload.title, body: payload.body });
  }
  return false;
}

/**
 * 向 Bot 的目标用户分发通知：
 *   - 私有 Bot：只发给 owner；
 *   - 共享 Bot：按每个活跃成员各自的 notifyPolicy 与安静时段分别投递；
 *   - 指定 onlyUserId 时仅发给该成员。
 */
export async function deliverBotNotification(
  input: {
    botId: string;
    title: string;
    body: string;
    convKey?: string;
    severity?: TriggerSeverity;
    tag: string;
    onlyUserId?: string;
  },
  now = Date.now(),
): Promise<{ delivered: boolean; state: EventDeliveryState }> {
  const bot = getBot(input.botId);
  if (!bot || bot.archivedAt) {
    return { delivered: false, state: { error: "Bot 不存在或已归档" } };
  }
  const severity: TriggerSeverity = input.severity ?? "normal";
  const members = listBotMembers(bot.id).filter((m) => {
    if (input.onlyUserId && m.userId !== input.onlyUserId) return false;
    const u = getUser(m.userId);
    return !!u && !u.disabled;
  });

  const channelResults: Record<string, "sent" | "failed" | "skipped" | "quiet_deferred"> = {};
  let anySent = false;
  let anyQuiet = false;
  const errors: string[] = [];

  for (const member of members) {
    const policy = member.notifyPolicy;
    const memberUser = getUser(member.userId);
    const inputConv = input.convKey ? getConversation(input.convKey) : undefined;
    const canSeeInput = !!(memberUser && inputConv && canAccessBotConv(memberUser, inputConv));
    const targetConv = canSeeInput
      ? input.convKey!
      : (() => {
          try {
            return ensureDefaultConvKeyForMember(bot, member);
          } catch {
            return defaultConvKeyForMember(bot, member);
          }
        })();
    if (!policy.channels.length) {
      channelResults[`${member.userId}:none`] = "skipped";
      continue;
    }
    if (severity !== "urgent" && isInQuietHours(policy.quietHours, now)) {
      for (const ch of policy.channels) channelResults[`${member.userId}:${ch}`] = "quiet_deferred";
      // 记入延迟晨报队列，走出安静时段后合并推送一条晨报汇总
      sql(`
        INSERT INTO bot_deferred_notices (bot_id, user_id, title, body, conv_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(bot.id, member.userId, input.title.slice(0, 120), input.body.slice(0, 400), targetConv, now);
      anyQuiet = true;
      continue;
    }

    const payload: BotNoticePayload = {
      bot,
      title: input.title,
      body: input.body,
      convKey: targetConv,
      severity,
      tag: input.tag,
    };

    let memberSent = false;
    let memberFailed = false;
    for (const ch of policy.channels) {
      try {
        const ok = await sendToChannel(ch, member.userId, policy, payload);
        channelResults[`${member.userId}:${ch}`] = ok ? "sent" : "failed";
        if (ok) {
          memberSent = true;
          anySent = true;
        } else {
          memberFailed = true;
        }
      } catch (err) {
        memberFailed = true;
        channelResults[`${member.userId}:${ch}`] = "failed";
        errors.push(`${ch}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 自动降级：如果配置的渠道（常见为微信 24h 窗口过期）全部失败且开启 fallback，尝试补偿发到 web / feishu
    if (!memberSent && memberFailed && policy.fallback) {
      for (const fb of (["web", "feishu"] as PushChannel[]).filter((c) => !policy.channels.includes(c))) {
        try {
          const ok = await sendToChannel(fb, member.userId, policy, {
            ...payload,
            body: `${payload.body}\n（原通知渠道投递失败，已自动降级提醒）`,
          });
          if (ok) {
            channelResults[`${member.userId}:${fb}(fallback)`] = "sent";
            anySent = true;
            break;
          }
        } catch {
          // 继续尝试下一个降级渠道
        }
      }
    }
  }

  return {
    delivered: anySent || anyQuiet,
    state: {
      channels: channelResults,
      ...(anySent ? { notifiedAt: now } : {}),
      ...(errors.length ? { error: errors.join("; ").slice(0, 300) } : {}),
    },
  };
}

type DeferredRow = {
  id: number;
  bot_id: string;
  user_id: string;
  title: string;
  body: string;
  conv_key: string;
  created_at: number;
};

/** 走出安静时段后，把积压的普通通知按 (bot, user) 合并为一条晨报汇总补发 */
export async function flushDueMorningDigests(now = Date.now()): Promise<number> {
  const groups = sql("SELECT DISTINCT bot_id, user_id FROM bot_deferred_notices").all() as { bot_id: string; user_id: string }[];
  let sentCount = 0;
  for (const { bot_id: botId, user_id: userId } of groups) {
    const bot = getBot(botId);
    const member = getBotMember(botId, userId);
    const user = getUser(userId);
    if (!bot || bot.archivedAt || !member || !user || user.disabled) {
      sql("DELETE FROM bot_deferred_notices WHERE bot_id = ? AND user_id = ?").run(botId, userId);
      continue;
    }
    if (isInQuietHours(member.notifyPolicy.quietHours, now)) continue;
    const rows = sql("SELECT * FROM bot_deferred_notices WHERE bot_id = ? AND user_id = ? ORDER BY id ASC LIMIT 30").all(botId, userId) as DeferredRow[];
    if (!rows.length) continue;

    const lines = rows.slice(0, 10).map((r, i) => {
      const hm = new Date(r.created_at).toTimeString().slice(0, 5);
      return `${i + 1}. [${hm}] ${r.title}：${r.body.replace(/\s+/g, " ").slice(0, 80)}`;
    });
    if (rows.length > 10) lines.push(`……以及其他 ${rows.length - 10} 条记录，可在 Bot 事件收件箱查看完整明细。`);

    const res = await deliverBotNotification(
      {
        botId,
        onlyUserId: userId,
        title: `🌅 ${bot.name} · 安静时段汇总（${rows.length} 条）`,
        body: lines.join("\n"),
        convKey: defaultConvKeyForMember(bot, member),
        severity: "normal",
        tag: `bot-digest-${botId}-${userId}-${now}`,
      },
      now,
    );
    if (res.delivered) {
      const maxId = rows[rows.length - 1]!.id;
      sql("DELETE FROM bot_deferred_notices WHERE bot_id = ? AND user_id = ? AND id <= ?").run(botId, userId, maxId);
      sentCount++;
    }
  }
  return sentCount;
}
