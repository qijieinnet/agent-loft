// Oh My Pi（omp）常驻 ACP 会话：一条会话对应一个 `omp --mode acp` 进程。
//
// 协议能力（实测 omp 19.6.1）：
//   - 流式正文（agent_message_chunk，带 messageId）、流式思考（agent_thought_chunk）
//   - 工具调用进度（tool_call / tool_call_update）、任务清单（plan）、上下文与费用（usage_update）
//   - 原生计划模式（configOption: mode = "plan" | "default"），开启时强校验生效
//   - 原生模型与思考档位热切换（configOption: model / thinking），模型不可用时明确报错
//   - 原生会话恢复与分叉（session/resume / session/fork）
//   - 图片附件（image）与文本资源嵌入（embeddedContext）、MCP 挂载（mcpServers）
//   - 权限策略：full 模式传 --auto-approve 自动放行；其余模式通过 session/request_permission 弹 Loft 授权卡
//     从 full 收紧权限或开启计划模式时立刻回收旧的 --auto-approve 进程，杜绝权限窗口
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { PermissionLevel } from "../../core/permission.js";
import type {
  AgentEvents,
  AgentSession,
  InteractionHost,
  InterruptOptions,
  ModelInfo,
  RuntimeInfo,
  SessionOptions,
  UserInput,
} from "../../core/types.js";
import { describeAttachments, readTextAttachment } from "../../core/uploads.js";
import {
  AcpConnection,
  flatOptions,
  initialize,
  type ConfigOption,
  type PermissionOutcome,
  type PermissionRequest,
  type SessionUpdate,
} from "../acp/connection.js";
import { appendPrompt, mcpServersOf } from "../acp/context.js";
import { chunkText, type SessionReply } from "../acp/protocol.js";
import { contextOf, ToolProgress, todosOf, turnUsage } from "../acp/updates.js";
import { catalog, launchSpec, modelsOf, runtimeOf, withShortTimeout } from "./sdk.js";

type PromptReply = { stopReason: string; usage?: Record<string, unknown> };

type Turn = {
  conn?: AcpConnection;
  result?: Promise<PromptReply>;
  stopping?: Promise<void>;
  cancelled: boolean;
  prompting: boolean;
  text: string;
  lastMessageId?: unknown;
  thoughtBuf: string;
  tools: ToolProgress;
  tokens?: number;
  startCostUsd: number;
  latestCostUsd?: number;
  details: Map<string, string>;
};

function summarizeThought(text: string, max = 300): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export class OmpSession implements AgentSession {
  sessionId: string | undefined;
  private conn?: AcpConnection;
  private cleanup?: () => void;
  private ready?: Promise<AcpConnection>;
  private warming?: Promise<void>;
  private launchedKey = "";
  private options: ConfigOption[] = [];
  private images = false;
  private embedText = false;
  private steeringSupported = false;
  private disposed = false;
  private queue: UserInput[] = [];
  private active?: Turn;
  private grantSession = false;
  private permissionRevision = 0;
  private warnedSkipped = false;
  private forked = false;
  private sessionCostUsd = 0;
  private selectedDefaultEffort?: string;

  constructor(
    private opts: SessionOptions,
    private events: AgentEvents,
    private host: InteractionHost,
  ) {
    if (opts.expert) throw new Error("OMP 暂不支持自定义专家，请使用内置的 OMP");
    this.sessionId = opts.resumeId;
  }

  private wantAutoApprove(): boolean {
    return this.opts.permission === "full" && !this.opts.plan;
  }

  private wantedKey(): string {
    const skills = this.opts.skills;
    const noMachineSkills = !!skills && !(skills.admin && skills.machineSkills !== false);
    const disableProjectMcp = !!this.opts.builtinMcp && !this.opts.builtinMcp.inheritMachine;
    return JSON.stringify([
      this.wantAutoApprove(),
      noMachineSkills,
      disableProjectMcp,
      appendPrompt({ ...this.opts, plan: false }, "omp"),
    ]);
  }

  async warmup(): Promise<void> {
    if (this.disposed || this.active) return;
    this.warming ??= this.start()
      .then(async (conn) => {
        if (!this.disposed && this.conn === conn) await this.configure(conn);
      })
      .catch(() => {})
      .finally(() => {
        this.warming = undefined;
      });
    await this.warming;
  }

  /**
   * 回收指定 ACP 进程；若传入 expectedConn 且当前已换成新连接，仅关闭 expectedConn 而不触碰新连接。
   */
  private async stopProcess(expectedConn?: AcpConnection): Promise<void> {
    if (expectedConn && this.conn !== expectedConn) {
      if (expectedConn.alive) await expectedConn.shutdown(300).catch(() => {});
      return;
    }
    const conn = this.conn;
    const cleanup = this.cleanup;
    const sid = this.sessionId;
    this.conn = undefined;
    this.cleanup = undefined;
    this.ready = undefined;
    this.options = [];
    this.grantSession = false;
    if (!conn) {
      cleanup?.();
      return;
    }
    if (sid && conn.alive) {
      await withShortTimeout(conn.request("session/close", { sessionId: sid }), 1500);
    }
    await conn.shutdown(500).catch(() => {});
    cleanup?.();
  }

  private async start(): Promise<AcpConnection> {
    if (this.disposed) throw new Error("会话已关闭");
    if (this.ready) {
      if (this.conn?.alive && this.launchedKey === this.wantedKey()) return this.ready;
      await this.ready.catch(() => {});
    }
    if (this.conn?.alive && this.launchedKey === this.wantedKey()) return this.conn;
    if (this.conn) await this.stopProcess(this.conn);
    if (this.disposed) throw new Error("会话已关闭");

    this.events.onStatus?.("正在启动 OMP…");
    const key = this.wantedKey();
    const skills = this.opts.skills;
    const noMachineSkills = !!skills && !(skills.admin && skills.machineSkills !== false);
    const disableProjectMcp = !!this.opts.builtinMcp && !this.opts.builtinMcp.inheritMachine;
    const addDirs = this.opts.uploadsDir && this.opts.uploadsDir !== this.opts.cwd ? [this.opts.uploadsDir] : [];
    const { spawn, cleanup } = launchSpec({
      cwd: this.opts.cwd,
      autoApprove: this.wantAutoApprove(),
      noMachineSkills,
      disableProjectMcp,
      append: appendPrompt({ ...this.opts, plan: false }, "omp"),
      addDirs,
      env: skills?.env,
    });

    const conn = new AcpConnection(spawn);
    this.conn = conn;
    this.cleanup = cleanup;
    conn.onExit = () => {
      cleanup();
      if (this.conn === conn) {
        this.grantSession = false;
        this.conn = undefined;
        this.cleanup = undefined;
        this.ready = undefined;
        this.options = [];
      }
    };
    conn.onPermission = (req) => this.permission(conn, req);
    conn.onUpdate = (id, update) => this.handleUpdate(conn, id, update);

    this.ready = this.open(conn, key).catch(async (err) => {
      if (this.conn === conn) {
        this.conn = undefined;
        this.cleanup = undefined;
        this.ready = undefined;
        this.options = [];
        this.grantSession = false;
      }
      await conn.shutdown(200).catch(() => {});
      cleanup();
      throw err;
    });
    return this.ready;
  }

  private async open(conn: AcpConnection, key: string): Promise<AcpConnection> {
    const timer = setTimeout(() => void conn.shutdown(100), 45_000);
    timer.unref?.();
    try {
      const init = (await initialize(conn)) as {
        agentCapabilities?: { promptCapabilities?: { image?: boolean; embeddedContext?: boolean } };
        _meta?: { steering?: { supported?: boolean } };
      };
      this.images = init.agentCapabilities?.promptCapabilities?.image === true;
      this.embedText = init.agentCapabilities?.promptCapabilities?.embeddedContext === true;
      this.steeringSupported = init._meta?.steering?.supported === true;

      const { servers, skipped } = mcpServersOf(this.opts, "omp");
      if (skipped.length && !this.warnedSkipped) {
        this.warnedSkipped = true;
        this.events.onStep("warning", `以下 MCP 需要调用前询问、使用 SSE 或命令不可用，已跳过：${skipped.join("、")}`);
      }

      const params = { cwd: this.opts.cwd, mcpServers: servers };
      let reply: SessionReply;
      if (this.opts.fork && !this.forked && this.sessionId) {
        reply = await conn.request<SessionReply>("session/fork", { ...params, sessionId: this.sessionId });
        if (!reply.sessionId) throw new Error("OMP 分叉会话未返回新的会话 ID");
        this.forked = true;
        this.sessionId = reply.sessionId;
        this.sessionCostUsd = 0;
        this.events.onSessionId(this.sessionId);
      } else if (this.sessionId) {
        reply = await conn.request<SessionReply>("session/resume", { ...params, sessionId: this.sessionId });
      } else {
        reply = await conn.request<SessionReply>("session/new", params);
        if (!reply.sessionId) throw new Error("OMP 没有返回会话 ID");
        this.sessionId = reply.sessionId;
        this.sessionCostUsd = 0;
        this.events.onSessionId(this.sessionId);
      }

      if (this.disposed) throw new Error("会话已关闭");
      this.options = reply.configOptions ?? [];
      this.launchedKey = key;
      return conn;
    } finally {
      clearTimeout(timer);
    }
  }

  private flushThought(turn: Turn): void {
    const summary = summarizeThought(turn.thoughtBuf);
    turn.thoughtBuf = "";
    if (summary) this.events.onStep("thinking", summary);
  }

  private handleUpdate(conn: AcpConnection, id: string, update: SessionUpdate): void {
    if (this.disposed || this.conn !== conn || id !== this.sessionId) return;
    if (update.sessionUpdate === "usage_update") {
      const context = contextOf(update);
      if (context) this.events.onContext?.(context);
      const cost = update.cost as { amount?: unknown; currency?: unknown } | undefined;
      if (cost && typeof cost.amount === "number" && Number.isFinite(cost.amount) && cost.amount >= 0) {
        if (this.active && this.active.conn === conn) {
          this.active.latestCostUsd = cost.amount;
        } else {
          this.sessionCostUsd = cost.amount;
        }
      }
      return;
    }
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.options = update.configOptions as ConfigOption[];
      return;
    }
    const turn = this.active;
    if (!turn?.prompting || turn.cancelled || turn.conn !== conn) return;

    if (update.sessionUpdate === "agent_thought_chunk") {
      const chunk = chunkText(update);
      if (chunk) turn.thoughtBuf += chunk;
      return;
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      const delta = chunkText(update);
      if (!delta) return;
      this.flushThought(turn);
      // 同一轮经过工具调用后的新助手消息段补空行，避免两段正文粘连
      const msgId = update.messageId;
      if (turn.text && msgId !== undefined && turn.lastMessageId !== undefined && msgId !== turn.lastMessageId) {
        if (!turn.text.endsWith("\n")) {
          turn.text += "\n\n";
          this.events.onTextDelta("\n\n");
        }
      }
      if (msgId !== undefined) turn.lastMessageId = msgId;
      turn.text += delta;
      this.events.onTextDelta(delta);
      return;
    }

    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      this.flushThought(turn);
      const step = turn.tools.step(update);
      if (step) {
        if (typeof update.toolCallId === "string" && (update.content || update.rawInput || !turn.details.has(update.toolCallId))) {
          const args = update.rawInput ? JSON.stringify(update.rawInput, null, 2) : "";
          turn.details.set(update.toolCallId, [step, args].filter(Boolean).join("\n").slice(0, 8000));
        }
        this.events.onStep("tool", step);
      }
      return;
    }

    if (update.sessionUpdate === "plan") {
      const todos = todosOf(update);
      if (todos) this.events.onTodos?.(todos);
    }
  }

  private async permission(conn: AcpConnection, req: PermissionRequest): Promise<PermissionOutcome> {
    const active = this.active;
    const revision = this.permissionRevision;
    if (
      this.conn !== conn ||
      !conn.alive ||
      !active?.prompting ||
      active.conn !== conn ||
      active.cancelled ||
      this.disposed ||
      req.sessionId !== this.sessionId
    ) {
      return { outcome: "cancelled" };
    }
    // 严格匹配一次性审批选项：绝不把“允许一次/拒绝一次”静默升级为“总是允许/总是拒绝”
    const allow = req.options.find((o) => o.kind === "allow_once");
    const reject = req.options.find((o) => o.kind === "reject_once");
    if (this.opts.plan) {
      return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
    }
    if (!allow) {
      this.events.onStep("warning", `OMP 未提供单次授权选项，已取消操作：${req.toolCall.title || "工具调用"}`);
      return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
    }
    let approved = this.grantSession || this.opts.permission === "full";
    if (!approved) {
      const detail = active.details.get(req.toolCall.toolCallId) ?? JSON.stringify(req.toolCall.rawInput ?? req.toolCall, null, 2);
      const decision = await this.host({
        kind: "approval",
        title: req.toolCall.title || "OMP 请求授权",
        detail,
        scopedApproval: true,
        allowSession: !this.opts.noSessionGrant,
      });
      if (
        revision !== this.permissionRevision ||
        conn !== this.conn ||
        !conn.alive ||
        active !== this.active ||
        active.cancelled ||
        this.disposed
      ) {
        return { outcome: "cancelled" };
      }
      if (decision.settlement === "allow-session" && !this.opts.noSessionGrant && !this.grantSession) {
        this.grantSession = true;
        this.events.onStep("note", "本会话后续工具授权已允许，切换会话或权限后恢复询问。");
      }
      approved = decision.settlement === "allow-once" || (decision.settlement === "allow-session" && this.grantSession);
    }
    const option = approved ? allow : reject;
    return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
  }

  private async setOption(conn: AcpConnection, id: string, value: string, required = false): Promise<void> {
    if (!this.sessionId) {
      if (required) throw new Error(`OMP 会话未就绪，无法设置 ${id}`);
      return;
    }
    const opt = this.options.find((o) => o.id === id);
    if (!opt) {
      if (required) throw new Error(`OMP 未提供配置项「${id}」，无法设置为「${value}」`);
      return;
    }
    const valid = flatOptions(opt);
    if (valid.length && !valid.some((o) => o.value === value)) {
      if (required) throw new Error(`OMP 不支持 ${id}=「${value}」`);
      return;
    }
    if (opt.currentValue === value) return;
    const reply = await conn.request<SessionReply>("session/set_config_option", {
      sessionId: this.sessionId,
      configId: id,
      value,
    });
    if (reply.configOptions) this.options = reply.configOptions;
    if (required && this.options.find((o) => o.id === id)?.currentValue !== value) {
      throw new Error(`OMP 未能切换到 ${id}=「${value}」`);
    }
  }

  private availableEfforts(): string[] {
    return flatOptions(this.options.find((o) => o.id === "thinking")).map((o) => o.value);
  }

  private async configure(conn: AcpConnection): Promise<void> {
    // 开启计划模式必须确认 ACP 实际进入 plan 模式；失败时阻断发送，防止越权执行
    const targetMode = this.opts.plan ? "plan" : "default";
    await this.setOption(conn, "mode", targetMode, this.opts.plan === true);

    if (this.opts.model) {
      const models = flatOptions(this.options.find((o) => o.id === "model"));
      if (!models.some((m) => m.value === this.opts.model)) {
        throw new Error(`OMP 当前未提供模型「${this.opts.model}」`);
      }
      await this.setOption(conn, "model", this.opts.model, true);
    }

    const efforts = this.availableEfforts();
    if (this.opts.effort) {
      if (efforts.includes(this.opts.effort)) {
        await this.setOption(conn, "thinking", this.opts.effort);
      } else {
        this.opts.effort = undefined;
      }
    }
  }

  send(input: UserInput): void {
    if (this.disposed) return;
    this.queue.push(input);
    if (!this.active) void this.next();
  }

  private async next(): Promise<void> {
    const input = this.queue.shift();
    if (!input || this.disposed) return;
    const turn: Turn = {
      cancelled: false,
      prompting: false,
      text: "",
      thoughtBuf: "",
      tools: new ToolProgress(),
      startCostUsd: this.sessionCostUsd,
      details: new Map(),
    };
    this.active = turn;
    const started = Date.now();
    try {
      if (this.warming) await this.warming;
      if (turn.cancelled || this.disposed) throw new Error("interrupted");
      const conn = await this.start();
      turn.conn = conn;
      if (turn.cancelled || this.disposed) throw new Error("interrupted");
      await this.configure(conn);
      if (turn.cancelled || this.disposed) throw new Error("interrupted");

      const images = input.attachments.filter(
        (a) =>
          this.images &&
          a.kind === "image" &&
          a.size <= 8 * 1024 * 1024 &&
          /^image\/(png|jpeg|webp|gif)$/.test(a.mediaType ?? ""),
      );
      const resources = new Map<UserInput["attachments"][number], string>();
      if (this.embedText) {
        for (const file of input.attachments) {
          if (images.includes(file)) continue;
          const body = readTextAttachment(file);
          if (body !== undefined) resources.set(file, body);
        }
      }
      const attachments = input.attachments.length
        ? describeAttachments(input.attachments, (a) => images.includes(a) || resources.has(a))
        : "";
      const text = [input.text, attachments].filter(Boolean).join("\n\n");
      const prompt: object[] = [];
      if (text) prompt.push({ type: "text", text });
      for (const a of images) {
        prompt.push({ type: "image", data: (await readFile(a.path)).toString("base64"), mimeType: a.mediaType });
      }
      for (const [file, body] of resources) {
        prompt.push({
          type: "resource",
          resource: { uri: pathToFileURL(file.path).href, mimeType: file.mediaType || "text/plain", text: body },
        });
      }
      if (!prompt.length) prompt.push({ type: "text", text: "" });
      if (turn.cancelled || this.disposed) throw new Error("interrupted");

      this.events.onTurnStart?.();
      turn.prompting = true;
      turn.result = this.prompt(conn, turn, prompt);
      let res: PromptReply;
      for (;;) {
        const pending: Promise<PromptReply> = turn.result;
        res = await pending;
        if (turn.result === pending) break;
      }
      this.flushThought(turn);
      if (turn.cancelled || res.stopReason === "cancelled") throw new Error("interrupted");
      if (this.disposed) return;
      if (res.stopReason !== "end_turn") this.events.onStep("warning", `OMP 提前结束：${res.stopReason}`);
      if (turn.text) this.events.onText(turn.text);
      let costUsd: number | undefined;
      if (turn.latestCostUsd !== undefined) {
        // 同一持久化会话跨重启续聊时，OMP 费用继续累加；若进程重置归零，则直接按本轮最新值计费
        const delta = turn.latestCostUsd >= turn.startCostUsd ? turn.latestCostUsd - turn.startCostUsd : turn.latestCostUsd;
        this.sessionCostUsd = turn.latestCostUsd;
        if (delta > 0) costUsd = Number(delta.toFixed(6));
      }
      this.events.onResult({
        text: turn.text,
        durationMs: Date.now() - started,
        ...(turn.tokens !== undefined ? { tokens: turn.tokens } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      });
    } catch (err) {
      await turn.stopping;
      if (!this.disposed) this.events.onError(turn.cancelled ? new Error("interrupted") : err);
    } finally {
      turn.prompting = false;
      this.active = undefined;
      if (!this.disposed && this.queue.length) void this.next();
    }
  }

  private async prompt(conn: AcpConnection, turn: Turn, prompt: object[]): Promise<PromptReply> {
    const res = await conn.request<PromptReply>("session/prompt", { sessionId: this.sessionId, prompt });
    const usage = turnUsage(res.usage);
    if (usage && !this.disposed) {
      // OMP 的 inputTokens / cachedReadTokens / cachedWriteTokens 已经是分开计数的桶
      this.events.onUsage?.(usage);
      turn.tokens = (turn.tokens ?? 0) + usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    }
    return res;
  }

  get supportsSteering() { return this.steeringSupported; }

  steer(text: string): void {
    const turn = this.active;
    const conn = this.conn;
    if (
      !this.steeringSupported ||
      !conn?.alive ||
      !turn?.prompting ||
      turn.conn !== conn ||
      !turn.result ||
      turn.cancelled ||
      this.disposed
    ) {
      throw new Error("OMP 当前没有可补充指令的进行中轮次。");
    }
    const previous = turn.result;
    turn.result = this.prompt(conn, turn, [{ type: "text", text }]).catch((err) => {
      if (!this.disposed && !turn.cancelled) this.events.onStep("warning", `OMP 未接受本轮补充：${String(err)}`);
      return previous;
    });
    void turn.result.catch(() => {});
  }

  cancelQueued(input: UserInput): boolean {
    const idx = this.queue.indexOf(input);
    if (idx < 0) return false;
    this.queue.splice(idx, 1);
    return true;
  }

  async interrupt(opts: InterruptOptions = {}): Promise<void> {
    if (!opts.keepQueue) {
      const dropped = this.queue.splice(0).length;
      if (dropped) this.events.onDropped?.(dropped);
    } else if (opts.first && this.cancelQueued(opts.first)) {
      this.queue.unshift(opts.first);
    }
    const turn = this.active;
    if (!turn) {
      // 预热或启动期间也可回收未就绪进程
      if (this.ready && this.conn) await this.stopProcess(this.conn);
      return;
    }
    if (turn.cancelled) {
      await turn.stopping;
      return;
    }
    turn.cancelled = true;
    const targetConn = turn.conn ?? this.conn;
    if (targetConn?.alive && turn.prompting && this.sessionId) {
      targetConn.notify("session/cancel", { sessionId: this.sessionId });
    }
    if (targetConn) {
      // 取消成功后立即清除超时定时器，且超时回调严格绑定 targetConn，绝不误杀下一轮新进程
      let timer: NodeJS.Timeout | undefined;
      const done = turn.result ? turn.result.then(() => true, () => true) : Promise.resolve(false);
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 1500);
        timer.unref?.();
      });
      turn.stopping = Promise.race([done, timeout])
        .then(async (settledCleanly) => {
          clearTimeout(timer);
          if (!settledCleanly) await this.stopProcess(targetConn);
        })
        .finally(() => clearTimeout(timer));
      await turn.stopping;
    }
  }

  async setPermission(level?: PermissionLevel): Promise<void> {
    this.permissionRevision++;
    this.grantSession = false;
    const prevAuto = this.wantAutoApprove();
    this.opts.permission = level;
    const nextAuto = this.wantAutoApprove();
    if (prevAuto && !nextAuto) {
      // 从完全允许（--auto-approve）收紧权限：必须立刻中止并回收旧进程，防止当前轮继续自动放行
      const oldConn = this.conn;
      if (this.active) await this.interrupt({ keepQueue: true });
      if (oldConn) await this.stopProcess(oldConn);
      return;
    }
    if (prevAuto !== nextAuto && !this.active && this.conn) {
      await this.stopProcess(this.conn);
    }
  }

  async setPlan(on: boolean): Promise<void> {
    this.permissionRevision++;
    this.grantSession = false;
    const prevAuto = this.wantAutoApprove();
    this.opts.plan = on;
    const nextAuto = this.wantAutoApprove();
    if (prevAuto && !nextAuto) {
      // 原来以 --auto-approve 运行，开启计划模式必须立刻回收旧进程，防止当前轮继续写文件或跑命令
      const oldConn = this.conn;
      if (this.active) await this.interrupt({ keepQueue: true });
      if (oldConn) await this.stopProcess(oldConn);
      return;
    }
    if (prevAuto !== nextAuto && !this.active && this.conn) {
      await this.stopProcess(this.conn);
      return;
    }
    if (this.conn?.alive && this.sessionId && !this.active) {
      await this.setOption(this.conn, "mode", on ? "plan" : "default", on);
    }
  }

  async setModel(model?: string, effort?: string): Promise<void> {
    const models = await this.listModels();
    const targetModelId = model ?? this.peekRuntime().model;
    const selected = models.find((m) => m.id === targetModelId) ?? (!model ? models.find((m) => m.isDefault) : undefined);
    if (model && !selected) throw new Error(`OMP 没有提供模型「${model}」`);
    if (effort && selected?.efforts?.length && !selected.efforts.includes(effort)) {
      throw new Error(`模型「${selected.id}」不支持思考程度「${effort}」（可选：${selected.efforts.join(" / ")}）`);
    }
    const prevModel = this.opts.model;
    const prevEffort = this.opts.effort;
    const prevDefaultEffort = this.selectedDefaultEffort;
    if (model !== undefined) {
      this.opts.model = model || undefined;
      this.selectedDefaultEffort = selected?.defaultEffort;
      if (this.opts.effort && selected?.efforts && !selected.efforts.includes(this.opts.effort)) {
        this.opts.effort = undefined;
      }
    }
    if (effort !== undefined) this.opts.effort = effort || undefined;
    if (this.conn?.alive && this.sessionId && !this.active) {
      try {
        await this.configure(this.conn);
      } catch (err) {
        this.opts.model = prevModel;
        this.opts.effort = prevEffort;
        this.selectedDefaultEffort = prevDefaultEffort;
        throw err;
      }
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    const listed = await catalog().catch(() => [] as ModelInfo[]);
    if (listed.length) return listed;
    return modelsOf(this.options);
  }

  peekRuntime(): RuntimeInfo {
    const live = runtimeOf(this.options);
    // 已连接并拿到 ACP configOptions 时，以 ACP 实际状态为准（未连接前显示待生效配置）
    const model = live.model ?? this.opts.model;
    const effort =
      live.model !== undefined
        ? this.opts.effort && this.availableEfforts().includes(this.opts.effort)
          ? this.opts.effort
          : live.effort
        : this.opts.effort ?? this.selectedDefaultEffort;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }

  async describeRuntime(): Promise<RuntimeInfo> {
    return this.peekRuntime();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.interrupt();
    await this.stopProcess(this.conn);
  }
}
