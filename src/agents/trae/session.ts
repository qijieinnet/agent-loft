import { readFile } from "node:fs/promises";
import { wrapContext } from "../../core/expert-prompt.js";
import type { PermissionLevel } from "../../core/permission.js";
import type { AgentEvents, AgentSession, InteractionHost, InterruptOptions, SessionOptions, UserInput } from "../../core/types.js";
import { describeAttachments } from "../../core/uploads.js";
import { initialize, flatOptions, type AcpConnection, type ConfigOption, type PermissionRequest, type PermissionOutcome } from "../acp/connection.js";
import { appendPrompt } from "../acp/context.js";
import { chunkText, type SessionReply } from "../acp/protocol.js";
import { contextOf, ToolProgress, todosOf, turnUsage } from "../acp/updates.js";
import { catalog, connect } from "./protocol.js";

type Turn = {
  conn: AcpConnection;
  full: boolean;
  planning: boolean;
  cancelled: boolean;
  prompting: boolean;
  denied: boolean;
  details: Map<string, string>;
};

// Reopen the ACP worker per turn. The sandbox is a process option, while the native
// session ID carries the conversation across restarts and permission changes.
export class TraeSession implements AgentSession {
  sessionId: string | undefined;
  private queue: UserInput[] = [];
  private active?: Turn;
  private prepared?: { conn: AcpConnection; init: ReturnType<typeof initialize>; timer: NodeJS.Timeout };
  private disposed = false;
  private grantSession = false;
  private policyRevision = 0;
  private options: ConfigOption[] = [];
  private selectedDefaultEffort?: string;
  private contextPlan?: boolean;

  constructor(private opts: SessionOptions, private events: AgentEvents, private host: InteractionHost) {
    if (opts.fork || opts.expert) throw new Error("TRAE 目前支持内置专家和原会话续聊");
    this.sessionId = opts.resumeId;
  }

  // 每轮一个进程。只提前握手，不创建轮次；权限或计划模式改变时必须重启沙箱。
  async warmup() {
    if (this.disposed || this.active || this.prepared) return;
    this.events.onStatus?.("正在启动 TRAE…");
    const conn = connect(this.opts.cwd, this.opts);
    const init = initialize(conn);
    const timer = setTimeout(() => void this.discardPrepared(), 45_000);
    this.prepared = { conn, init, timer };
    try {
      await init;
    } catch {
      if (this.prepared?.conn === conn) await this.discardPrepared();
    }
  }

  private async discardPrepared() {
    const prepared = this.prepared;
    if (!prepared) return;
    this.prepared = undefined;
    clearTimeout(prepared.timer);
    await prepared.conn.shutdown(500);
  }

  send(input: UserInput) {
    if (this.disposed) return;
    this.queue.push(input);
    if (!this.active) void this.next();
  }

  private async approve(turn: Turn, req: PermissionRequest): Promise<PermissionOutcome> {
    const revision = this.policyRevision;
    const valid = () => this.active === turn && turn.prompting && !turn.cancelled && !this.disposed
      && turn.conn.alive && req.sessionId === this.sessionId && !turn.planning && !this.opts.plan && revision === this.policyRevision;
    if (!valid()) return { outcome: "cancelled" };
    const allow = req.options.find(o => o.kind === "allow_once");
    const deny = req.options.find(o => o.kind === "reject_once");
    let approved = this.grantSession || (this.opts.permission === "full" && turn.full);
    if (allow && !approved) {
      const answer = await this.host({ kind: "approval", title: req.toolCall.title || "TRAE 请求授权",
        detail: turn.details.get(req.toolCall.toolCallId) ?? JSON.stringify(req.toolCall.rawInput ?? req.toolCall, null, 2),
        scopedApproval: true, allowSession: !this.opts.noSessionGrant });
      if (!valid()) return { outcome: "cancelled" };
      const grant = answer.settlement === "allow-session" && !this.opts.noSessionGrant;
      if (grant) this.grantSession = true;
      approved = grant || answer.settlement === "allow-once";
    }
    if (!approved) turn.denied = true;
    const option = approved ? allow : deny;
    return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
  }

  private async next() {
    const input = this.queue.shift();
    if (!input || this.disposed) return;
    const opts = { ...this.opts };
    const started = Date.now();
    const prepared = this.prepared;
    this.prepared = undefined;
    clearTimeout(prepared?.timer);
    let conn: AcpConnection;
    try {
      if (prepared?.conn.alive) conn = prepared.conn;
      else {
        this.events.onStatus?.("正在启动 TRAE…");
        conn = connect(opts.cwd, opts);
      }
    } catch (err) {
      this.events.onError(err);
      if (this.queue.length) queueMicrotask(() => { if (!this.active) void this.next(); });
      return;
    }
    const planning = opts.plan === true;
    const turn: Turn = { conn, full: opts.permission === "full", planning, cancelled: false, prompting: false, denied: false, details: new Map() };
    this.active = turn;
    const tools = new ToolProgress();
    let text = "";
    const timer = setTimeout(() => void conn.shutdown(100), 45_000);
    try {
      conn.onPermission = req => this.approve(turn, req);
      conn.onUpdate = (id, u) => {
        if (id !== this.sessionId || !turn.prompting || turn.cancelled || this.disposed) return;
        if (u.sessionUpdate === "agent_message_chunk") {
          const delta = chunkText(u);
          text += delta;
          if (delta) this.events.onTextDelta(delta);
        } else if (u.sessionUpdate === "agent_thought_chunk") {
          const thought = chunkText(u);
          if (thought) this.events.onStep("thinking", thought);
        } else {
          const step = tools.step(u);
          if (step) {
            if (typeof u.toolCallId === "string" && (u.content || u.rawInput || !turn.details.has(u.toolCallId))) {
              const args = u.rawInput ? JSON.stringify(u.rawInput, null, 2) : "";
              turn.details.set(u.toolCallId, [step, args].filter(Boolean).join("\n").slice(0, 8000));
            }
            this.events.onStep("tool", step);
          }
          const todos = todosOf(u);
          if (todos) this.events.onTodos?.(todos);
          if (u.sessionUpdate === "usage_update") {
            const context = contextOf(u);
            if (context) this.events.onContext?.(context);
          }
        }
      };
      const init = await (prepared?.conn === conn ? prepared.init : initialize(conn));
      const params = { cwd: opts.cwd, mcpServers: [] };
      const resuming = !!this.sessionId;
      const reply = this.sessionId
        ? await conn.request<SessionReply>("session/resume", { ...params, sessionId: this.sessionId })
        : await conn.request<SessionReply>("session/new", params);
      if (!this.sessionId) {
        if (!reply.sessionId) throw new Error("TRAE 未返回会话 ID");
        this.sessionId = reply.sessionId;
        this.events.onSessionId(reply.sessionId);
      }
      this.options = reply.configOptions ?? [];
      const set = async (configId: string, value?: string) => {
        if (!value || this.options.find(o => o.id === configId)?.currentValue === value) return;
        const result = await conn.request<SessionReply>("session/set_config_option", { sessionId: this.sessionId, configId, value });
        if (result.configOptions) this.options = result.configOptions;
      };
      // Native plan handoff can start implementation inside the same prompt. Loft owns that transition.
      await set("collaboration_mode", "default");
      await set("model", opts.model);
      const efforts = flatOptions(this.options.find(o => o.id === "reasoning_effort"));
      if (opts.effort && efforts.some(o => o.value === opts.effort)) await set("reasoning_effort", opts.effort);
      else if (opts.model === this.opts.model && opts.effort === this.opts.effort) this.opts.effort = undefined;
      const images = input.attachments.filter(a => init.agentCapabilities?.promptCapabilities?.image &&
        a.kind === "image" && a.size <= 8 * 1024 * 1024 && /^image\/(png|jpeg|gif|webp)$/.test(a.mediaType ?? ""));
      const note = input.attachments.length ? describeAttachments(input.attachments, a => images.includes(a)) : "";
      const prompt: object[] = [{ type: "text", text: [input.text, note].filter(Boolean).join("\n\n") }];
      for (const a of images) prompt.push({ type: "image", data: (await readFile(a.path)).toString("base64"), mimeType: a.mediaType });
      if (this.contextPlan !== planning) {
        const context = appendPrompt({ ...opts, memory: undefined, memoPrompt: undefined }, "trae");
        prompt.push({ type: "text", text: wrapContext([context, ...(!planning && resuming ? ["计划模式已关闭。"] : [])]) });
      }
      if (turn.cancelled || this.disposed) throw new Error("interrupted");
      clearTimeout(timer);
      turn.prompting = true;
      this.events.onTurnStart?.();
      const result = await conn.request<{ stopReason: string; usage?: Record<string, unknown> }>("session/prompt", { sessionId: this.sessionId, prompt });
      turn.prompting = false;
      const usage = turnUsage(result.usage);
      if (usage) {
        // TRAE includes cached input in inputTokens. Loft stores separate, additive buckets.
        usage.cacheRead = Math.min(usage.input, usage.cacheRead);
        usage.cacheWrite = Math.min(usage.input - usage.cacheRead, usage.cacheWrite);
        usage.input -= usage.cacheRead + usage.cacheWrite;
        this.events.onUsage?.(usage);
      }
      if (turn.cancelled) throw new Error("interrupted");
      if (result.stopReason === "cancelled") {
        throw new Error(turn.denied ? "操作未获授权，TRAE 已结束这一轮。" : "interrupted");
      }
      this.contextPlan = planning;
      if (result.stopReason !== "end_turn") this.events.onStep("warning", "TRAE 提前结束：" + result.stopReason);
      if (text) this.events.onText(text);
      this.events.onResult({ text, durationMs: Date.now() - started,
        tokens: usage ? usage.input + usage.output + usage.cacheRead + usage.cacheWrite : undefined });
    } catch (err) {
      this.contextPlan = undefined;
      if (!this.disposed) this.events.onError(turn.cancelled ? new Error("interrupted") : err);
    } finally {
      clearTimeout(timer);
      turn.prompting = false;
      await conn.shutdown(500);
      this.active = undefined;
      if (!this.disposed && this.queue.length) void this.next();
    }
  }

  cancelQueued(input: UserInput) {
    const i = this.queue.indexOf(input);
    if (i < 0) return false;
    this.queue.splice(i, 1);
    return true;
  }
  async interrupt(opts: InterruptOptions = {}) {
    if (this.prepared) await this.discardPrepared();
    if (!opts.keepQueue) {
      const count = this.queue.splice(0).length;
      if (count) this.events.onDropped?.(count);
    } else if (opts.first && this.cancelQueued(opts.first)) this.queue.unshift(opts.first);
    const turn = this.active;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    if (turn.prompting) turn.conn.notify("session/cancel", { sessionId: this.sessionId });
    await turn.conn.shutdown(500);
  }
  async setPermission(level?: PermissionLevel) {
    this.policyRevision++;
    this.grantSession = false;
    this.opts.permission = level;
    await this.discardPrepared();
  }
  async setPlan(on: boolean) {
    this.policyRevision++;
    this.grantSession = false;
    this.opts.plan = on;
    await this.discardPrepared();
  }
  async setModel(model?: string, effort?: string) {
    const models = await this.listModels();
    const selected = models.find(m => m.id === (model ?? this.peekRuntime().model)) ?? (!model ? models.find(m => m.isDefault) : undefined);
    if (model && !selected) throw new Error(`TRAE 没有提供模型「${model}」`);
    if (effort && !selected?.efforts?.includes(effort)) throw new Error(`TRAE 没有提供思考档位「${effort}」`);
    if (model !== undefined) {
      this.opts.model = model || undefined;
      this.selectedDefaultEffort = selected?.defaultEffort;
      if (this.opts.effort && !selected?.efforts?.includes(this.opts.effort)) this.opts.effort = undefined;
    }
    if (effort !== undefined) this.opts.effort = effort || undefined;
  }
  listModels() { return catalog(); }
  peekRuntime() {
    const nativeModel = this.options.find(o => o.id === "model")?.currentValue;
    return { model: this.opts.model ?? nativeModel, effort: this.opts.effort ?? (this.opts.model && this.opts.model !== nativeModel
      ? this.selectedDefaultEffort : this.options.find(o => o.id === "reasoning_effort")?.currentValue) };
  }
  async describeRuntime() { return this.peekRuntime(); }
  async dispose() { this.disposed = true; await this.interrupt(); }
}
