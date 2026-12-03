import type { HistoryMessage, SessionSummary } from "../../core/types.js";
import { stripContext } from "../../core/expert-prompt.js";
import { splitAttachmentNote } from "../../core/uploads.js";
import type { AcpConnection } from "./connection.js";
import { chunkText } from "./protocol.js";
import { ToolProgress, todosOf } from "./updates.js";

type ListReply = { sessions: { sessionId: string; cwd?: string; title?: string; updatedAt?: string }[]; nextCursor?: string };

export async function listAcpSessions(conn: AcpConnection, cwd: string | undefined, limit: number, id?: string) {
  const out: SessionSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page: ListReply = await conn.request("session/list", { cwd, cursor });
    for (const s of page.sessions) {
      if (id && s.sessionId !== id) continue;
      out.push({ id: s.sessionId, title: s.title || "未命名会话", cwd: s.cwd, updatedAt: Date.parse(s.updatedAt ?? "") || 0 });
      if (out.length >= limit) return out;
    }
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (cursor);
  return out;
}

export async function readAcpHistory(conn: AcpConnection, id: string, cwd: string, cards = new Map<string, NonNullable<HistoryMessage["question"]>>()) {
  const messages: HistoryMessage[] = [];
  let lastId: unknown;
  let assistantId: unknown;
  let tools = new ToolProgress();
  const assistant = (): HistoryMessage => {
    const last = messages.at(-1);
    if (last?.role === "assistant") return last;
    const next: HistoryMessage = { role: "assistant", text: "" };
    messages.push(next);
    return next;
  };
  conn.onUpdate = (sid, u) => {
    if (sid !== id) return;
    if (u.sessionUpdate === "tool_call" && typeof u.toolCallId === "string") {
      const question = cards.get(u.toolCallId);
      if (question) {
        const last = messages.at(-1);
        if (last?.role === "assistant") last.segment = true;
        messages.push({ role: "question", text: question.title, question });
        cards.delete(u.toolCallId);
        return;
      }
    }
    const step = tools.step(u);
    if (step) (assistant().steps ??= []).push(step);
    const todos = todosOf(u);
    if (todos) assistant().todos = todos;
    const text = chunkText(u);
    if (!text) return;
    if (u.sessionUpdate === "agent_thought_chunk") (assistant().steps ??= []).push(text);
    if (u.sessionUpdate === "agent_message_chunk") {
      const last = messages.at(-1);
      if (last?.role === "assistant" && last.text && u.messageId !== assistantId) {
        messages.push({ role: "assistant", text });
      } else assistant().text += text;
      assistantId = u.messageId;
    }
    if (u.sessionUpdate === "user_message_chunk") {
      const last = messages.at(-1);
      if (last?.role === "user" && lastId === u.messageId) last.text += text;
      else messages.push({ role: "user", text });
      tools = new ToolProgress();
    }
    lastId = u.messageId;
  };
  await conn.request("session/load", { sessionId: id, cwd, mcpServers: [] });
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const parsed = splitAttachmentNote(stripContext(msg.text));
    msg.text = parsed.text;
    if (parsed.attachments.length) msg.attachments = parsed.attachments;
  }
  return messages.filter(m => m.text || m.attachments?.length || m.steps?.length || m.todos?.length);
}
