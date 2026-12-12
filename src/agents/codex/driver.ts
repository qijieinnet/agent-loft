// Codex 驱动：官方 `codex app-server`（Codex 桌面版和 IDE 插件走的那条路）。
//
// 不用 @openai/codex-sdk：它是 `codex exec --json` 的薄封装，没有任何审批回调。
import { appServer } from "./app-server.js";
import { describeRateLimits, readAccountKey, readRateLimits, toQuota } from "./account.js";
import { diagnose } from "./errors.js";
import { isolatedCompletionConfig, CodexSession, summarize } from "./session.js";
import os from "node:os";
import { config, onConfigChange } from "../../core/config.js";
import { splitAttachmentNote } from "../../core/uploads.js";
import { stripContext } from "../../core/expert-prompt.js";
import type {
  AgentDriver,
  AgentEvents,
  AgentSession,
  CompleteRequest,
  QuickAskRequest,
  HistoryMessage,
  InteractionHost,
  ModelInfo,
  QuotaInfo,
  RuntimeInfo,
  SessionOptions,
  SessionSummary,
} from "../../core/types.js";
import type { ModelListResponse, Thread, ThreadListResponse } from "./protocol.js";

function titleOf(thread: Thread): string {
  const name = thread.name?.trim();
  if (name) return name;
  const preview = thread.preview && stripContext(thread.preview).replace(/\s+/g, " ").trim();
  if (!preview) return "(无标题)";
  return preview.length > 60 ? `${preview.slice(0, 60)}…` : preview;
}

type HistoryItem = {
  type: string;
  text?: string;
  phase?: string | null;
  command?: string;
  content?: { type: string; text?: string; path?: string }[];
  changes?: { path: string }[];
  server?: string;
  tool?: string;
  query?: string;
  summary?: string[];
};

type HistoryTurn = {
  id?: string;
  items?: HistoryItem[];
  startedAt?: number | null;
  completedAt?: number | null;
};

export class CodexDriver implements AgentDriver {
  readonly id = "codex";
  readonly label = "Codex";
  readonly capabilities = { effort: true, fork: true, cost: false, streaming: true };
  private unsubscribe: (() => void) | null = null;

  async start(): Promise<void> {
    const info = await appServer.start();
    console.log(`[codex] app-server 就绪，CODEX_HOME=${info.codexHome ?? "(默认)"}`);
    // 换了 codex 路径或 CODEX_HOME 就重拉 app-server
    this.unsubscribe = onConfigChange((next, prev) => {
      const a = next.agents.codex;
      const b = prev.agents.codex;
      if (a.path === b.path && a.home === b.home) return;
      if (!a.enabled) return;
      void appServer
        .restart("codex 配置已变更")
        .then(() => console.log("[codex] 配置变更，app-server 已重启"))
        .catch((err) => console.error("[codex] 重启 app-server 失败:", err));
    });
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    await appServer.stop();
  }

  createSession(opts: SessionOptions, events: AgentEvents, host: InteractionHost): AgentSession {
    return new CodexSession(opts, events, host);
  }

  async listSessions(cwd: string | undefined, limit = 10): Promise<SessionSummary[]> {
    try {
      const res = await appServer.call<ThreadListResponse>("thread/list", {
        ...(cwd ? { cwd } : {}),
        limit,
        sortKey: "updated_at",
        sortDirection: "desc",
      });
      return (res.data ?? []).map((thread) => ({
        id: thread.id,
        title: titleOf(thread),
        ...(thread.cwd ? { cwd: thread.cwd } : {}),
        updatedAt: ((thread.updatedAt ?? thread.createdAt) || 0) * 1000,
      }));
    } catch (err) {
      console.error("[codex] 读取会话列表失败:", err);
      return [];
    }
  }

  async sessionExists(id: string): Promise<boolean> {
    try {
      await appServer.call("thread/read", { threadId: id, includeTurns: false });
      return true;
    } catch {
      return false;
    }
  }

  async sessionTitle(id: string): Promise<string | undefined> {
    const res = await appServer.call<{ thread: Thread }>("thread/read", { threadId: id, includeTurns: false });
    const name = res.thread.name?.replace(/\s+/g, " ").trim();
    if (name) return name;
    // app-server 不会自动起名（Codex App / TUI 是在客户端自己生成的），开了设置就由这边生成一次
    const c = config().agents.codex;
    if (!c.autoTitle || this.titled.has(id)) return undefined;
    this.titled.add(id);
    return this.generateTitle(id, c.titleModel).catch((err) => {
      console.error("[codex] 生成会话名称失败:", err instanceof Error ? err.message : err);
      return undefined;
    });
  }

  /** 本进程里已经生成过（或试过）名称的线程：失败了也不反复重试，每轮结束都会来问 */
  private titled = new Set<string>();

  private async *readTurns(id: string, itemsView: "full" | "notLoaded" = "full"): AsyncGenerator<HistoryTurn, void> {
    const { thread } = await appServer.call<{
      thread: { historyMode?: string; turns?: HistoryTurn[] };
    }>("thread/read", { threadId: id, includeTurns: true });
    if (thread.historyMode !== "paginated") {
      yield* thread.turns ?? [];
      return;
    }

    // 分页历史的 thread/read 即使带 includeTurns 也只返回元数据。
    let cursor: string | null = null;
    do {
      const page: { data: HistoryTurn[]; nextCursor: string | null } = await appServer.call("thread/turns/list", {
        threadId: id,
        sortDirection: "asc",
        itemsView,
        ...(cursor ? { cursor } : {}),
      });
      yield* page.data;
      cursor = page.nextCursor;
    } while (cursor);
  }

  /** 按第一轮的问答起个短标题，写回线程（thread/name/set），Codex App 里也能看到 */
  private async generateTitle(id: string, model: string): Promise<string | undefined> {
    const { value: turn } = await this.readTurns(id).next();
    const items = turn?.items ?? [];
    const user = items
      .filter((i) => i.type === "userMessage")
      .flatMap((i) => (i.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")))
      .join("\n");
    const question = splitAttachmentNote(stripContext(user)).text.trim();
    if (!question) return undefined;
    const answer = items
      .filter((i) => i.text && (i.type === "plan" || (i.type === "agentMessage" && i.phase !== "commentary")))
      .map((i) => i.text)
      .join("\n\n");
    const out = (await this.complete({
      system: "你给对话起标题。根据用户的第一条消息（和助手的回复）概括这次对话在做什么，输出一个简短的标题：和用户用同一种语言，中文不超过 15 个字，不加引号、句号和表情。",
      prompt: `用户：\n${question.slice(0, 2000)}${answer ? `\n\n助手：\n${answer.slice(0, 1500)}` : ""}`,
      schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false },
      ...(model ? { model } : {}),
      timeoutMs: 60_000,
    })) as { title?: unknown };
    const title = String(out?.title ?? "")
      .replace(/\s+/g, " ")
      .replace(/^["'“”‘’「」《》]+|["'“”‘’「」《》。.]+$/g, "")
      .trim()
      .slice(0, 80);
    if (!title) return undefined;
    await appServer.call("thread/name/set", { threadId: id, name: title });
    return title;
  }

  async readHistory(id: string): Promise<HistoryMessage[]> {
    const out: HistoryMessage[] = [];
    for await (const turn of this.readTurns(id)) {
      let assistant: HistoryMessage | null = null;
      const ts = turn.startedAt ? turn.startedAt * 1000 : undefined;
      for (const item of turn.items ?? []) {
        if (item.type === "userMessage") {
          const raw = (item.content ?? [])
            .map((c) => (c.type === "text" ? (c.text ?? "") : ""))
            .filter(Boolean)
            .join("\n");
          // 附件清单拆出来单独展示；没有清单的图片（别处发的）只能留个占位
          const { text, attachments } = splitAttachmentNote(stripContext(raw));
          const bareImages = attachments.length ? 0 : (item.content ?? []).filter((c) => c.type === "localImage").length;
          out.push({
            role: "user",
            ...(turn.id ? { anchor: turn.id } : {}),
            text: bareImages ? [text, ...Array(bareImages).fill("📎 图片")].filter(Boolean).join("\n") : text,
            ...(attachments.length ? { attachments } : {}),
            ...(ts ? { ts } : {}),
          });
          continue;
        }
        assistant ??= { role: "assistant", text: "", steps: [] };
        if ((item.type === "agentMessage" || item.type === "plan") && item.text?.trim()) {
          if (item.type === "agentMessage" && item.phase === "commentary") assistant.steps!.push(`💬 ${summarize(item.text)}`);
          else assistant.text += (assistant.text ? "\n\n" : "") + item.text;
        } else if (item.type === "commandExecution" && item.command) {
          assistant.steps!.push(`🔧 ${summarize(item.command, 70)}`);
        } else if (item.type === "fileChange" && item.changes?.length) {
          assistant.steps!.push(`📝 ${summarize(item.changes.map((c) => c.path).join("、"), 90)}`);
        } else if (item.type === "mcpToolCall") {
          assistant.steps!.push(`🔌 ${item.server}.${item.tool}`);
        } else if (item.type === "webSearch") {
          assistant.steps!.push(`🔍 ${summarize(item.query ?? "", 60)}`);
        } else if (item.type === "reasoning" && item.summary?.length) {
          assistant.steps!.push(`💭 ${summarize(item.summary.join(" "))}`);
        }
      }
      if (assistant && (assistant.text || assistant.steps?.length)) {
        const done = turn.completedAt ? turn.completedAt * 1000 : ts;
        out.push({ ...assistant, ...(done ? { ts: done } : {}), ...(turn.id ? { anchor: turn.id } : {}) });
      }
    }
    return out;
  }

  /** anchor 是轮次 id：分叉到这一轮为止（含） */
  async forkAt(id: string, cwd: string, anchor?: string): Promise<string> {
    const res = await appServer.call<{ thread: Thread }>("thread/fork", {
      threadId: id,
      ...(anchor ? { lastTurnId: anchor } : {}),
      cwd,
      excludeTurns: true,
    });
    // 只是复制，这边不接管：等这条会话真正发消息时再由 CodexSession 去 resume
    void appServer.call("thread/unsubscribe", { threadId: res.thread.id }).catch(() => {});
    return res.thread.id;
  }

  async rewindTo(id: string, cwd: string, anchor: string): Promise<string | undefined> {
    let previous: string | undefined;
    for await (const turn of this.readTurns(id, "notLoaded")) {
      if (turn.id === anchor) return previous ? this.forkAt(id, cwd, previous) : undefined;
      previous = turn.id;
    }
    throw new Error("在会话记录里找不到这条消息，请刷新后重试");
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await appServer.call<ModelListResponse>("model/list", {});
    return (res.data ?? [])
      .filter((m) => !m.hidden)
      .map((m) => {
        const fast = m.serviceTiers?.find((tier) => tier.id === "priority");
        return {
          id: m.model,
          label: m.displayName || m.model,
          ...(m.description ? { description: m.description } : {}),
          ...(m.supportedReasoningEfforts?.length
            ? { efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort) }
            : {}),
          ...(m.defaultReasoningEffort ? { defaultEffort: m.defaultReasoningEffort } : {}),
          ...(fast ? { fastMode: { description: fast.description } } : {}),
          ...(m.isDefault ? { isDefault: true } : {}),
        };
      });
  }

  catalog(): Promise<ModelInfo[]> {
    return this.listModels();
  }

  /** config.toml 里的默认值（config/read），不需要为此建 thread。 */
  async defaults(): Promise<RuntimeInfo> {
    const c = config().agents.codex;
    try {
      const res = await appServer.call<{
        config?: { model?: string | null; model_reasoning_effort?: string | null };
      }>("config/read", {});
      const fromToml = res.config ?? {};
      const model = c.defaultModel || fromToml.model || undefined;
      const effort = c.defaultEffort || fromToml.model_reasoning_effort || undefined;
      return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    } catch (err) {
      console.error("[codex] 读取默认配置失败:", err);
      return {};
    }
  }

  async statusLines(): Promise<string[]> {
    const quota = config().web.quotaEnabled ? describeRateLimits(await readRateLimits()) : [];
    return [`默认沙箱：${config().agents.codex.sandbox}`, ...(quota.length > 0 ? ["", ...quota] : [])];
  }

  async quota(): Promise<QuotaInfo | null> {
    const [limits, account] = await Promise.all([readRateLimits(), readAccountKey()]);
    return toQuota(limits, account);
  }

  /**
   * 后台整理记忆：临时 thread（ephemeral，不落记录、不进会话列表），工具、技能、MCP、联网全关，
   * 只读沙箱，思考程度 low，用 outputSchema 拿 JSON。
   */
  async complete(req: CompleteRequest): Promise<unknown> {
    return JSON.parse(await this.isolatedTurn(req, AbortSignal.timeout(req.timeoutMs ?? 120_000)));
  }

  private async isolatedTurn(req: CompleteRequest | QuickAskRequest, signal: AbortSignal, onDelta?: (delta: string) => void) {
    signal.throwIfAborted();
    const cwd = os.tmpdir();
    const overrides = await isolatedCompletionConfig(cwd);
    signal.throwIfAborted();
    const res = await appServer.call<{ thread: Thread }>("thread/start", {
      cwd, ephemeral: true, ...(req.model ? { model: req.model } : {}),
      approvalPolicy: "never", sandbox: "read-only", baseInstructions: req.system, config: overrides,
    });
    const threadId = res.thread.id;
    let text = "";
    const commentary = new Set<string>();
    let turnId: string | undefined;
    let unsubscribe = () => {};
    let onExit = () => {};
    let cancelRequested = false;
    const cancel = () => {
      cancelRequested = true;
      if (turnId) void appServer.call("turn/interrupt", { threadId, turnId }).catch(() => {});
    };
    let onAbort = () => {};
    const done = new Promise<void>((resolve, reject) => {
      onAbort = () => {
        cancel();
        reject(signal.reason);
      };
      onExit = appServer.onExit(reason => reject(new Error(reason)));
      unsubscribe = appServer.onNotification((method, params) => {
        const p = params as { threadId?: string; delta?: string; itemId?: string; item?: { id?: string; type?: string; text?: string; phase?: string | null };
          turn?: { status?: string; error?: { message?: string } } };
        if (p.threadId !== threadId) return;
        if (method === "item/started" && p.item?.phase === "commentary" && p.item.id) commentary.add(p.item.id);
        if (method === "item/agentMessage/delta" && p.delta && !commentary.has(p.itemId ?? "")) onDelta?.(p.delta);
        if (method === "item/completed" && p.item?.type === "agentMessage" && p.item.phase !== "commentary") text = p.item.text ?? text;
        if (method === "turn/completed") {
          if (p.turn?.status === "completed") resolve();
          else reject(new Error(p.turn?.error?.message ?? "后台调用已中断"));
        }
      });
    });
    done.catch(() => {});
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      signal.throwIfAborted();
      const started = await appServer.call<{ turn: { id: string } }>("turn/start", {
        threadId, input: [{ type: "text", text: req.prompt, text_elements: [] }],
        effort: "low", ...("schema" in req ? { outputSchema: req.schema } : {}),
      });
      turnId = started.turn.id;
      if (cancelRequested || signal.aborted) cancel();
      await done;
      return text;
    } finally {
      unsubscribe();
      onExit();
      signal.removeEventListener("abort", onAbort);
      void appServer.call("thread/unsubscribe", { threadId }).catch(() => {});
    }
  }

  async quickAsk(req: QuickAskRequest, onDelta: (delta: string) => void, signal?: AbortSignal) {
    signal?.throwIfAborted();
    // 只用当前账号列出的轻量模型，兼容没有 mini 的自定义提供商。
    const model = req.model || (await this.listModels().catch(() => [])).find(m =>
      /(?:^|[-.])mini(?:[-.]|$)/i.test(m.id) && (!m.efforts || m.efforts.includes("low")))?.id;
    const text = await this.isolatedTurn({ ...req, model }, signal ?? AbortSignal.timeout(120_000), onDelta);
    return { text, by: model ? `${this.label} · ${model}` : this.label };
  }

  diagnose(err: unknown) {
    return diagnose(err);
  }
}
