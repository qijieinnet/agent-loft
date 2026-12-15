// Oh My Pi 本地会话记录读取（~/.omp/agent/sessions/<目录编码>/<时间戳>_<uuid>.jsonl）：
// 独立解析 OMP JSONL 格式，不与 pi 共享任何代码或目录；读不到时由 OmpDriver 回退到 ACP session/list、session/load。
import fs from "node:fs";
import path from "node:path";
import { stripContext } from "../../core/expert-prompt.js";
import type { HistoryMessage, SessionSummary } from "../../core/types.js";
import { splitAttachmentNote } from "../../core/uploads.js";
import { sessionsRoot } from "./sdk.js";

/** OMP 会话 ID（UUID 或安全标识符） */
export const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

type JsonlEntry = {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  updatedAt?: string;
  title?: string;
  cwd?: string;
  message?: {
    role?: string;
    content?: unknown;
    timestamp?: number;
  };
};

type SessionMeta = {
  id: string;
  file: string;
  cwd?: string;
  title?: string;
  updatedAt: number;
};

function summarize(text: string, max = 120): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

function canonicalDir(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function parseTimestamp(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string" && v) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

function extractUserText(content: unknown): { text: string; images: number } {
  if (typeof content === "string") return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: "", images: 0 };
  const parts: string[] = [];
  let images = 0;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as { type?: string; text?: string };
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "image") images++;
  }
  return { text: parts.join("\n"), images };
}

function parseMeta(file: string): SessionMeta | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return undefined;
  }
  let raw: string;
  try {
    // 头部信息和第一条用户消息通常在前 64KB 内
    const fd = fs.openSync(file, "r");
    try {
      const len = Math.min(stat.size, 65_536);
      const buf = Buffer.allocUnsafe(len);
      const read = fs.readSync(fd, buf, 0, len, 0);
      raw = buf.toString("utf8", 0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }

  let id: string | undefined;
  let cwd: string | undefined;
  let explicitTitle: string | undefined;
  let fallbackTitle: string | undefined;
  let updatedAt = Math.round(stat.mtimeMs);

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: JsonlEntry;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      entry = parsed as JsonlEntry;
    } catch {
      continue;
    }
    if (entry.type === "title") {
      const t = entry.title?.trim();
      if (t) explicitTitle = t;
      const ts = parseTimestamp(entry.updatedAt);
      if (ts && ts > updatedAt) updatedAt = ts;
    } else if (entry.type === "session") {
      if (typeof entry.id === "string" && SESSION_ID.test(entry.id)) id = entry.id;
      if (typeof entry.cwd === "string" && entry.cwd) cwd = entry.cwd;
      const ts = parseTimestamp(entry.timestamp);
      if (ts && !updatedAt) updatedAt = ts;
    } else if (entry.type === "message" && entry.message?.role === "user" && !fallbackTitle) {
      const { text } = extractUserText(entry.message.content);
      const clean = splitAttachmentNote(stripContext(text)).text.replace(/\s+/g, " ").trim();
      if (clean) fallbackTitle = clean.length > 60 ? `${clean.slice(0, 60)}…` : clean;
    }
    if (id && (explicitTitle || fallbackTitle)) break;
  }

  if (!id) {
    // 从文件名 <timestamp>_<id>.jsonl 提取
    const base = path.basename(file, ".jsonl");
    const idx = base.lastIndexOf("_");
    const candidate = idx >= 0 ? base.slice(idx + 1) : base;
    if (SESSION_ID.test(candidate)) id = candidate;
  }
  if (!id) return undefined;
  return { id, file, cwd, title: explicitTitle || fallbackTitle, updatedAt };
}

function walkSessionFiles(): string[] {
  const root = sessionsRoot();
  if (!fs.existsSync(root)) return [];
  const files: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    const full = path.join(root, ent.name);
    if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      files.push(full);
    } else if (ent.isDirectory()) {
      try {
        for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
          if (sub.isFile() && sub.name.endsWith(".jsonl")) files.push(path.join(full, sub.name));
        }
      } catch {
        // 跳过不可读子目录
      }
    }
  }
  return files;
}

/** 按会话 id 查找对应的本地 JSONL 文件。 */
export function sessionFile(id: string): string | undefined {
  if (!SESSION_ID.test(id)) return undefined;
  const suffix = `_${id}.jsonl`;
  const exact = `${id}.jsonl`;
  for (const file of walkSessionFiles()) {
    const base = path.basename(file);
    if (base === exact || base.endsWith(suffix)) return file;
  }
  return undefined;
}

/** 从本地 sessions 目录列出 OMP 会话；目录不存在返回 undefined，交给上层回退 ACP。 */
export function listLocalSessions(cwd: string | undefined, limit: number): SessionSummary[] | undefined {
  const root = sessionsRoot();
  if (!fs.existsSync(root)) return undefined;
  const targetAbs = cwd ? path.resolve(cwd) : undefined;
  const targetReal = cwd ? canonicalDir(cwd) : undefined;

  const metas: SessionMeta[] = [];
  for (const file of walkSessionFiles()) {
    const meta = parseMeta(file);
    if (!meta) continue;
    if (targetAbs && meta.cwd) {
      const mAbs = path.resolve(meta.cwd);
      const mReal = canonicalDir(meta.cwd);
      if (mAbs !== targetAbs && mReal !== targetReal && mAbs !== targetReal && mReal !== targetAbs) continue;
    } else if (targetAbs && !meta.cwd) {
      continue;
    }
    metas.push(meta);
  }
  metas.sort((a, b) => b.updatedAt - a.updatedAt);
  return metas.slice(0, limit).map((m) => ({
    id: m.id,
    title: m.title || "未命名会话",
    ...(m.cwd ? { cwd: m.cwd } : {}),
    updatedAt: m.updatedAt,
  }));
}

export function localSessionExists(id: string): boolean {
  return !!sessionFile(id);
}

export function localSessionTitle(id: string): string | undefined {
  const file = sessionFile(id);
  if (!file) return undefined;
  return parseMeta(file)?.title;
}

function describeToolCall(name: string, args: Record<string, unknown> | undefined): string {
  if (!args) return `🔧 ${name}`;
  const pathVal = typeof args.path === "string" ? args.path : typeof args.file === "string" ? args.file : "";
  const cmdVal = typeof args.command === "string" ? args.command : "";
  const queryVal = typeof args.query === "string" ? args.query : typeof args.pattern === "string" ? args.pattern : "";
  if (name === "bash" && cmdVal) return `🔧 $ ${summarize(cmdVal, 80)}`;
  if ((name === "read" || name === "write" || name === "edit" || name === "ast_edit") && pathVal) {
    return `${name === "read" ? "📖" : "📝"} ${name}: ${summarize(pathVal, 90)}`;
  }
  if ((name === "grep" || name === "glob" || name === "find" || name === "web_search") && queryVal) {
    return `🔍 ${name}: ${summarize(queryVal, 80)}`;
  }
  return `🔧 ${name}`;
}

/** 读取本地 JSONL 对话历史；找不到文件返回 undefined，交给上层回退 ACP session/load。 */
export function readLocalHistory(id: string): HistoryMessage[] | undefined {
  const file = sessionFile(id);
  if (!file) return undefined;
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }

  const entries: JsonlEntry[] = [];
  const byId = new Map<string, JsonlEntry>();
  let lastLeafId: string | undefined;

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: JsonlEntry;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      entry = parsed as JsonlEntry;
    } catch {
      continue;
    }
    entries.push(entry);
    if (typeof entry.id === "string" && entry.id) {
      byId.set(entry.id, entry);
      if (entry.type === "message") lastLeafId = entry.id;
    }
  }

  // 沿最新消息节点的 parentId 链还原主干；如果没有树结构则退回顺序遍历
  let ordered: JsonlEntry[];
  if (lastLeafId && byId.has(lastLeafId)) {
    const chain: JsonlEntry[] = [];
    const seen = new Set<string>();
    let cur: string | null | undefined = lastLeafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      chain.push(node);
      cur = node.parentId;
    }
    chain.reverse();
    ordered = chain;
  } else {
    ordered = entries;
  }

  const out: HistoryMessage[] = [];
  let assistant: HistoryMessage | null = null;
  const flush = () => {
    if (!assistant) return;
    if (assistant.steps && assistant.steps.length === 0) delete assistant.steps;
    if (assistant.text || assistant.steps?.length || assistant.todos?.length) out.push(assistant);
    assistant = null;
  };

  for (const entry of ordered) {
    if (entry.type !== "message" || !entry.message) continue;
    const role = entry.message.role;
    const ts = parseTimestamp(entry.message.timestamp) ?? parseTimestamp(entry.timestamp);

    if (role === "user") {
      flush();
      const { text: rawText, images } = extractUserText(entry.message.content);
      const { text, attachments } = splitAttachmentNote(stripContext(rawText));
      const bareImages = attachments.length ? 0 : images;
      const body = bareImages ? [text, ...Array(bareImages).fill("📎 图片")].filter(Boolean).join("\n") : text;
      if (!body && attachments.length === 0) continue;
      out.push({
        role: "user",
        text: body,
        ...(attachments.length ? { attachments } : {}),
        ...(ts ? { ts } : {}),
      });
      continue;
    }

    if (role !== "assistant") continue;
    if (!assistant) assistant = { role: "assistant", text: "", steps: [] };
    if (ts) assistant.ts = ts;

    const blocks = Array.isArray(entry.message.content)
      ? (entry.message.content as Record<string, unknown>[])
      : typeof entry.message.content === "string"
        ? [{ type: "text", text: entry.message.content }]
        : [];

    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        assistant.text += (assistant.text ? "\n\n" : "") + block.text;
      } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
        assistant.steps!.push(`💭 ${summarize(block.thinking)}`);
      } else if ((block.type === "toolCall" || block.type === "tool_use") && typeof block.name === "string") {
        const args = (block.arguments ?? block.input) as Record<string, unknown> | undefined;
        assistant.steps!.push(describeToolCall(block.name, args));
      }
    }
  }
  flush();
  return out;
}
