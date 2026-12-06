// Bot 活动审计账本（Activity Ledger）：
//   记录 Bot 在审批、工具/委托、事件触发、非阻塞请求、上下文滚存、例行任务与本地脚本等环节的只读轨迹，
//   与事前审批（Approvals）形成「事前把关 + 事后留痕」闭环，尤其便于多人共享 Bot 审计追踪。
import { EventEmitter } from "node:events";
import { sql } from "./db.js";

export type BotActivityKind =
  | "approval"
  | "delegation"
  | "trigger"
  | "request"
  | "rollover"
  | "routine"
  | "automation"
  | "notebook"
  | "tool";

export type BotActivityOutcome = "ok" | "allowed" | "denied" | "silent" | "failed" | "pending";

export type BotActivityRecord = {
  id: number;
  botId: string;
  convKey?: string;
  actor: string;
  kind: BotActivityKind;
  summary: string;
  detail?: string;
  outcome: BotActivityOutcome;
  createdAt: number;
};

type ActivityRow = {
  id: number;
  bot_id: string;
  conv_key: string | null;
  actor: string;
  kind: string;
  summary: string;
  detail: string | null;
  outcome: string;
  created_at: number;
};

const MAX_ACTIVITIES_PER_BOT = 500;

export const activityEvents = new EventEmitter<{
  changed: [botId: string];
}>();

function rowToActivity(r: ActivityRow): BotActivityRecord {
  return {
    id: r.id,
    botId: r.bot_id,
    ...(r.conv_key ? { convKey: r.conv_key } : {}),
    actor: r.actor,
    kind: r.kind as BotActivityKind,
    summary: r.summary,
    ...(r.detail ? { detail: r.detail } : {}),
    outcome: r.outcome as BotActivityOutcome,
    createdAt: r.created_at,
  };
}

export function recordBotActivity(input: {
  botId: string;
  convKey?: string;
  actor: string;
  kind: BotActivityKind;
  summary: string;
  detail?: string;
  outcome?: BotActivityOutcome;
  at?: number;
}): BotActivityRecord {
  const now = input.at ?? Date.now();
  const summary = input.summary.trim().slice(0, 300) || input.kind;
  const detail = input.detail?.trim() ? input.detail.trim().slice(0, 2000) : null;
  const outcome: BotActivityOutcome = input.outcome ?? "ok";
  const res = sql(`
    INSERT INTO bot_activities (bot_id, conv_key, actor, kind, summary, detail, outcome, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(input.botId, input.convKey ?? null, input.actor.slice(0, 80), input.kind, summary, detail, outcome, now);

  // 控制单 Bot 审计表上限，避免长期运行无限膨胀
  const count = (sql("SELECT COUNT(*) AS n FROM bot_activities WHERE bot_id = ?").get(input.botId) as { n: number }).n;
  if (count > MAX_ACTIVITIES_PER_BOT + 50) {
    sql(`
      DELETE FROM bot_activities
      WHERE bot_id = ? AND id NOT IN (
        SELECT id FROM bot_activities WHERE bot_id = ? ORDER BY id DESC LIMIT ?
      )
    `).run(input.botId, input.botId, MAX_ACTIVITIES_PER_BOT);
  }

  activityEvents.emit("changed", input.botId);
  return {
    id: Number(res.lastInsertRowid),
    botId: input.botId,
    ...(input.convKey ? { convKey: input.convKey } : {}),
    actor: input.actor.slice(0, 80),
    kind: input.kind,
    summary,
    ...(detail ? { detail } : {}),
    outcome,
    createdAt: now,
  };
}

export function listBotActivities(
  botId: string,
  opts: { kind?: BotActivityKind; limit?: number } = {},
): BotActivityRecord[] {
  const limit = Math.max(1, Math.min(200, Math.round(opts.limit ?? 80)));
  const rows = opts.kind
    ? (sql("SELECT * FROM bot_activities WHERE bot_id = ? AND kind = ? ORDER BY id DESC LIMIT ?").all(botId, opts.kind, limit) as ActivityRow[])
    : (sql("SELECT * FROM bot_activities WHERE bot_id = ? ORDER BY id DESC LIMIT ?").all(botId, limit) as ActivityRow[]);
  return rows.map(rowToActivity);
}
