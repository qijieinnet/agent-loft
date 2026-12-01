import { ToolProgress, todosOf } from "./updates.js";
import { savedCards } from "./history.js";
import { readCatalog } from "./catalog.js";
import { stripContext } from "../../core/expert-prompt.js";
import { splitAttachmentNote } from "../../core/uploads.js";
import { config } from "../../core/config.js";
import type { AgentDriver, AgentEvents, AgentSession, HistoryMessage, InteractionHost, SessionOptions, SessionSummary } from "../../core/types.js";
import { AcpError } from "../acp/connection.js";
import { cachedProbe } from "../claude/probe.js";
import { chunkText, withConnection } from "./protocol.js";
import { probeQuota } from "./quota.js";
import { AgySession } from "./session.js";

type ListReply = { sessions: { sessionId: string; cwd?: string; title?: string; updatedAt?: string }[]; nextCursor?: string };

function sessions(cwd: string | undefined, limit: number, id?: string) {
  return withConnection(cwd, async conn => {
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
  });
}

export class AgyDriver implements AgentDriver {
  readonly id = "agy";
  readonly label = "Antigravity";
  readonly capabilities = { effort: true, fork: false, cost: false, streaming: true };

  async start() {}
  async stop() {}
  createSession(opts: SessionOptions, events: AgentEvents, host: InteractionHost) {
    return new AgySession(opts, events, host);
  }
  listSessions(cwd?: string, limit = 10) { return sessions(cwd, limit); }
  async sessionExists(id: string) { return (await sessions(undefined, 1, id)).length > 0; }
  async readHistory(id: string, cwd: string) {
    const cards = savedCards(config().agents.agy.owner, id);
    return withConnection(cwd, async conn => {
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
    });
  }
  listModels(session: AgentSession) { return (session as AgySession).listModels(); }
  async catalog() { return (await readCatalog()).models; }
  async commands() {
    return [...(await readCatalog()).commands, { name: "steer", args: "<补充内容>", description: "向正在运行的 AGY 补充指令", builtin: true }];
  }
  async sessionTitle(id: string, cwd: string) {
    const title = (await sessions(cwd, 1, id))[0]?.title;
    return title && title !== "未命名会话" ? title : undefined;
  }
  async defaults() {
    const cfg = config().agents.agy;
    return { model: cfg.defaultModel || undefined, effort: cfg.defaultEffort || undefined };
  }
  private quotaCache?: { key: string; read: () => ReturnType<typeof probeQuota> };
  quota() {
    const { path, owner } = config().agents.agy;
    const key = JSON.stringify([path, owner]);
    if (this.quotaCache?.key !== key) this.quotaCache = { key, read: cachedProbe(60_000, "Antigravity 额度", () => probeQuota(path),
      { windows: [], extra: "暂时读不到 AGY 订阅额度，请检查 CLI 登录状态后刷新。" }) };
    return this.quotaCache.read();
  }
  async statusLines() {
    const q = config().web.quotaEnabled ? await this.quota() : null;
    return q ? [...q.windows.map(w => `${w.label}：已用 ${Math.round(w.percent)}%`), ...(q.extra ? [q.extra] : [])] : [];
  }
  diagnose(err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "interrupted") return { chatMessage: "这一轮已中断。", consoleHint: message, kind: "turn_aborted" };
    const login = err instanceof AcpError && err.code === -32000;
    const hint = login ? "请在运行 Loft 的系统账号下执行 agy acp --login" : message;
    return { chatMessage: hint, consoleHint: hint, kind: login ? "auth" : "agy" };
  }
}
