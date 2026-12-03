// AGY 本地会话记录读取：
//   - 会话列表 / 标题 / 存在性：~/.gemini/antigravity-cli/conversation_summaries.db
//   - 对话历史：~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript_full.jsonl（回退 transcript.jsonl）
// 读不到或解析失败时由 AgyDriver 回退到 ACP session/list、session/load，避免耦合升级风险。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openReadOnlyDatabase, sql } from "../../core/db.js";
import { stripContext } from "../../core/expert-prompt.js";
import type { HistoryMessage, InteractionOutcome, InteractionSpec, QuestionSpec, SessionSummary, TodoItem } from "../../core/types.js";
import { splitAttachmentNote } from "../../core/uploads.js";

type Card = NonNullable<HistoryMessage["question"]>;

/** sessionId 会拼进路径，先验形防越界 */
export const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function agyAppDataDir(): string {
  return process.env.AGY_APP_DATA_DIR?.trim() || path.join(os.homedir(), ".gemini", "antigravity-cli");
}

export function saveAnswer(owner: string, session: string, toolId: string, spec: Extract<InteractionSpec, { kind: "question" }>, outcome: InteractionOutcome) {
  const selections: number[][] = [];
  const freeText: Record<number, string> = {};
  for (const [i, question] of spec.questions.entries()) {
    const picks: number[] = [];
    for (const answer of outcome.answers[question.id] ?? []) {
      const index = question.options.findIndex(o => o.label === answer);
      if (index >= 0) picks.push(index);
      else freeText[i] = answer;
    }
    selections.push(picks);
  }
  const card: Card = { id: toolId, title: spec.title, questions: spec.questions, selections, freeText, skipped: outcome.settlement !== "answered" };
  sql("INSERT OR REPLACE INTO agy_questions(owner,session_id,tool_id,card) VALUES (?,?,?,?)").run(owner, session, toolId, JSON.stringify(card));
}

export function savedCards(owner: string, session: string): Map<string, Card> {
  const rows = sql("SELECT tool_id, card FROM agy_questions WHERE owner=? AND session_id=?").all(owner, session) as { tool_id: string; card: string }[];
  return new Map(rows.map(row => [row.tool_id, JSON.parse(row.card) as Card]));
}

// ---------- 本地 conversation_summaries.db ----------

function summaryDbPath(): string {
  return path.join(agyAppDataDir(), "conversation_summaries.db");
}

function parseWorkspaces(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const uri of arr) {
      if (typeof uri !== "string" || !uri) continue;
      try {
        const p = uri.startsWith("file://") ? fileURLToPath(uri) : uri;
        if (p.replaceAll("\\", "/").includes("/.agent-loft/data/uploads/")) continue;
        out.push(p);
      } catch {
        // 忽略非法 URI
      }
    }
    return out;
  } catch {
    return [];
  }
}

type SummaryRow = {
  conversation_id: string;
  title?: string | null;
  last_modified_time?: string | null;
  workspace_uris?: string | null;
};

function canonicalDir(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/** 从本地 SQLite 直读会话列表；库不存在或读失败返回 undefined，由上层回退 ACP。 */
export function listLocalSessions(cwd: string | undefined, limit: number, id?: string): SessionSummary[] | undefined {
  const db = openReadOnlyDatabase(summaryDbPath());
  if (!db) return undefined;
  try {
    const targetCwd = cwd ? canonicalDir(cwd) : undefined;
    const rows = id
      ? (db.prepare("SELECT conversation_id, title, last_modified_time, workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1").all(id) as SummaryRow[])
      : (db.prepare(
          "SELECT conversation_id, title, last_modified_time, workspace_uris FROM conversation_summaries WHERE COALESCE(parent_conversation_id, '') = '' ORDER BY last_modified_time DESC LIMIT ?",
        ).all(targetCwd ? Math.max(limit * 10, 200) : limit) as SummaryRow[]);
    const out: SessionSummary[] = [];
    for (const row of rows) {
      if (!row.conversation_id) continue;
      const workspaces = parseWorkspaces(row.workspace_uris);
      if (targetCwd && !workspaces.some(w => canonicalDir(w) === targetCwd)) continue;
      out.push({
        id: row.conversation_id,
        title: row.title?.trim() || "未命名会话",
        ...(workspaces[0] ? { cwd: workspaces[0] } : {}),
        updatedAt: Date.parse(row.last_modified_time ?? "") || 0,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

export function localSessionTitle(id: string): { found: boolean; title?: string } {
  if (!SESSION_ID.test(id)) return { found: false };
  const db = openReadOnlyDatabase(summaryDbPath());
  if (!db) return { found: false };
  try {
    const row = db.prepare("SELECT title FROM conversation_summaries WHERE conversation_id = ? LIMIT 1").get(id) as { title?: string | null } | undefined;
    if (!row) return { found: false };
    const title = row.title?.trim();
    return { found: true, title: title && title !== "未命名会话" ? title : undefined };
  } catch {
    return { found: false };
  } finally {
    db.close();
  }
}

export function localSessionExists(id: string): boolean {
  if (!SESSION_ID.test(id)) return false;
  if (transcriptFile(id)) return true;
  const db = openReadOnlyDatabase(summaryDbPath());
  if (!db) return false;
  try {
    const row = db.prepare("SELECT 1 AS ok FROM conversation_summaries WHERE conversation_id = ? LIMIT 1").get(id);
    return !!row;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

// ---------- 本地 transcript_full.jsonl ----------

export function transcriptFile(id: string): string | undefined {
  if (!SESSION_ID.test(id)) return undefined;
  const dir = path.join(agyAppDataDir(), "brain", id, ".system_generated", "logs");
  const full = path.join(dir, "transcript_full.jsonl");
  if (fs.existsSync(full)) return full;
  const compact = path.join(dir, "transcript.jsonl");
  if (fs.existsSync(compact)) return compact;
  return undefined;
}

type ToolCall = { name?: string; args?: Record<string, unknown> };
type TranscriptEntry = {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: ToolCall[];
};

function unquoteArg(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // 不是 JSON 编码字符串，按原样用
    }
  }
  return trimmed;
}

function summarize(text: string, max = 80): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

function shortPath(p: string): string {
  const parts = p.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : p;
}

function describeAgyTool(name: string, args?: Record<string, unknown>): string {
  const str = (k: string) => unquoteArg(args?.[k]);
  if (name === "run_command") {
    const label = str("toolSummary") || str("CommandLine");
    return label ? `🔧 ${summarize(label, 80)}` : "🔧 run_command";
  }
  if (name === "read_file") {
    const p = str("Path");
    return p ? `📖 ${shortPath(p)}` : "📖 read_file";
  }
  if (name === "edit_file" || name === "write_file") {
    const p = str("Path");
    return p ? `📝 ${shortPath(p)}` : `📝 ${name}`;
  }
  if (name === "search_web") {
    const q = str("query");
    return q ? `🔍 ${summarize(q, 60)}` : "🔍 search_web";
  }
  const target = str("toolSummary") || str("Path") || str("DirectoryPath") || str("SearchPath") || str("Query") || str("query");
  return target ? `🔧 ${name} ${summarize(target, 60)}` : `🔧 ${name}`;
}

function todosFromSteps(args?: Record<string, unknown>): TodoItem[] | undefined {
  const raw = args?.steps;
  if (!Array.isArray(raw)) return undefined;
  const items: TodoItem[] = [];
  for (const s of raw) {
    if (!s || typeof s !== "object") continue;
    const title = unquoteArg((s as { title?: unknown }).title);
    const st = unquoteArg((s as { status?: unknown }).status);
    if (!title) continue;
    const status: TodoItem["status"] = st === "done" || st === "completed" ? "completed" : st === "in_progress" ? "in_progress" : "pending";
    items.push({ content: title, status });
  }
  return items.length ? items : undefined;
}

function extractUserContent(raw: string): string {
  const cleaned = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
  const match = /^<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>$/.exec(cleaned);
  return match ? match[1]! : cleaned;
}

function matchSavedCard(cards: Map<string, Card>, rawQuestions: unknown[]): Card | undefined {
  const firstQ = typeof (rawQuestions[0] as { question?: unknown } | undefined)?.question === "string"
    ? (rawQuestions[0] as { question: string }).question
    : undefined;
  for (const [toolId, card] of cards) {
    if (firstQ && card.questions[0]?.question === firstQ) {
      cards.delete(toolId);
      return card;
    }
  }
  if (cards.size === 1) {
    const [toolId, card] = [...cards.entries()][0]!;
    if (card.questions.length === rawQuestions.length) {
      cards.delete(toolId);
      return card;
    }
  }
  return undefined;
}

function parseTranscriptQuestion(
  stepIndex: number,
  args: Record<string, unknown> | undefined,
  responseText: string | undefined,
  cards: Map<string, Card>,
): Card | undefined {
  const rawQuestions = Array.isArray(args?.questions) ? args.questions : [];
  if (rawQuestions.length === 0) return undefined;
  const saved = matchSavedCard(cards, rawQuestions);
  if (saved) return saved;
  // 还在等用户作答（没有对应的工具结果）时不画成历史提问卡
  if (responseText === undefined) return undefined;

  const questions: QuestionSpec[] = rawQuestions.map((item, i) => {
    const q = (item && typeof item === "object" ? item : {}) as {
      question?: unknown;
      options?: unknown;
      is_multi_select?: unknown;
    };
    const options = Array.isArray(q.options)
      ? q.options.filter((o): o is string => typeof o === "string").map(label => ({ label }))
      : [];
    return {
      id: String(i),
      header: `问题 ${i + 1}`,
      question: typeof q.question === "string" ? q.question : `问题 ${i + 1}`,
      options,
      multiSelect: q.is_multi_select === true,
      allowOther: true,
    };
  });

  // 去掉 transcript 里工具结果自带的 Created At / Completed At 头，再按 A1: / A2: 拆出每题答案
  const body = responseText.replace(/^(?:Created At|Completed At):[^\n]*\n?/gm, "").trim();
  const selections: number[][] = questions.map(() => []);
  const freeText: Record<number, string> = {};
  let answered = false;
  const answerLines = new Map<number, string>();
  let currentIdx = -1;
  for (const line of body.split("\n")) {
    const m = /^A(\d+):\s*(.*)$/.exec(line);
    if (m) {
      currentIdx = Number(m[1]) - 1;
      answerLines.set(currentIdx, m[2] ?? "");
    } else if (currentIdx >= 0) {
      answerLines.set(currentIdx, `${answerLines.get(currentIdx) ?? ""}\n${line}`);
    }
  }
  questions.forEach((q, i) => {
    const ans = answerLines.get(i)?.trim();
    if (!ans) return;
    answered = true;
    const findIdx = (s: string) => q.options.findIndex(o => o.label === s || o.label.replace(/^\(Recommended\)\s*/, "") === s);
    const whole = findIdx(ans);
    if (whole >= 0) {
      selections[i] = [whole];
      return;
    }
    if (q.multiSelect) {
      const parts = ans.split(/,\s*/).map(findIdx);
      if (parts.length > 0 && parts.every(n => n >= 0)) {
        selections[i] = parts;
        return;
      }
    }
    freeText[i] = ans;
  });

  return {
    id: `hist:step:${stepIndex}`,
    title: "Antigravity 想确认一下",
    questions,
    selections,
    freeText,
    skipped: !answered,
  };
}

export function parseAgyTranscript(raw: string, cards = new Map<string, Card>()): HistoryMessage[] | undefined {
  const entries: TranscriptEntry[] = [];
  let nonEmptyLines = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    nonEmptyLines++;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed as TranscriptEntry);
    } catch {
      // 写到一半的最后一行，跳过
    }
  }
  if (nonEmptyLines > 0 && entries.length === 0) return undefined;

  const pendingCards = new Map(cards);
  const messages: HistoryMessage[] = [];
  const assistant = (ts?: number): HistoryMessage => {
    const last = messages.at(-1);
    if (last?.role === "assistant") {
      if (ts && Number.isFinite(ts)) last.ts = ts;
      return last;
    }
    const next: HistoryMessage = { role: "assistant", text: "", ...(ts && Number.isFinite(ts) ? { ts } : {}) };
    messages.push(next);
    return next;
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const ts = Date.parse(entry.created_at ?? "");
    const validTs = Number.isFinite(ts) ? ts : undefined;

    if (entry.type === "USER_INPUT") {
      if (entry.source && entry.source !== "USER_EXPLICIT" && entry.source !== "USER") continue;
      if (typeof entry.content !== "string") continue;
      const extracted = extractUserContent(entry.content);
      const parsed = splitAttachmentNote(stripContext(extracted));
      if (!parsed.text && parsed.attachments.length === 0) continue;
      messages.push({
        role: "user",
        text: parsed.text,
        ...(parsed.attachments.length ? { attachments: parsed.attachments } : {}),
        ...(validTs ? { ts: validTs } : {}),
      });
      continue;
    }

    if (entry.type !== "PLANNER_RESPONSE") continue;

    if (typeof entry.thinking === "string" && entry.thinking.trim()) {
      (assistant(validTs).steps ??= []).push(entry.thinking.trim());
    }

    if (Array.isArray(entry.tool_calls)) {
      for (let k = 0; k < entry.tool_calls.length; k++) {
        const call = entry.tool_calls[k];
        if (!call?.name) continue;
        if (call.name === "update_steps") {
          const todos = todosFromSteps(call.args);
          if (todos) assistant(validTs).todos = todos;
          continue;
        }
        if (call.name === "ask_question") {
          // 紧随 PLANNER_RESPONSE 之后的第 k 条 GENERIC 即为该工具调用的返回
          const nextEntry = entries[i + 1 + k];
          const responseText = nextEntry?.type === "GENERIC" && typeof nextEntry.content === "string" ? nextEntry.content : undefined;
          const card = parseTranscriptQuestion(entry.step_index ?? i, call.args, responseText, pendingCards);
          if (card) {
            const last = messages.at(-1);
            if (last?.role === "assistant") last.segment = true;
            messages.push({ role: "question", text: card.title, question: card, ...(validTs ? { ts: validTs } : {}) });
          }
          continue;
        }
        (assistant(validTs).steps ??= []).push(describeAgyTool(call.name, call.args));
      }
    }

    if (typeof entry.content === "string" && entry.content.trim()) {
      const last = messages.at(-1);
      if (last?.role === "assistant" && last.text) {
        messages.push({ role: "assistant", text: entry.content, ...(validTs ? { ts: validTs } : {}) });
      } else {
        const a = assistant(validTs);
        a.text = entry.content;
      }
    }
  }

  return messages.filter(m => m.text || m.attachments?.length || m.steps?.length || m.todos?.length);
}

/** 直读本地 transcript_full.jsonl；文件不存在或解析失败时返回 undefined，交由上层回退 ACP。 */
export function readLocalHistory(id: string, cards = new Map<string, Card>()): HistoryMessage[] | undefined {
  const file = transcriptFile(id);
  if (!file) return undefined;
  try {
    return parseAgyTranscript(fs.readFileSync(file, "utf8"), cards);
  } catch {
    return undefined;
  }
}
