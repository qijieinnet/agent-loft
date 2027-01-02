import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import type { AgentEvents, AgentSession, InteractionHost, InteractionOutcome, InteractionSpec, InterruptOptions, RuntimeInfo, SessionOptions, UserInput } from "../../core/types.js";
import type { PermissionLevel } from "../../core/permission.js";
import { wrapContext } from "../../core/expert-prompt.js";
import { describeAttachments, readTextAttachment } from "../../core/uploads.js";
import { AcpConnection, initialize, type ConfigOption, type PermissionRequest, type PermissionOutcome, type SessionUpdate } from "../acp/connection.js";
import { appendPrompt, mcpServersOf } from "../acp/context.js";
import { config } from "../../core/config.js";
import { saveAnswer } from "./history.js";
import { readCatalog } from "./catalog.js";
import { flatOptions } from "../acp/connection.js";
import { contextOf, ToolProgress, todosOf, turnUsage } from "../acp/updates.js";
import { answerForm } from "./questions.js";
import { chunkText, connect, modelsOf, type SessionReply } from "./protocol.js";

type PromptReply = { stopReason: string; usage?: Record<string, unknown> };
type Turn = { result?: Promise<PromptReply>; stopping?: Promise<void>; tokens?: number; cancelled: boolean; prompting: boolean; text: string; tools: ToolProgress };

export class AgySession implements AgentSession {
  sessionId: string | undefined;
  private conn?: AcpConnection;
  private ready?: Promise<AcpConnection>;
  private warming?: Promise<void>;
  private options: ConfigOption[] = [];
  private images = false;
  private embedText = false;
  private planRevision = 0;
  private contextPending = true;
  private disposed = false;
  private queue: UserInput[] = [];
  private active?: Turn;
  private grantSession = false;
  private permissionRevision = 0;
  private readonly owner = config().agents.agy.owner;

  constructor(
    private opts: SessionOptions,
    private events: AgentEvents,
    private host: InteractionHost,
    private readonly onTurnComplete?: () => void,
  ) {
    if (opts.fork || opts.expert) throw new Error("Antigravity 只支持内置专家和原会话续聊");
    this.sessionId = opts.resumeId;
    this.contextPending = !opts.skipInitialContext;
  }

  async warmup() {
    if (this.disposed || this.active) return;
    // 与 send 共享启动和配置；预热失败时由正常发送路径重试。
    this.warming ??= this.start().then(async conn => {
      if (!this.disposed && this.conn === conn) await this.configure(conn);
    }).catch(() => {}).finally(() => {
      this.warming = undefined;
    });
    await this.warming;
  }

  private async start(): Promise<AcpConnection> {
    if (this.disposed) throw new Error("会话已关闭");
    if (this.ready) return this.ready;
    this.events.onStatus?.("正在启动 Antigravity…");
    const conn = connect(this.opts.cwd, this.opts.skills?.env);
    this.conn = conn;
    conn.onExit = () => {
      if (this.conn === conn) {
        this.grantSession = false;
        this.conn = undefined;
        this.ready = undefined;
      }
    };
    conn.onPermission = req => this.permission(req);
    conn.onForm = async req => {
      const turn = this.active;
      const current = () => this.conn === conn && turn?.prompting && this.active === turn && !turn.cancelled && !this.disposed && req.sessionId === this.sessionId;
      if (!current()) return { action: "cancel" };
      let card: { spec: Extract<InteractionSpec, { kind: "question" }>; outcome: InteractionOutcome } | undefined;
      const answer = await answerForm(req, async spec => {
        const outcome = await this.host(spec);
        if (spec.kind === "question") card = { spec, outcome };
        return outcome;
      });
      if (!current()) return { action: "cancel" };
      if (card && this.owner && req.sessionId && req.toolCallId) {
        try {
          saveAnswer(this.owner, req.sessionId, req.toolCallId, card.spec,
            answer.action === "accept" ? card.outcome : { settlement: "skipped", answers: {} });
        } catch {
          this.events.onStep("warning", "未能保存问答卡，刷新后可能无法查看本次选择。");
        }
      }
      return answer;
    };
    let earlyContext: { id: string; update: SessionUpdate } | undefined;
    conn.onUpdate = (id, update) => {
      if (this.disposed || this.conn !== conn) return;
      if (!this.sessionId && update.sessionUpdate === "usage_update") earlyContext = { id, update };
      if (id !== this.sessionId) return;
      if (update.sessionUpdate === "usage_update") {
        earlyContext = undefined;
        const context = contextOf(update);
        if (context) this.events.onContext?.(context);
        return;
      }
      if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) this.options = update.configOptions;
      if (!this.active?.prompting || this.active.cancelled) return;
      const text = chunkText(update);
      if (update.sessionUpdate === "agent_message_chunk" && text) {
        this.active.text += text;
        this.events.onTextDelta(text);
      } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        const step = this.active.tools.step(update, this.opts.plan ? this.sessionId : undefined);
        if (step) this.events.onStep("tool", step);
      } else if (update.sessionUpdate === "plan") {
        const todos = todosOf(update);
        if (todos) this.events.onTodos?.(todos);
      } else if (update.sessionUpdate === "agent_thought_chunk" && text.trim()) {
        this.events.onStep("thinking", text.trim());
      }
    };
    this.ready = this.open(conn).then(opened => {
      if (earlyContext) conn.onUpdate(earlyContext.id, earlyContext.update);
      return opened;
    }).catch(async err => {
      // initialize / new 失败不一定触发 onExit。旧进程退出也不能清掉重试的新连接。
      if (this.conn === conn) {
        this.conn = undefined;
        this.ready = undefined;
        this.grantSession = false;
      }
      await conn.shutdown(100);
      throw err;
    });
    return this.ready;
  }

  private async open(conn: AcpConnection) {
    const timer = setTimeout(() => void conn.shutdown(100), 45_000);
    try {
      const init = await initialize(conn);
      this.images = init.agentCapabilities?.promptCapabilities?.image === true;
      this.embedText = init.agentCapabilities?.promptCapabilities?.embeddedContext === true;
      const { servers, skipped } = mcpServersOf(this.opts, "agy");
      if (skipped.length) this.events.onStep("warning", "以下 MCP 需要调用前询问、使用 SSE 或命令不可用，已跳过：" + skipped.join("、"));
      const params = { cwd: this.opts.cwd, mcpServers: servers,
        ...(init.agentCapabilities?.sessionCapabilities?.additionalDirectories && this.opts.uploadsDir !== this.opts.cwd
          ? { additionalDirectories: [this.opts.uploadsDir] } : {}),
      };
      const resumed = !!this.sessionId;
      const reply = resumed
        ? await conn.request<SessionReply>("session/resume", { ...params, sessionId: this.sessionId })
        : await conn.request<SessionReply>("session/new", params);
      if (!this.sessionId) {
        if (!reply.sessionId) throw new Error("Antigravity 没有返回会话 ID");
        this.sessionId = reply.sessionId;
        this.events.onSessionId(this.sessionId);
      }
      this.options = reply.configOptions ?? [];
      if (!resumed) this.contextPending = true;
      return conn;
    } finally {
      clearTimeout(timer);
    }
  }

  private async permission(req: PermissionRequest): Promise<PermissionOutcome> {
    const active = this.active;
    const revision = this.permissionRevision;
    const conn = this.conn;
    if (!conn?.alive || !active?.prompting || active.cancelled || this.disposed || req.sessionId !== this.sessionId) return { outcome: "cancelled" };
    const allow = req.options.find(o => o.kind === "allow_once");
    const reject = req.options.find(o => o.kind === "reject_once");
    let approved = !!allow && !this.opts.plan && (this.grantSession || this.opts.permission === "full");
    if (!approved && allow) {
      const decision = await this.host({
        kind: "approval", title: req.toolCall.title || "Antigravity 请求授权",
        detail: JSON.stringify(req.toolCall.rawInput ?? req.toolCall, null, 2),
        scopedApproval: !this.opts.plan,
        allowSession: !this.opts.plan && !this.opts.noSessionGrant,
      });
      if (revision !== this.permissionRevision || conn !== this.conn || !conn.alive || active !== this.active || active.cancelled || this.disposed) return { outcome: "cancelled" };
      if (decision.settlement === "allow-session" && !this.opts.plan && !this.opts.noSessionGrant && !this.grantSession) {
        this.grantSession = true;
        this.events.onStep("note", "本会话后续工具授权已允许，切换会话或权限后恢复询问。");
      }
      approved = decision.settlement === "allow-once" || (decision.settlement === "allow-session" && this.grantSession);
    }
    const option = approved ? allow : reject;
    return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
  }

  private async setOption(conn: AcpConnection, id: string, value?: string) {
    if (!value || this.options.find(o => o.id === id)?.currentValue === value) return;
    if (!this.active?.prompting) this.events.onStatus?.("正在配置会话…");
    const reply = await conn.request<SessionReply>("session/set_config_option", { sessionId: this.sessionId, configId: id, value });
    if (reply.configOptions) this.options = reply.configOptions;
  }

  private async configure(conn: AcpConnection) {
    const mode = this.opts.plan ? "plan" : this.opts.permission === "edit" ? "accept-edits" : this.opts.permission === "auto" ? "auto" : "default";
    await this.setOption(conn, "mode", mode);
    // Changing the model may replace the effort options.
    await this.setOption(conn, "model", this.opts.model);
    if (this.opts.effort && !this.efforts().includes(this.opts.effort)) this.opts.effort = undefined;
    await this.setOption(conn, "thought_level", this.opts.effort);
  }

  send(input: UserInput) {
    if (this.disposed) return;
    this.planRevision++;
    this.queue.push(input);
    if (!this.active) void this.next();
  }

  private async next() {
    const input = this.queue.shift();
    if (!input || this.disposed) return;
    const turn: Turn = { cancelled: false, prompting: false, text: "", tools: new ToolProgress() };
    this.active = turn;
    const started = Date.now();
    try {
      if (this.warming) await this.warming;
      if (turn.cancelled || this.disposed) throw new Error("interrupted");
      const conn = await this.start();
      if (!turn.cancelled && !this.disposed) await this.configure(conn);
      const images = input.attachments.filter(a => this.images && a.kind === "image" && a.size <= 8 * 1024 * 1024 && /^image\/(png|jpeg|webp|gif)$/.test(a.mediaType ?? ""));
      const prompt: object[] = [];
      const resources = new Map<UserInput["attachments"][number], string>();
      if (this.embedText) {
        for (const file of input.attachments) {
          const body = readTextAttachment(file);
          if (body !== undefined) resources.set(file, body);
        }
      }
      const attachments = input.attachments.length ? describeAttachments(input.attachments, a => images.includes(a) || resources.has(a)) : "";
      const text = [input.text, attachments].filter(Boolean).join("\n\n");
      if (text) prompt.push({ type: "text", text });
      for (const a of images) prompt.push({ type: "image", data: (await readFile(a.path)).toString("base64"), mimeType: a.mediaType });
      for (const [file, body] of resources) prompt.push({ type: "resource", resource: {
        uri: pathToFileURL(file.path).href, mimeType: file.mediaType || "text/plain", text: body,
      } });
      // Loft context travels in a separate text block on the first turn after opening/resuming.
      if (this.contextPending) prompt.push({ type: "text", text: wrapContext([appendPrompt({ ...this.opts, plan: false }, "agy")]) });
      if (turn.cancelled || this.disposed) throw new Error("interrupted");
      this.events.onTurnStart?.();
      const planned = this.opts.plan;
      turn.prompting = true;
      turn.result = this.prompt(conn, turn, prompt);
      let res: PromptReply;
      // AGY resolves the old RPC early when steered. The newest RPC owns the remainder of the same turn.
      for (;;) {
        const pending: Promise<PromptReply> = turn.result;
        res = await pending;
        if (turn.result === pending) break;
      }
      if (turn.cancelled || res.stopReason === "cancelled") throw new Error("interrupted");
      if (this.disposed) return;
      this.contextPending = false;
      if (res.stopReason !== "end_turn") this.events.onStep("warning", "Antigravity 提前结束：" + res.stopReason);
      if (turn.text) this.events.onText(turn.text);
      this.events.onResult({ text: turn.text, durationMs: Date.now() - started, tokens: turn.tokens });
      if (planned && this.opts.plan && !this.queue.length && res.stopReason === "end_turn" && turn.tools.completedPlan) {
        void this.reviewPlan(turn.tools.completedPlan);
      }
    } catch (err) {
      await turn.stopping;
      if (!this.disposed) this.events.onError(turn.cancelled ? new Error("interrupted") : err);
    } finally {
      this.active = undefined;
      if (this.queue.length && !this.disposed) void this.next();
    }
  }

  private async prompt(conn: AcpConnection, turn: Turn, prompt: object[]) {
    const res = await conn.request<PromptReply>("session/prompt", { sessionId: this.sessionId, prompt });
    this.onTurnComplete?.();
    const usage = turnUsage(res.usage);
    if (usage && !this.disposed) {
      this.events.onUsage?.(usage);
      turn.tokens = (turn.tokens ?? 0) + usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    }
    return res;
  }

  steer(text: string) {
    const turn = this.active;
    const conn = this.conn;
    if (!conn?.alive || !turn?.prompting || !turn.result || turn.cancelled || this.disposed) {
      throw new Error("AGY 当前没有正在执行的轮次。");
    }
    const previous = turn.result;
    turn.result = this.prompt(conn, turn, [{ type: "text", text }]).catch(err => {
      if (!this.disposed && !turn.cancelled) this.events.onStep("warning", "AGY 未接受本轮补充：" + String(err));
      return previous;
    });
    // A disconnect can reject all outstanding requests before the turn loop reaches this one.
    void turn.result.catch(() => {});
  }

  private async reviewPlan(detail: string) {
    const revision = this.planRevision;
    try {
      const answer = await this.host({ kind: "approval", title: "按这个方案开始执行？", detail,
        allowLabel: "开始执行", denyLabel: "继续改方案", detached: true });
      if (answer.settlement !== "allow-once" || this.disposed || !this.opts.plan || revision !== this.planRevision) return;
      this.setPlan(false);
      this.events.onPlanMode?.(false);
      this.events.onFollowUp?.("按这个方案开始执行。", answer.followUpId);
    } catch {
      if (!this.disposed) this.events.onStep("warning", "计划确认卡未能打开，可以用 /planmode off 退出计划模式。");
    }
  }

  cancelQueued(input: UserInput) {
    const index = this.queue.indexOf(input);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    return true;
  }

  async interrupt(opts: InterruptOptions = {}) {
    this.planRevision++;
    if (!opts.keepQueue) {
      const count = this.queue.splice(0).length;
      if (count) this.events.onDropped?.(count);
    } else if (opts.first && this.cancelQueued(opts.first)) this.queue.unshift(opts.first);
    const turn = this.active;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    const conn = this.conn;
    if (!conn) return;
    turn.stopping = this.stopWorker(conn, turn.prompting);
  }

  private async stopWorker(conn: AcpConnection, prompting: boolean) {
    if (prompting) {
      // cancel ends the prompt RPC. Closing the session also retires its worker and background jobs.
      conn.notify("session/cancel", { sessionId: this.sessionId });
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          conn.request("session/close", { sessionId: this.sessionId }),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); }),
        ]);
      } catch {
        // An older or unresponsive worker is stopped by shutting down its ACP process.
      } finally {
        clearTimeout(timer);
      }
    }
    await conn.shutdown(1500);
  }

  private efforts() { return flatOptions(this.options.find(o => o.id === "thought_level")).map(o => o.value); }

  async listModels() {
    await this.start();
    const { models } = await readCatalog();
    const catalog = new Map(models.map(m => [m.id, m]));
    return modelsOf(this.options).map(m => ({ ...catalog.get(m.id), ...m,
      efforts: m.isDefault ? this.efforts() : catalog.get(m.id)?.efforts ?? [],
    }));
  }
  peekRuntime(): RuntimeInfo {
    return {
      model: this.opts.model ?? this.options.find(o => o.id === "model")?.currentValue,
      effort: this.opts.effort ?? this.options.find(o => o.id === "thought_level")?.currentValue,
    };
  }
  async describeRuntime() { return this.peekRuntime(); }
  async setModel(model?: string, effort?: string) {
    const conn = await this.start();
    if (model !== undefined) {
      await this.setOption(conn, "model", model);
      this.opts.model = model || undefined;
      if (this.opts.effort && !this.efforts().includes(this.opts.effort)) this.opts.effort = undefined;
    }
    if (effort !== undefined) {
      if (effort && !this.efforts().includes(effort)) throw new Error("当前 Antigravity 模型不支持这个思考档位");
      await this.setOption(conn, "thought_level", effort);
      this.opts.effort = effort || undefined;
    }
  }
  async setPermission(level?: PermissionLevel) { this.permissionRevision++; this.opts.permission = level; this.grantSession = false; }
  async setPlan(on: boolean) { this.permissionRevision++; this.planRevision++; this.opts.plan = on; this.grantSession = false; }
  async dispose() {
    this.disposed = true;
    await this.interrupt();
    await (this.active?.stopping ?? this.conn?.shutdown(500));
  }
}
