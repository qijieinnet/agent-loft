// TRAE 企业版本地会话记录读取：
//   - 会话列表 / 存在性：~/.trae/cli/state_5.sqlite（threads 表）
//   - 对话历史：~/.trae/cli/thread_history_1.sqlite（thread_turns / thread_items 表）
// 读不到或为空时由 TraeDriver 回退到 ACP session/list、session/load。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openReadOnlyDatabase } from "../../core/db.js";
import { stripContext } from "../../core/expert-prompt.js";
import type { HistoryMessage, SessionSummary } from "../../core/types.js";
import { splitAttachmentNote } from "../../core/uploads.js";

/** sessionId / thread_id 先验形 */
export const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function traeCliDir(): string {
  return process.env.TRAE_CLI_HOME?.trim() || path.join(os.homedir(), ".trae", "cli");
}

function summarize(text: string, max = 120): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

type ThreadRow = {
  id: string;
  cwd?: string | null;
  title?: string | null;
  name?: string | null;
  preview?: string | null;
  updated_at?: number | null;
  updated_at_ms?: number | null;
};

function titleOf(row: ThreadRow): string {
  const explicit = row.name?.trim();
  if (explicit) return explicit;
  const raw = row.title || row.preview || "";
  const clean = splitAttachmentNote(stripContext(raw)).text.replace(/\s+/g, " ").trim();
  if (!clean) return "未命名会话";
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean;
}

function canonicalDir(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/** 从本地 state_5.sqlite 直读会话列表；库不存在或读失败返回 undefined，由上层回退 ACP。 */
export function listLocalSessions(cwd: string | undefined, limit: number, id?: string): SessionSummary[] | undefined {
  const db = openReadOnlyDatabase(path.join(traeCliDir(), "state_5.sqlite"));
  if (!db) return undefined;
  try {
    let rows: ThreadRow[];
    if (id) {
      rows = db.prepare(
        "SELECT id, cwd, title, name, preview, updated_at, updated_at_ms FROM threads WHERE id = ? LIMIT 1",
      ).all(id) as ThreadRow[];
    } else if (cwd) {
      const abs = path.resolve(cwd);
      const real = canonicalDir(cwd);
      rows = abs === real
        ? (db.prepare(
            "SELECT id, cwd, title, name, preview, updated_at, updated_at_ms FROM threads WHERE archived = 0 AND cwd = ? ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC LIMIT ?",
          ).all(abs, limit) as ThreadRow[])
        : (db.prepare(
            "SELECT id, cwd, title, name, preview, updated_at, updated_at_ms FROM threads WHERE archived = 0 AND cwd IN (?, ?) ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC LIMIT ?",
          ).all(abs, real, limit) as ThreadRow[]);
    } else {
      rows = db.prepare(
        "SELECT id, cwd, title, name, preview, updated_at, updated_at_ms FROM threads WHERE archived = 0 ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC LIMIT ?",
      ).all(limit) as ThreadRow[];
    }
    return rows.map(row => ({
      id: row.id,
      title: titleOf(row),
      ...(row.cwd ? { cwd: row.cwd } : {}),
      updatedAt: Number(row.updated_at_ms || (row.updated_at ? row.updated_at * 1000 : 0)) || 0,
    }));
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

export function localSessionExists(id: string): boolean {
  if (!SESSION_ID.test(id)) return false;
  const db = openReadOnlyDatabase(path.join(traeCliDir(), "state_5.sqlite"));
  if (!db) return false;
  try {
    return !!db.prepare("SELECT 1 AS ok FROM threads WHERE id = ? LIMIT 1").get(id);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

type TurnRow = { turn_id: string; started_at?: number | null; completed_at?: number | null };
type ItemRow = { turn_id: string; item_type: string; created_at_ms?: number | null; completed_at_ms?: number | null; item_json: string };
type TraeItem = {
  type?: string;
  text?: string;
  phase?: string | null;
  command?: string;
  description?: string;
  content?: unknown;
  changes?: { path?: string }[];
  server?: string;
  tool?: string;
  query?: string;
  summary?: unknown;
};

/** 从本地 thread_history_1.sqlite 直读会话历史；库不存在或没有投影记录时返回 undefined，交由上层回退 ACP。 */
export function readLocalHistory(id: string): HistoryMessage[] | undefined {
  if (!SESSION_ID.test(id)) return undefined;
  const db = openReadOnlyDatabase(path.join(traeCliDir(), "thread_history_1.sqlite"));
  if (!db) return undefined;
  try {
    const items = db.prepare(
      "SELECT turn_id, item_type, created_at_ms, completed_at_ms, item_json FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal ASC",
    ).all(id) as ItemRow[];
    if (items.length === 0) return undefined;

    const turns = new Map<string, { startedAt?: number; completedAt?: number }>();
    for (const row of db.prepare("SELECT turn_id, started_at, completed_at FROM thread_turns WHERE thread_id = ?").all(id) as TurnRow[]) {
      turns.set(row.turn_id, {
        startedAt: row.started_at ? row.started_at * 1000 : undefined,
        completedAt: row.completed_at ? row.completed_at * 1000 : undefined,
      });
    }

    const out: HistoryMessage[] = [];
    let assistant: HistoryMessage | null = null;
    let assistantTurnId: string | undefined;
    const flush = () => {
      if (!assistant) return;
      if (assistant.steps && assistant.steps.length === 0) delete assistant.steps;
      if (assistant.text || assistant.steps?.length || assistant.todos?.length) out.push(assistant);
      assistant = null;
      assistantTurnId = undefined;
    };

    for (const row of items) {
      let item: TraeItem;
      try {
        item = JSON.parse(row.item_json) as TraeItem;
      } catch {
        continue;
      }
      const type = item.type || row.item_type;
      const turn = turns.get(row.turn_id);

      if (type === "userMessage") {
        flush();
        const parts = Array.isArray(item.content) ? item.content as { type?: string; text?: string }[] : [];
        const raw = parts.map(c => (c?.type === "text" ? (c.text ?? "") : "")).filter(Boolean).join("\n");
        const { text, attachments } = splitAttachmentNote(stripContext(raw));
        const bareImages = attachments.length ? 0 : parts.filter(c => c?.type === "localImage" || c?.type === "image").length;
        const body = bareImages ? [text, ...Array(bareImages).fill("📎 图片")].filter(Boolean).join("\n") : text;
        if (!body && attachments.length === 0) continue;
        const ts = Number(row.created_at_ms || turn?.startedAt || 0) || undefined;
        out.push({
          role: "user",
          text: body,
          ...(attachments.length ? { attachments } : {}),
          ...(ts ? { ts } : {}),
        });
        continue;
      }

      if (assistant && assistantTurnId && assistantTurnId !== row.turn_id) flush();
      if (!assistant) {
        assistant = { role: "assistant", text: "", steps: [] };
        assistantTurnId = row.turn_id;
      }
      const ts = Number(row.completed_at_ms || row.created_at_ms || turn?.completedAt || turn?.startedAt || 0) || undefined;
      if (ts) assistant.ts = ts;

      if ((type === "agentMessage" || type === "plan") && typeof item.text === "string" && item.text.trim()) {
        if (type === "agentMessage" && item.phase === "commentary") {
          assistant.steps!.push(`💬 ${summarize(item.text)}`);
        } else {
          assistant.text += (assistant.text ? "\n\n" : "") + item.text;
        }
      } else if (type === "reasoning") {
        const list = Array.isArray(item.summary) && item.summary.length
          ? item.summary
          : Array.isArray(item.content) ? item.content : [];
        const text = list.filter((s): s is string => typeof s === "string" && s.trim().length > 0).join(" ");
        if (text) assistant.steps!.push(`💭 ${summarize(text)}`);
      } else if (type === "commandExecution") {
        const label = (typeof item.description === "string" && item.description.trim())
          || (typeof item.command === "string" && item.command.trim()) || "";
        if (label) assistant.steps!.push(`🔧 ${summarize(label, 70)}`);
      } else if (type === "fileChange" && Array.isArray(item.changes) && item.changes.length) {
        const files = item.changes.map(c => c?.path).filter((p): p is string => typeof p === "string" && !!p);
        if (files.length) assistant.steps!.push(`📝 ${summarize(files.join("、"), 90)}`);
      } else if (type === "mcpToolCall") {
        const name = [item.server, item.tool].filter(Boolean).join(".");
        if (name) assistant.steps!.push(`🔌 ${name}`);
      } else if (type === "webSearch" && typeof item.query === "string" && item.query.trim()) {
        assistant.steps!.push(`🔍 ${summarize(item.query, 60)}`);
      }
    }
    flush();
    return out;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}
