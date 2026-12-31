// 会话统一消息时间线（conv_messages）：
// 为私聊 / Bot 独立对话 / 普通会话保存宿主持有的权威聊天记录，彻底解耦各家 CLI 的本地历史文件。
// 跨引擎切换、换账号、CLI 原生会话失效或卸载时，展示历史永不丢失；切引擎/自愈时直接从这里按预算抽取上下文。
import crypto from "node:crypto";
import { sql, transaction } from "./db.js";
import type { AttachmentInfo, HistoryMessage, TodoItem, TurnChanges } from "./types.js";

export const convMessagesSchema = `
CREATE TABLE IF NOT EXISTS conv_messages (
  id TEXT PRIMARY KEY,
  conv_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  agent TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  text TEXT NOT NULL DEFAULT '',
  segment INTEGER NOT NULL DEFAULT 0,
  attachments_json TEXT,
  steps_json TEXT,
  todos_json TEXT,
  question_json TEXT,
  footer TEXT,
  changes_json TEXT,
  session_id TEXT,
  anchor TEXT,
  ts INTEGER NOT NULL,
  UNIQUE (conv_key, seq)
);
CREATE INDEX IF NOT EXISTS conv_messages_conv_seq ON conv_messages (conv_key, seq);
`;

type ConvMessageRow = {
  id: string;
  conv_key: string;
  seq: number;
  role: "user" | "assistant" | "question";
  agent: string;
  model: string | null;
  effort: string | null;
  text: string;
  segment: number;
  attachments_json: string | null;
  steps_json: string | null;
  todos_json: string | null;
  question_json: string | null;
  footer: string | null;
  changes_json: string | null;
  session_id: string | null;
  anchor: string | null;
  ts: number;
};

export type AppendConvMessageInput = {
  id?: string;
  role: "user" | "assistant" | "question";
  agent: string;
  model?: string;
  effort?: string;
  text: string;
  segment?: boolean;
  attachments?: AttachmentInfo[];
  steps?: string[];
  todos?: TodoItem[];
  question?: HistoryMessage["question"];
  footer?: string;
  changes?: TurnChanges;
  sessionId?: string;
  anchor?: string;
  ts?: number;
};

function parseJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function rowToHistoryMessage(r: ConvMessageRow): HistoryMessage {
  const attachments = parseJson<AttachmentInfo[]>(r.attachments_json);
  const steps = parseJson<string[]>(r.steps_json);
  const todos = parseJson<TodoItem[]>(r.todos_json);
  const question = parseJson<HistoryMessage["question"]>(r.question_json);
  const changes = parseJson<TurnChanges>(r.changes_json);
  return {
    id: r.id,
    seq: r.seq,
    role: r.role,
    agent: r.agent,
    ...(r.model ? { model: r.model } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
    text: r.text,
    ...(r.segment ? { segment: true } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(steps?.length ? { steps } : {}),
    ...(todos?.length ? { todos } : {}),
    ...(question ? { question } : {}),
    ...(r.footer ? { footer: r.footer } : {}),
    ...(changes ? { changes } : {}),
    ...(r.anchor ? { anchor: r.anchor } : {}),
    ts: r.ts,
  };
}

export function latestConvSeq(convKey: string): number {
  const row = sql("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM conv_messages WHERE conv_key = ?").get(convKey) as
    | { max_seq: number }
    | undefined;
  return Number(row?.max_seq ?? 0);
}

export function hasConvMessages(convKey: string): boolean {
  return !!sql("SELECT 1 FROM conv_messages WHERE conv_key = ? LIMIT 1").get(convKey);
}

export function appendConvMessage(convKey: string, input: AppendConvMessageInput): { id: string; seq: number } {
  const id = input.id || `cm_${crypto.randomBytes(8).toString("hex")}`;
  const ts = input.ts ?? Date.now();
  return transaction(() => {
    const existing = sql("SELECT seq FROM conv_messages WHERE id = ?").get(id) as { seq: number } | undefined;
    if (existing) return { id, seq: Number(existing.seq) };
    const nextSeq = latestConvSeq(convKey) + 1;
    sql(
      `INSERT INTO conv_messages (
        id, conv_key, seq, role, agent, model, effort, text, segment,
        attachments_json, steps_json, todos_json, question_json, footer, changes_json,
        session_id, anchor, ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      convKey,
      nextSeq,
      input.role,
      input.agent,
      input.model ?? null,
      input.effort ?? null,
      input.text,
      input.segment ? 1 : 0,
      input.attachments?.length ? JSON.stringify(input.attachments) : null,
      input.steps?.length ? JSON.stringify(input.steps) : null,
      input.todos?.length ? JSON.stringify(input.todos) : null,
      input.question ? JSON.stringify(input.question) : null,
      input.footer ?? null,
      input.changes ? JSON.stringify(input.changes) : null,
      input.sessionId ?? null,
      input.anchor ?? null,
      ts,
    );
    return { id, seq: nextSeq };
  });
}

export function updateConvMessageAnchor(convKey: string, id: string, anchor: string): void {
  if (!id || !anchor) return;
  sql("UPDATE conv_messages SET anchor = ? WHERE conv_key = ? AND id = ?").run(anchor, convKey, id);
}

export function updateConvMessageChanges(convKey: string, id: string, changes: TurnChanges): void {
  if (!id) return;
  sql("UPDATE conv_messages SET changes_json = ? WHERE conv_key = ? AND id = ?").run(JSON.stringify(changes), convKey, id);
}

export function deleteConvMessage(convKey: string, id: string): void {
  if (!id) return;
  sql("DELETE FROM conv_messages WHERE conv_key = ? AND id = ?").run(convKey, id);
}

export function clearConvMessages(convKey: string): void {
  sql("DELETE FROM conv_messages WHERE conv_key = ?").run(convKey);
}

export function listConvMessages(convKey: string): HistoryMessage[] {
  const rows = sql("SELECT * FROM conv_messages WHERE conv_key = ? ORDER BY seq ASC").all(convKey) as ConvMessageRow[];
  return rows.map(rowToHistoryMessage);
}

export function listConvMessagesAfter(convKey: string, afterSeq: number, excludeIds?: ReadonlySet<string>, limit = -1): HistoryMessage[] {
  const rows = sql("SELECT * FROM conv_messages WHERE conv_key = ? AND seq > ? ORDER BY seq ASC LIMIT ?").all(
    convKey,
    afterSeq, limit,
  ) as ConvMessageRow[];
  return rows.filter((r) => !excludeIds?.has(r.id)).map(rowToHistoryMessage);
}

/**
 * 老会话按需一次性回填：如果 conv_messages 为空，则把从 driver 读取到的历史消息批量灌入。
 * 返回灌入后的最大 seq（若已有数据或输入为空则直接返回当前 latestConvSeq）。
 */
export function seedConvMessagesIfEmpty(
  convKey: string,
  agent: string,
  messages: HistoryMessage[],
  opts: { sessionId?: string; fallbackTs?: number } = {},
): number {
  if (!messages.length) return latestConvSeq(convKey);
  return transaction(() => {
    if (hasConvMessages(convKey)) return latestConvSeq(convKey);
    let seq = 0;
    const baseTs = opts.fallbackTs ?? Date.now();
    for (const m of messages) {
      seq += 1;
      const id = m.id || `cm_${crypto.randomBytes(8).toString("hex")}`;
      sql(
        `INSERT INTO conv_messages (
          id, conv_key, seq, role, agent, model, effort, text, segment,
          attachments_json, steps_json, todos_json, question_json, footer, changes_json,
          session_id, anchor, ts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        convKey,
        seq,
        m.role,
        m.agent ?? agent,
        m.model ?? null,
        m.effort ?? null,
        m.text,
        m.segment ? 1 : 0,
        m.attachments?.length ? JSON.stringify(m.attachments) : null,
        m.steps?.length ? JSON.stringify(m.steps) : null,
        m.todos?.length ? JSON.stringify(m.todos) : null,
        m.question ? JSON.stringify(m.question) : null,
        m.footer ?? null,
        m.changes ? JSON.stringify(m.changes) : null,
        opts.sessionId ?? null,
        m.anchor ?? null,
        m.ts ?? baseTs + seq,
      );
    }
    return seq;
  });
}

/** 回退时截断目标消息及其之后的所有记录，返回截断后的最新 seq */
export function truncateConvMessagesBefore(
  convKey: string,
  target: { id?: string; anchor?: string; seq?: number },
): number {
  return transaction(() => {
    let cutSeq: number | undefined = target.seq;
    if (cutSeq === undefined && target.id) {
      const row = sql("SELECT seq FROM conv_messages WHERE conv_key = ? AND id = ?").get(convKey, target.id) as
        | { seq: number }
        | undefined;
      if (row) cutSeq = Number(row.seq);
    }
    if (cutSeq === undefined && target.anchor) {
      const row = sql("SELECT seq FROM conv_messages WHERE conv_key = ? AND anchor = ? ORDER BY seq DESC LIMIT 1").get(
        convKey,
        target.anchor,
      ) as { seq: number } | undefined;
      if (row) cutSeq = Number(row.seq);
    }
    if (cutSeq !== undefined) {
      sql("DELETE FROM conv_messages WHERE conv_key = ? AND seq >= ?").run(convKey, cutSeq);
    }
    return latestConvSeq(convKey);
  });
}

/** 分叉对话时把源会话的时间线复制到新会话（可选截止到某条 anchor，含该条） */
export function copyConvMessages(fromConvKey: string, toConvKey: string, upToAnchor?: string): number {
  return transaction(() => {
    const rows = sql("SELECT * FROM conv_messages WHERE conv_key = ? ORDER BY seq ASC").all(fromConvKey) as ConvMessageRow[];
    if (!rows.length) return 0;
    let slice = rows;
    if (upToAnchor) {
      const idx = rows.findIndex((r) => r.anchor === upToAnchor);
      if (idx >= 0) slice = rows.slice(0, idx + 1);
    }
    sql("DELETE FROM conv_messages WHERE conv_key = ?").run(toConvKey);
    let seq = 0;
    for (const r of slice) {
      seq += 1;
      sql(
        `INSERT INTO conv_messages (
          id, conv_key, seq, role, agent, model, effort, text, segment,
          attachments_json, steps_json, todos_json, question_json, footer, changes_json,
          session_id, anchor, ts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `cm_${crypto.randomBytes(8).toString("hex")}`,
        toConvKey,
        seq,
        r.role,
        r.agent,
        r.model,
        r.effort,
        r.text,
        r.segment,
        r.attachments_json,
        r.steps_json,
        r.todos_json,
        r.question_json,
        r.footer,
        r.changes_json,
        r.session_id,
        r.anchor,
        r.ts,
      );
    }
    return seq;
  });
}

/** 列出对话中独立上下文定时任务落盘的消息块（按 runId 归组，供原生历史缺漏时补回展示） */
export function listIsolatedConvMessageBlocks(convKey: string): { runId: string; sessionId?: string; messages: HistoryMessage[] }[] {
  const rows = sql("SELECT * FROM conv_messages WHERE conv_key = ? AND id LIKE 'iso:%' ORDER BY seq ASC").all(
    convKey,
  ) as ConvMessageRow[];
  const byRun = new Map<string, { runId: string; sessionId?: string; messages: HistoryMessage[] }>();
  for (const r of rows) {
    const m = /^iso:[ua]:(.+)$/.exec(r.id);
    if (!m) continue;
    const runId = m[1]!;
    let entry = byRun.get(runId);
    if (!entry) {
      entry = { runId, ...(r.session_id ? { sessionId: r.session_id } : {}), messages: [] };
      byRun.set(runId, entry);
    } else if (!entry.sessionId && r.session_id) {
      entry.sessionId = r.session_id;
    }
    const { anchor: _anchor, ...msg } = rowToHistoryMessage(r);
    entry.messages.push(msg);
  }
  return [...byRun.values()].filter((b) => b.messages.length > 0);
}
