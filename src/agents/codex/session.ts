import { CODEX_TOOL_CONFIG } from "./tool-config.js";
// 一条会话 ↔ 一条 Codex thread。
//
// 所有会话共用同一个 app-server 进程，靠 threadId 区分。所以本模块除了 CodexSession
// 之外还负责一件全局的事：把 app-server 收到的通知和反向请求按 threadId 分发到会话上。
import { appServer } from "./app-server.js";
import { refusalFor, UnsupportedRequest } from "./refusals.js";
import { config } from "../../core/config.js";
import { contextBlock, stripContext, VOICE_MARK } from "../../core/expert-prompt.js";
import { ACCESS_LEVELS, type ExpertAccess, type ExpertRuntime } from "../../core/experts.js";
import { MEMORY_MCP_NAME, memoryMcpSpawn } from "../../core/memory-mcp.js";
import { directMcpOf, MCP_HUB_NAME, mcpHubPrompt, mcpHubSpawn, shouldUseMcpHub, MEMOS_MCP_NAME, memosMcpSpawn, SKILLS_MCP_NAME, skillsMcpSpawn, TASK_TOOL_TIMEOUT_SEC, TASKS_MCP_NAME, tasksMcpSpawn } from "../../core/tasks-mcp.js";
import type { PermissionLevel } from "../../core/permission.js";
import { codexSkillLines } from "../../core/skill-runtime.js";
import { describeAttachments, inlineTextBlocks, readTextAttachments } from "../../core/uploads.js";
import type {
  AgentEvents,
  AgentSession,
  InteractionHost,
  InteractionOutcome,
  InteractionSpec,
  InterruptOptions,
  QuestionSpec,
  RealtimeOptions,
  RuntimeInfo,
  SavedAttachment,
  SessionOptions,
  Settlement,
  UserInput,
} from "../../core/types.js";
import type {
  AgentMessageDeltaNotification,
  CommandExecutionApprovalParams,
  FileChangeApprovalParams,
  ItemNotification,
  PermissionsApprovalParams,
  Thread,
  ThreadItem,
  ThreadResponse,
  ToolRequestUserInputParams,
  TurnCompletedNotification,
} from "./protocol.js";

// ---------- 全局分发 ----------

const byThread = new Map<string, CodexSession>();

function threadIdOf(params: unknown): string | undefined {
  const id = (params as { threadId?: unknown } | null)?.threadId;
  return typeof id === "string" ? id : undefined;
}

appServer.onNotification((method, params) => {
  const threadId = threadIdOf(params);
  if (threadId) byThread.get(threadId)?.handleNotification(method, params);
});

appServer.setServerRequestHandler(async (method, params) => {
  const threadId = threadIdOf(params);
  const session = threadId ? byThread.get(threadId) : undefined;
  if (!session) {
    console.warn(`[codex] 收到 ${method}，但没有对应的会话（thread=${threadId}），自动拒绝`);
    const refusal = refusalFor(method);
    if (refusal === null) throw new UnsupportedRequest(method);
    return refusal;
  }
  return session.handleServerRequest(method, params);
});

// app-server 退出：进程里的 thread 都没了，但盘上还在。在途的轮次立刻收尾，
// 之后说话时先 resume 回来，上下文不丢。
appServer.onExit((reason) => {
  for (const session of new Set([...byThread.values(), ...opening])) session.onServerExit(reason);
});

/** 还在 thread/start 途中、尚未登记到 byThread 的会话 */
const opening = new Set<CodexSession>();

/** 配置里的沙箱模式 → turn/start 的 sandboxPolicy */
function sandboxPolicyFor(mode: string, cwd: string): unknown {
  if (mode === "danger-full-access") return { type: "dangerFullAccess" };
  if (mode === "read-only") return { type: "readOnly", networkAccess: false };
  return {
    type: "workspaceWrite",
    writableRoots: [cwd],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

// ---------- 自定义专家 ----------

/**
 * 只能联网的专家要关掉的东西（thread/start / resume 的 config 覆盖），也是别的权限的底子（expertConfig 再按权限打开）。
 * 实测一句话的输入从约 2 万 token 降到约 1.1 万，大头是技能清单（约 2.5 万字符）和权限说明（约 1.1 万字符）。
 * 剩下的是 Codex 自己的基础指令（改不得，见 modeParams）和关不掉的工具定义。
 * 不认识的 feature 名 Codex 会忽略；配置被拒绝时直接报错，不能丢掉专家限制后重试。
 */
export const CHAT_CONFIG: Record<string, unknown> = {
  web_search: "live",
  "skills.include_instructions": false,
  include_permissions_instructions: false,
  include_collaboration_mode_instructions: false,
  include_apps_instructions: false,
  include_apply_patch_tool: false,
  ...Object.fromEntries(
    [
      "shell_tool",
      "unified_exec",
      "plugins",
      "apps",
      "browser_use",
      "computer_use",
      "multi_agent",
      "image_generation",
      "view_image",
      "skill_search",
      "tool_suggest",
      "sleep_tool",
      "hooks",
      "goals",
      "code_mode_host",
      "worktrees",
      "workspace_dependencies",
      "in_app_browser",
      "in_app_local_automation",
    ].map((f) => [`features.${f}`, false]),
  ),
};

/** Tool-free configuration for background summarization. */
export async function isolatedCompletionConfig(cwd: string) {
  const { config } = await appServer.call<{ config: { mcp_servers?: Record<string, unknown> } }>("config/read", { cwd });
  const disabledServers = Object.fromEntries(Object.keys(config.mcp_servers ?? {}).map(name => [`mcp_servers.${name}.enabled`, false]));
  return { ...CHAT_CONFIG, ...disabledServers, web_search: "disabled", project_doc_max_bytes: 0,
    "features.multi_agent_v2": false, "agents.max_depth": 0 };
}

/**
 * 按权限在 CHAT_CONFIG 上打开的东西。能读文件就要 shell（Codex 读文件也是跑命令，沙箱只读管着它改不了）；
 * 能改文件再给 apply_patch。
 */
export function expertConfig(e: ExpertRuntime): Record<string, unknown> {
  const rank = ACCESS_LEVELS.indexOf(e.access);
  return {
    ...CHAT_CONFIG,
    web_search: e.webSearch ? "live" : "disabled",
    ...(rank >= 1
      ? { include_permissions_instructions: true, "features.shell_tool": true, "features.unified_exec": true, "features.view_image": true }
      : {}),
    ...(rank >= 2 ? { include_apply_patch_tool: true } : {}),
    ...Object.assign({}, ...(e.codexTools ?? []).map((t) => CODEX_TOOL_CONFIG[t] ?? {})),
  };
}

/** 专家选的 MCP 写成 Codex 的 mcp_servers 配置 */
export function codexMcp(mcp: ExpertRuntime["mcp"], ask: readonly string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(mcp)) {
    const policy = { enabled: true, default_tools_approval_mode: ask.includes(name) ? "prompt" : "approve" };
    if (spec.type === "stdio") out[`mcp_servers.${name}`] = { command: spec.command, args: spec.args, env: spec.env, ...policy };
    else if (spec.type === "http") out[`mcp_servers.${name}`] = { url: spec.url, ...(Object.keys(spec.headers).length ? { http_headers: spec.headers } : {}), ...policy };
  }
  return out;
}

const SANDBOX_RANK = ["read-only", "workspace-write", "danger-full-access"];
// Codex 没有自动判断，按自动改文件算（hub 交过来之前已经降过级，这里兜底）
const PERMISSION_SANDBOX: Record<PermissionLevel, string> = { ask: "read-only", edit: "workspace-write", auto: "workspace-write", full: "danger-full-access" };

/** 用户自己配的 MCP 服务（config.toml 里的 mcp_servers）。名字因人而异，只能读出来再逐个关 */
let userMcpCache: { names: string[]; at: number } | null = null;

export async function userMcpServers(): Promise<string[]> {
  if (userMcpCache && Date.now() - userMcpCache.at < 60_000) return userMcpCache.names;
  try {
    const res = await appServer.call<{ config?: { mcp_servers?: Record<string, unknown> | null } }>("config/read", {});
    const names = Object.keys(res.config?.mcp_servers ?? {}).filter((n) => n !== MEMORY_MCP_NAME && n !== TASKS_MCP_NAME && n !== SKILLS_MCP_NAME && n !== MEMOS_MCP_NAME && n !== MCP_HUB_NAME);
    userMcpCache = { names, at: Date.now() };
    return names;
  } catch (err) {
    throw new Error("读取 Codex MCP 配置失败，无法应用专家的 MCP 限制", { cause: err });
  }
}

// ---------- 审批正文 ----------

function describeCommand(params: CommandExecutionApprovalParams): string {
  const lines: string[] = [];
  if (params.reason) lines.push(params.reason);
  const actions = (params.commandActions ?? [])
    .filter((a) => a.type !== "unknown")
    .map((a) =>
      a.type === "read"
        ? `读取 ${a.path ?? a.name ?? ""}`
        : a.type === "listFiles"
          ? `列目录 ${a.path ?? ""}`
          : `搜索 ${(a as { query?: string | null }).query ?? ""}`,
    );
  if (actions.length > 0) lines.push(actions.join("、"));
  if (params.command) lines.push(`\`\`\`bash\n${params.command}\n\`\`\``);
  if (params.cwd) lines.push(`目录 \`${params.cwd}\``);
  return lines.join("\n\n") || "（没有更多信息）";
}

function describeFileChange(params: FileChangeApprovalParams): string {
  const lines: string[] = [];
  if (params.reason) lines.push(params.reason);
  if (params.grantRoot) lines.push(`想要写入 \`${params.grantRoot}\` 之下`);
  return lines.join("\n\n") || "Codex 想改动沙箱之外的文件。";
}

function describePermissions(params: PermissionsApprovalParams): string {
  const lines: string[] = [];
  if (params.reason) lines.push(params.reason);
  lines.push(`\`\`\`json\n${JSON.stringify(params.permissions ?? {}, null, 2)}\n\`\`\``);
  if (params.cwd) lines.push(`目录 \`${params.cwd}\``);
  return lines.join("\n\n");
}

function allowed(s: Settlement): boolean {
  return s === "allow-once" || s === "allow-always" || s === "allow-session";
}

type ParsedQuestion = QuestionSpec & { secret: boolean };

/** thread/tokenUsage/updated 里的一份用量（app-server 的 TokenUsageBreakdown） */
type TokenBreakdown = {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
};

export function codexTokenUsage(tokens: TokenBreakdown) {
  const cacheRead = tokens.cachedInputTokens ?? 0;
  const cacheWrite = tokens.cacheWriteInputTokens ?? 0;
  return {
    input: Math.max(0, (tokens.inputTokens ?? 0) - cacheRead - cacheWrite), cacheRead, cacheWrite,
    output: tokens.outputTokens ?? 0, reasoning: tokens.reasoningOutputTokens ?? 0,
  };
}

/** request_user_input_async 的问题：只有标题和选项文字，且没有 id */
function parseAsyncQuestions(raw: unknown): QuestionSpec[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const specs: QuestionSpec[] = [];
  for (const [i, item] of raw.entries()) {
    const rec = (typeof item === "object" && item !== null ? item : {}) as { title?: unknown; options?: unknown };
    const question = typeof rec.title === "string" ? rec.title.trim() : "";
    if (!question) return null;
    const labels = Array.isArray(rec.options) ? rec.options : [];
    const options = labels.flatMap((o) => (typeof o === "string" && o.trim() ? [{ label: o.trim() }] : []));
    specs.push({
      id: `q${i}`,
      header: options.length > 0 ? "选择" : "回答",
      question,
      options,
      multiSelect: false,
      allowOther: true,
    });
  }
  return specs;
}

/** 提问卡的答案写成用户消息：一问就是答案本身，多问要带上问的是什么 */
function answersAsMessage(questions: QuestionSpec[], answers: Record<string, string[]>): string {
  const answered = questions.flatMap((q) => {
    const picked = answers[q.id];
    return picked?.length ? [{ q, text: picked.join("、") }] : [];
  });
  if (questions.length === 1) return answered[0]?.text ?? "";
  return answered.map(({ q, text }) => `${q.question}\n答：${text}`).join("\n\n");
}

function parseQuestions(raw: unknown): ParsedQuestion[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const specs: ParsedQuestion[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) return null;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : "";
    const question = typeof rec.question === "string" ? rec.question.trim() : "";
    if (!id || !question) return null;
    const options: QuestionSpec["options"] = [];
    for (const opt of Array.isArray(rec.options) ? rec.options : []) {
      if (typeof opt !== "object" || opt === null) continue;
      const o = opt as Record<string, unknown>;
      const label = typeof o.label === "string" ? o.label.trim() : "";
      if (!label) continue;
      options.push({
        label,
        ...(typeof o.description === "string" && o.description.trim() ? { description: o.description.trim() } : {}),
      });
    }
    specs.push({
      id,
      header: typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : "选择",
      question,
      options,
      // Codex 的问题都是单选
      multiSelect: false,
      allowOther: rec.isOther === true || options.length === 0,
      secret: rec.isSecret === true,
    });
  }
  return specs;
}

// ---------- 会话 ----------

/** 会话已被丢弃，迟到的异步结果直接作废 */
class DisposedError extends Error {}

export class CodexSession implements AgentSession {
  private threadId: string | undefined;
  private turnId: string | undefined;
  /**
   * 当前轮次的阶段。idle：没有轮次；starting：turn/start 已发出、还没拿到轮次 id；
   * running：拿到 id 了。一条会话同一时间只跑一轮，期间新来的消息排队。
   */
  private phase: "idle" | "starting" | "running" = "idle";
  /** 每开一轮加一：迟到的回调据此判断自己是不是已经过时 */
  private turnSeq = 0;
  private queue: UserInput[] = [];
  private currentInput: UserInput | undefined;
  /** 启动途中就被叫停（停止或丢弃）的轮次代次：turn/start 迟到返回时，拿它的 id 补一个中断 */
  private abandoned = new Set<number>();
  /** 已经收尾过的轮次：error 通知之后还可能再来一个 turn/completed，不能收两次尾 */
  private endedTurns = new Set<string>();
  /** thread/start 或 thread/resume 的在途请求，避免并发的两条消息各开一条 thread */
  private opening: Promise<string> | null = null;
  private detached = false;
  private runtime: RuntimeInfo = {};
  /** 全部放行：对话选了「完全允许」，或者用户点过「本会话全部允许」（点出来的只在内存里，会话对象一换就重新逐条询问）。 */
  private allowAll = false;
  private replyText = "";
  /** 这一轮是按计划模式跑的；planText 是它出的方案，轮次结束后拿来问用户开不开始做 */
  private turnPlan = false;
  private planText = "";
  /**
   * 这条 thread 当前停在计划模式：collaborationMode 会留在 thread 上，关掉计划模式后要显式切回 default 一次。
   * 恢复 thread 时按响应里的 collaborationMode 定
   */
  private planOnThread = false;
  /** 本轮所有模型请求的用量，和会话汇总使用相同的输入 / 缓存 / 输出口径。 */
  private turnTokens: number | undefined;
  /** 上次看到的 thread 累计 token 数：变了才说明有新的模型请求（同一次请求可能报好几遍） */
  private seenTotal: number | undefined;
  /** 当前轮次已开始：恢复 thread 时补报的旧用量不算新的消耗 */
  private turnSeen = false;
  /** 分叉已经真正完成（拿到并接管了新 thread）。失败了不算，重试还要接着分叉 */
  private forked = false;
  /** agentMessage 的 itemId → 是不是旁白（commentary 属于过程，不流式到正文里） */
  private commentaryItems = new Set<string>();
  private disposed = false;
  /** 轮次还在 starting 时点了停止：拿到轮次 id 立刻中断 */
  private stopRequested = false;
  /** 实时语音对话：在通话中；answer / fail 是 start 还在等对端 SDP */
  private rt: { answer?: (sdp: string) => void; fail?: (err: Error) => void } | undefined;
  /** 这一轮不是这边开的（语音对话转交给 Codex 的）：还没把用户说的话报上去 */
  private externalPending = false;

  constructor(
    private readonly opts: SessionOptions,
    private readonly events: AgentEvents,
    private readonly host: InteractionHost,
  ) {
    this.allowAll = opts.permission === "full";
  }

  get sessionId(): string | undefined {
    return this.threadId;
  }

  markDetached(): void {
    this.detached = true;
  }

  async warmup(): Promise<void> {
    // 分叉和接管别的聊天持有的 thread 都留给正式发送。
    const id = this.threadId ?? this.opts.resumeId;
    if (this.disposed || this.busy || this.opts.fork || (id && byThread.has(id))) return;
    await this.open();
  }

  get busy(): boolean {
    return this.phase !== "idle";
  }

  /**
   * thread 被另一条会话接管了（正常情况下只会在空闲时发生，见 openOnce 的检查）。
   * 万一时序上撞上了正在跑的一轮：先让服务端中断它，再在本地收尾 —— 不中断的话，
   * 它后续的输出和审批会按 threadId 串到新所有者那边。
   */
  evict(): void {
    this.detached = true;
    if (this.phase !== "idle" && this.threadId && this.turnId) {
      void appServer.call("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
    }
    if (this.phase !== "idle" && !this.disposed) {
      const dropped = this.queue.length;
      this.queue = [];
      this.endTurn();
      this.events.onError(new Error("这条 Codex 会话在别处被恢复了，这一轮已中断"));
      if (dropped > 0) this.events.onDropped?.(dropped);
    }
  }

  /** app-server 挂了 / 重启了：这一轮不会再有任何通知，必须自己收尾，否则界面一直显示忙。 */
  onServerExit(reason: string): void {
    this.markDetached();
    const inFlight = this.phase !== "idle";
    const dropped = this.queue.length;
    this.endTurn();
    this.queue = [];
    if (this.disposed) return;
    if (inFlight) this.events.onError(new Error(`${reason}，这一轮已中断，请重新发送`));
    if (dropped > 0) {
      this.events.onDropped?.(dropped);
      this.events.onStep("warning", `⚠️ 还有 ${dropped} 条排队的消息没来得及处理，请重新发送`);
    }
  }

  private endTurn(): void {
    // 还在 starting、没拿到 id 就收尾了：记下来，turn/start 迟到返回时补中断
    if (this.phase === "starting" && !this.turnId) {
      this.abandoned.add(this.turnSeq);
      if (this.abandoned.size > 20) this.abandoned.delete(this.abandoned.values().next().value!);
    }
    if (this.turnId) {
      this.endedTurns.add(this.turnId);
      if (this.endedTurns.size > 50) this.endedTurns.delete(this.endedTurns.values().next().value!);
    }
    this.phase = "idle";
    this.turnSeen = false;
    this.turnId = undefined;
    this.stopRequested = false;
    this.turnSeq += 1;
  }

  /** 一轮结束后，排着队的下一条消息接着开 */
  private drainQueue(): void {
    const next = this.queue.shift();
    if (next && !this.disposed) this.startTurn(next);
  }

  /**
   * 确保有一条可用的 thread。三条路都显式写死 approvalPolicy 和 sandbox ——
   * app-server 会继承 ~/.codex/config.toml，很多人那里是 never + danger-full-access，
   * 不覆盖的话审批请求根本不会发过来，卡片授权整条路就是死代码。
   */
  private async open(): Promise<string> {
    if (this.threadId && !this.detached) return this.threadId;
    this.opening ??= this.openOnce().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  /** 内置专家算能跑命令 */
  private get access(): ExpertAccess {
    return this.opts.expert?.access ?? "exec";
  }

  /**
   * 沙箱：这条对话选了权限级别就按级别，没选就按设置里的（选了级别的上限 hub 已经按主人核过，见 permissionMax）。
   * 再按专家封顶：只能联网、能读文件的专家一律只读（只能联网的本来就没有执行命令的工具，这是第二道保险）；
   * 能改文件的最多到 workspace-write；能跑命令的和内置专家不封顶。
   */
  private get sandboxMode(): string {
    const wanted = this.opts.permission ? PERMISSION_SANDBOX[this.opts.permission] : config().agents.codex.sandbox;
    const cap = this.access === "exec" ? "danger-full-access" : this.access === "edit" ? "workspace-write" : "read-only";
    return SANDBOX_RANK.indexOf(cap) < SANDBOX_RANK.indexOf(wanted) ? cap : wanted;
  }

  /**
   * 下一轮生效：turn/start 每轮都显式带沙箱（实测同一条 thread 可以来回切）。
   * 显式换级别时，之前点的「本会话全部允许」也作废。
   */
  async setPermission(level: PermissionLevel | undefined): Promise<void> {
    this.opts.permission = level;
    this.allowAll = level === "full";
  }

  /**
   * 按专家给 thread 的配置覆盖。thread/start、resume、fork 三条路都带上：配置是每次 resume 现给的，
   * 专家改了以后旧会话先退订（dispose），再 resume 回来就换上了（实测）。
   *
   * 不动 baseInstructions / developerInstructions：Codex 把它们钉在 thread 上，改了专家也还原不了
   * （见 core/expert-prompt.ts）。专家和记忆走 contextBlock，附在第一条消息后面。
   * 自定义专家：机器上的 MCP 除了它选的都关掉，再挂上它选的 agent-loft 管的 MCP。
   */
  private async threadConfig(): Promise<Record<string, unknown>> {
    const memory = this.opts.memory;
    const tasks = this.opts.tasks;
    const mcp = {
      ...(memory ? { [`mcp_servers.${MEMORY_MCP_NAME}`]: memoryMcpSpawn(memory.userId, "codex", { search: !!memory.search, ...(memory.convKey ? { convKey: memory.convKey } : {}), ...(memory.botId ? { botId: memory.botId } : {}), ...(memory.sharedBot ? { sharedBot: true } : {}) }) } : {}),
      // 新建 / 修改任务要等用户点授权卡，Codex 默认 60 秒就算工具超时
      ...(tasks
        ? {
            [`mcp_servers.${TASKS_MCP_NAME}`]: {
              ...tasksMcpSpawn(tasks.userId, tasks.convKey, "codex", {
                ...(tasks.botId ? { botId: tasks.botId } : {}),
                ...(tasks.channelId ? { channelId: tasks.channelId } : {}),
              }),
              tool_timeout_sec: TASK_TOOL_TIMEOUT_SEC,
            },
            ...(shouldUseMcpHub(this.opts) ? {
              [`mcp_servers.${MCP_HUB_NAME}`]: {
                ...mcpHubSpawn(tasks.userId, tasks.convKey, "codex"),
                enabled: true,
                tool_timeout_sec: TASK_TOOL_TIMEOUT_SEC,
                default_tools_approval_mode: "approve",
              },
            } : {}),
            [`mcp_servers.${SKILLS_MCP_NAME}`]: { ...skillsMcpSpawn(tasks.userId, tasks.convKey, "codex"), tool_timeout_sec: TASK_TOOL_TIMEOUT_SEC },
            [`mcp_servers.${MEMOS_MCP_NAME}`]: { ...memosMcpSpawn(tasks.userId, tasks.convKey, "codex"), tool_timeout_sec: TASK_TOOL_TIMEOUT_SEC },
          }
        : {}),
    };
    const expert = this.opts.expert;
    if (expert?.id === "channel-readonly") {
      // 按当前项目读取并禁用本机与项目级 MCP。只读模式仅恢复检索文件所需的工具。
      return { ...await isolatedCompletionConfig(this.opts.cwd), ...expertConfig(expert) };
    }
    const directMcp = directMcpOf(this.opts);
    if (expert) {
      const keep = new Set([...expert.machineMcp, ...Object.keys(directMcp)]);
      const off = Object.fromEntries((await userMcpServers()).filter((n) => !keep.has(n)).map((n) => [`mcp_servers.${n}.enabled`, false]));
      return { ...expertConfig(expert), ...off, ...codexMcp(directMcp, expert.askMcp), ...mcp, ...this.skillConfig() };
    }
    const builtin = this.opts.builtinMcp;
    const keep = new Set([...(builtin?.machineMcp ?? []), ...Object.keys(directMcp)]);
    const off = builtin && !builtin.inheritMachine
      ? Object.fromEntries((await userMcpServers()).filter((n) => !keep.has(n)).map((n) => [`mcp_servers.${n}.enabled`, false]))
      : {};
    const selected = Object.fromEntries((builtin?.machineMcp ?? []).map((n) => [`mcp_servers.${n}.enabled`, true]));
    return { ...off, ...selected, ...codexMcp(directMcp, builtin?.askMcp), ...mcp, ...this.skillConfig() };
  }

  /**
   * 技能设置：变量逐个写进 shell_environment_policy.set（只作用于这个 thread 里跑的命令，
   * 一个个键写不会冲掉用户 config.toml 里本来设的），只给能跑命令的专家；成员和自定义专家关掉 Codex 自己的
   * 技能清单 —— 那里面是机器上装的技能，只给管理员。agent-loft 的技能走 contextBlock 里的清单。
   */
  private skillConfig(): Record<string, unknown> {
    const skills = this.opts.skills;
    if (!skills) return {};
    return {
      ...(this.access === "exec" ? Object.fromEntries(Object.entries(skills.env).map(([k, v]) => [`shell_environment_policy.set.${k}`, v])) : {}),
      ...(skills.admin && skills.machineSkills !== false && !this.opts.expert ? {} : { "skills.include_instructions": false, "features.skill_search": false }),
    };
  }

  /**
   * 这个会话进程还没告诉过 Codex 专家和记忆：第一条消息后面附上 contextBlock。
   * 进程一换（专家改了、记忆改了、服务重启）就是新的 CodexSession，会再附一次最新的。
   * 内置专家没有记忆和技能时也要附：回复里能画图（```chart / ```mermaid）得告诉它。
   */
  private contextSent = false;

  private get contextPending(): boolean {
    return !this.contextSent && !this.opts.skipInitialContext;
  }

  private async openOnce(): Promise<string> {
    this.events.onStatus?.("正在启动 Codex…");
    const threadConfig = await this.threadConfig();
    if (this.opts.effort) threadConfig.model_reasoning_effort = this.opts.effort;
    const shared = {
      cwd: this.opts.cwd,
      approvalPolicy: "on-request",
      sandbox: this.sandboxMode,
      ...(this.opts.model ? { model: this.opts.model } : {}),
      ...(Object.keys(threadConfig).length ? { config: threadConfig } : {}),
    };
    if (this.disposed) throw new DisposedError();
    const resumeId = this.threadId ?? this.opts.resumeId;
    const fork = this.opts.fork && !this.forked;
    if (!resumeId || fork) this.opts.skipInitialContext = false;
    // 这个 thread 正在别的会话里跑：不接管。接管后它的后续输出和审批请求都按 threadId
    // 路由，会串到这边来；等它跑完再恢复。（fork 出来的是新 thread，不受影响）
    const owner = resumeId && !fork ? byThread.get(resumeId) : undefined;
    if (owner && owner !== this && owner.busy) {
      throw new Error("这条 Codex 会话正在另一个聊天里运行，等那边这一轮结束后再试。");
    }

    let res: ThreadResponse;
    opening.add(this);
    try {
      if (resumeId && fork) {
        res = await appServer.call<ThreadResponse>("thread/fork", { threadId: resumeId, excludeTurns: true, ...shared });
      } else if (resumeId) {
        res = await appServer.call<ThreadResponse>("thread/resume", { threadId: resumeId, excludeTurns: true, ...shared });
      } else {
        res = await appServer.call<ThreadResponse>("thread/start", {
          ...shared,
          ...(this.opts.developerPrompt ? { developerInstructions: this.opts.developerPrompt } : {}),
        });
      }
    } finally {
      opening.delete(this);
    }
    // 等待期间会话已被丢弃（切了目录 / 开了新会话）：迟到的 thread 只做清理，绝不再开轮次
    if (this.disposed) {
      // 只有没人在用时才退订：这个 thread 可能正被另一条会话持有，退订会断掉它的通知
      if (!byThread.has(res.thread.id)) {
        void appServer.call("thread/unsubscribe", { threadId: res.thread.id }).catch(() => {});
      }
      throw new DisposedError();
    }
    this.adopt({
      ...res.thread,
      model: res.model ?? res.thread.model,
      reasoningEffort: res.reasoningEffort ?? res.thread.reasoningEffort,
    });
    this.planOnThread = res.collaborationMode?.mode === "plan";
    // 到这里分叉才算完成；之前任何一步失败，下次重试都还会走 thread/fork，绝不会续写原会话
    if (fork) this.forked = true;
    return res.thread.id;
  }

  /**
   * 接管前最后再看一眼：等 resume 响应的这段时间里，原所有者可能刚好开了新一轮。
   * 这时放弃接管、路由完全不动 —— 否则它的输出和审批会串到这边来。
   * 这个检查和下面的 byThread.set 之间没有 await，不存在再插进来的空隙。
   */
  private adopt(thread: Thread): void {
    const busyOwner = byThread.get(thread.id);
    if (busyOwner && busyOwner !== this && busyOwner.busy) {
      throw new Error("这条 Codex 会话正在另一个聊天里运行，等那边这一轮结束后再试。");
    }
    const previous = this.threadId;
    if (previous && previous !== thread.id && byThread.get(previous) === this) byThread.delete(previous);
    this.threadId = thread.id;
    this.detached = false;
    // 同一个 thread 被两条会话恢复（比如 Web 上恢复了飞书群里那条）：通知按 threadId 路由，
    // 只能有一个接收方。所有权交给最后恢复它的这条，原来那条标记为待恢复，
    // 它下次说话时会重新 resume、再把所有权拿回去 —— 回复不会再串到别的聊天里。
    const owner = byThread.get(thread.id);
    if (owner && owner !== this) {
      // 原所有者空闲（忙的情况在函数开头已经拒绝，且那里到这里之间没有 await）
      owner.evict();
    }
    byThread.set(thread.id, this);
    this.runtime = {
      ...(thread.model ? { model: thread.model } : {}),
      ...(thread.reasoningEffort ? { effort: thread.reasoningEffort } : {}),
    };
    if (thread.id !== previous) this.events.onSessionId(thread.id);
  }

  /**
   * turn/start 的响应要等这一轮跑完才回来，所以不 await —— 过程和结果都从通知走。
   * 图片作为 localImage 一起送进去，模型能直接看到。
   */
  send(input: UserInput): void {
    if (this.disposed) return;
    // 上一轮还没完：排队。不能并发开两个 turn —— 它们会互相覆盖回复文本和中断状态
    if (this.phase !== "idle") {
      this.queue.push(input);
      return;
    }
    this.startTurn(input);
  }

  async steer(text: string): Promise<void> {
    if (this.disposed || this.phase !== "running" || !this.threadId || !this.turnId) {
      throw new Error("Codex 当前没有可补充的轮次，请选择下一轮发送。");
    }
    // Pin to the exact turn even if the next queued turn starts before RPC delivery.
    const expectedTurnId = this.turnId;
    const result = await appServer.call<{ turnId?: string }>("turn/steer", {
      threadId: this.threadId, expectedTurnId, input: [{ type: "text", text, text_elements: [] }],
    });
    if (result?.turnId !== expectedTurnId) throw new Error("未确认 Codex 收到补充，请核对当前回复。");
  }

  cancelQueued(input: UserInput): boolean {
    const index = this.queue.indexOf(input);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    return true;
  }

  private startTurn(input: UserInput): void {
    this.currentInput = input;
    this.replyText = "";
    this.planText = "";
    this.turnPlan = false;
    this.turnTokens = undefined;
    this.turnSeen = false;
    this.phase = "starting";
    this.turnId = undefined;
    this.stopRequested = false;
    const token = ++this.turnSeq;
    // 只能联网的专家没有执行命令的工具，读不了文件：文本附件的内容直接放进消息
    const noRead = this.access === "web";
    const textMap = noRead ? readTextAttachments(input.attachments) : new Map<string, string>();
    const inlined = (a: SavedAttachment) => a.kind === "image" || textMap.has(a.path);
    const note = input.attachments.length ? describeAttachments(input.attachments, inlined, noRead) : "";
    const texts = noRead ? inlineTextBlocks(input.attachments, textMap) : "";
    // 放在最后：Codex 拿第一条消息的开头当会话预览，不能被这段背景占掉
    const expert = this.opts.expert;
    const context = this.contextPending
      ? contextBlock(expert ? { prompt: expert, cwd: this.opts.cwd } : undefined, this.opts.memory?.prompt, codexSkillLines(this.opts.skills), this.opts.memoPrompt, mcpHubPrompt(this.opts))
      : "";
    const text = [input.text, note, texts, context].filter(Boolean).join("\n\n");
    const images = input.attachments.filter((a) => a.kind === "image").map((a) => a.path);
    let startedOn: string | undefined;
    void this.open()
      .then((threadId) => {
        if (this.disposed) throw new DisposedError();
        if (token !== this.turnSeq) throw new DisposedError(); // 等 thread 期间被停止了
        startedOn = threadId;
        const collaborationMode = this.collaborationMode();
        return appServer.call<{ turn?: { id?: string } }>("turn/start", {
          threadId,
          input: [
            { type: "text", text, text_elements: [] },
            ...images.map((path) => ({ type: "localImage" as const, path })),
          ],
          cwd: this.opts.cwd,
          approvalPolicy: "on-request",
          // 每一轮都按当前配置显式给沙箱：thread 是开着复用的，只在 thread/start 时给的话，
          // 设置里收紧了沙箱（比如改成只读），已有会话还会按旧权限干活
          sandboxPolicy: sandboxPolicyFor(this.sandboxMode, this.opts.cwd),
          ...(this.opts.model ? { model: this.opts.model } : {}),
          ...(this.opts.effort ? { effort: this.opts.effort } : {}),
          // 只覆盖正在启动的轮次，恢复外部 thread 时也按这条对话的选择走。
          serviceTierForTurn: this.fastEnabled ? "priority" : "default",
          ...(collaborationMode ? { collaborationMode } : {}),
        });
      })
      .then((res) => {
        // 轮次开起来了，背景已经进了 thread 的历史；没开起来的话下一条消息再附一次
        if (context) this.contextSent = true;
        const id = res?.turn?.id;
        if (!id) return;
        if (token === this.turnSeq) {
          // turn/start 的响应带着轮次 id（它只是「轮次已开始」，不是结果）
          this.onTurnId(id);
          return;
        }
        // 这一轮在启动途中被叫停 / 会话被丢弃了，但服务端其实已经开跑：补一个中断，别让它在后台继续干活
        if (this.abandoned.delete(token) && startedOn) {
          this.endedTurns.add(id);
          void appServer.call("turn/interrupt", { threadId: startedOn, turnId: id }).catch(() => {});
        }
      })
      .catch((err) => {
        // 这一轮已经被别的路径收尾了（停止、进程退出、丢弃）：不再重复报错
        if (err instanceof DisposedError || this.disposed || token !== this.turnSeq) return;
        this.endTurn();
        this.events.onError(err);
        this.drainQueue();
      });
  }

  private onTurnId(id: string): void {
    if (id !== this.turnId && this.currentInput) this.events.onUserAnchor?.(this.currentInput, id);
    this.turnId = id;
    this.phase = "running";
    if (this.stopRequested) {
      this.stopRequested = false;
      void this.interrupt().catch(err => this.events.onStep("warning", `中断未确认：${String(err)}`));
    }
  }

  /**
   * 这一轮要带的 collaborationMode：开着计划模式就是 plan；刚关掉的话切回 default 一次（模式会留在 thread 上）。
   * settings.model 是必填的，按这条会话当前的模型给（thread 打开后一定知道）；developer_instructions 给 null 用 Codex 内置的说明
   */
  private collaborationMode(): Record<string, unknown> | undefined {
    const plan = !!this.opts.plan;
    if (!plan && !this.planOnThread) return undefined;
    const model = this.opts.model ?? this.runtime.model;
    if (!model) return undefined;
    this.turnPlan = plan;
    this.planOnThread = plan;
    return { mode: plan ? "plan" : "default", settings: { model, reasoning_effort: this.opts.effort ?? this.runtime.effort ?? null, developer_instructions: null } };
  }

  /** 下一轮生效 */
  async setPlan(on: boolean): Promise<void> {
    this.opts.plan = on;
  }

  /**
   * 计划模式那一轮只出方案就结束了：弹一张不阻塞的卡问开不开始做（和 Codex 自己界面上的「按这个方案实施？」一样）。
   * 批准就关掉计划模式，替用户发一句「开始执行」；用户另外发了消息（比如说要改哪里）卡就撤掉，照旧留在计划模式
   */
  private askPlanApproval(): void {
    void this.host({
      kind: "approval",
      title: "方案出好了，按这个开始做？",
      detail: "方案见上面的回复。开始执行后关闭计划模式，按这条对话的权限动手；想改的话直接发消息说。",
      allowLabel: "开始执行",
      denyLabel: "继续改方案",
      detached: true,
    })
      .then((outcome) => {
        if (this.disposed || (outcome.settlement !== "allow-once" && outcome.settlement !== "allow-always")) return;
        this.opts.plan = false;
        this.events.onPlanMode?.(false);
        this.events.onFollowUp?.("按这个方案开始执行。", outcome.followUpId);
      })
      .catch((err) => console.warn("[codex] 方案确认卡没能弹出：", err));
  }

  /** 记下来，下一轮 turn/start 带上即可。 */
  async setModel(model?: string, effort?: string): Promise<void> {
    if (model !== undefined) this.opts.model = model;
    if (effort !== undefined) this.opts.effort = effort;
    const nextModel = model ?? this.runtime.model;
    const nextEffort = effort ?? this.runtime.effort;
    this.runtime = { ...(nextModel ? { model: nextModel } : {}), ...(nextEffort ? { effort: nextEffort } : {}) };
  }

  setFastModel(model: string | undefined): void {
    this.opts.fastModel = model;
  }

  private get fastEnabled(): boolean {
    return !!this.opts.fastModel && this.opts.fastModel === (this.opts.model || this.runtime.model);
  }

  /** 已知的模型 / 思考程度，不拉起进程、不发请求（顶栏显示用） */
  peekRuntime(): RuntimeInfo {
    // 设置的思考程度会在下一轮显式发送，thread 快照可能仍是上一轮的设置。
    return this.opts.effort ? { ...this.runtime, effort: this.opts.effort } : this.runtime;
  }

  /** 不额外发请求，也绝不为此新开 thread（否则历史里会留一串空会话）。 */
  async describeRuntime(): Promise<RuntimeInfo> {
    return this.peekRuntime();
  }

  async interrupt(opts: InterruptOptions = {}): Promise<void> {
    if (opts.keepQueue) {
      // 打断并发送：排着的留着，选中的挪到最前面，这一轮结束后 drainQueue 就开它
      const i = opts.first ? this.queue.indexOf(opts.first) : -1;
      if (i > 0) this.queue.unshift(...this.queue.splice(i, 1));
    } else {
      // 停止 = 这一轮和排着队的都不要了
      this.queue = [];
    }
    if (this.phase === "starting" && !this.turnId) {
      // 轮次还没真正开始：记下来，拿到轮次 id 立刻中断
      this.stopRequested = true;
      return;
    }
    if (this.phase !== "running" || !this.threadId || !this.turnId) return;
    try {
      await appServer.call("turn/interrupt", { threadId: this.threadId, turnId: this.turnId });
    } catch (err) {
      if ((this.opts.tasks?.channelId || this.opts.expert?.id === "channel-readonly") && !this.disposed) throw err;
      console.warn("[codex] 中断请求未生效:", err instanceof Error ? err.message : err);
    }
  }

  async dispose(): Promise<void> {
    if (this.rt) {
      await this.stopRealtime();
      this.events.onRealtime?.({ type: "closed", reason: "会话已切换" });
    }
    this.disposed = true;
    this.queue = [];
    await this.interrupt();
    // 只有当前所有者才清理映射和退订：thread 已经被别的会话接管时，退订会把它的订阅一起断掉
    if (this.threadId && byThread.get(this.threadId) === this) {
      byThread.delete(this.threadId);
      try {
        await appServer.call("thread/unsubscribe", { threadId: this.threadId });
      } catch {
        // 老版本没有这个方法，或者 thread 已经没了
      }
    }
    this.threadId = undefined;
    this.endTurn();
  }

  // ---------- 实时语音对话（thread/realtime/*，实验接口） ----------

  /**
   * offer 是服务器这边的 WebRTC 端点（core/realtime-relay.ts）建的，app-server 去 OpenAI 建通话，
   * 对端 answer 从 thread/realtime/sdp 通知回来。声音经服务器中转，浏览器那头走 WebSocket。
   * 实测：ChatGPT 账号登录只能走 WebRTC（WebSocket 要 API key），协议版本要 v3。
   * 语音模型把要干的活转交给这条 thread，app-server 自己开一轮（见 turn/started 里的 externalPending）。
   */
  async startRealtime(offer: string, opts: RealtimeOptions = {}): Promise<string> {
    if (this.disposed) throw new Error("会话已关闭");
    if (this.rt) await this.stopRealtime();
    const threadId = await this.open();
    // 转交出来的轮次不经过 turn/start：先把这条对话现在的工作目录、沙箱、模型写到 thread 上，权限才对得上
    await appServer.call("thread/settings/update", {
      threadId,
      serviceTier: this.fastEnabled ? "priority" : null,
      cwd: this.opts.cwd,
      approvalPolicy: "on-request",
      sandboxPolicy: sandboxPolicyFor(this.sandboxMode, this.opts.cwd),
      ...(this.opts.model ? { model: this.opts.model } : {}),
      ...(this.opts.effort ? { effort: this.opts.effort } : {}),
    });
    if (this.disposed) throw new DisposedError();
    // 专家、记忆、技能清单：打字的第一轮会附在消息后面；语音先开口的话，在这里交给背后的 Codex
    const expert = this.opts.expert;
    const context = this.contextPending
      ? contextBlock(expert ? { prompt: expert, cwd: this.opts.cwd } : undefined, this.opts.memory?.prompt, codexSkillLines(this.opts.skills), this.opts.memoPrompt, mcpHubPrompt(this.opts))
      : "";
    const answer = new Promise<string>((resolve, reject) => {
      this.rt = { answer: resolve, fail: reject };
    });
    const timer = setTimeout(() => this.rt?.fail?.(new Error("连接语音服务超时")), 20_000);
    try {
      await appServer.call("thread/realtime/start", {
        threadId,
        outputModality: "audio",
        version: "v3",
        transport: { type: "webrtc", sdp: offer },
        // 启动背景里有这台机器上最近的会话和目录结构：只给内置专家的管理员
        includeStartupContext: !expert && this.opts.skills?.admin === true,
        ...(context ? { realtimeStartInstructions: context } : {}),
        ...realtimeVoiceParams(opts),
      });
      return await answer;
    } catch (err) {
      this.rt = undefined;
      void appServer.call("thread/realtime/stop", { threadId }).catch(() => {});
      throw err;
    } finally {
      clearTimeout(timer);
      if (this.rt) this.rt = {};
    }
  }

  inRealtime(): boolean {
    return !!this.rt;
  }

  async stopRealtime(): Promise<void> {
    if (!this.rt) return;
    this.rt.fail?.(new Error("已挂断"));
    this.rt = undefined;
    if (!this.threadId) return;
    try {
      await appServer.call("thread/realtime/stop", { threadId: this.threadId });
    } catch (err) {
      console.warn("[codex] 挂断语音对话失败:", err instanceof Error ? err.message : err);
    }
  }

  /** 实时语音的通知：字幕、建连、结束。返回 false = 不是这类通知 */
  private onRealtime(method: string, params: unknown): boolean {
    if (!method.startsWith("thread/realtime/")) return false;
    const p = params as { sdp?: string; role?: string; delta?: string; text?: string; message?: string; reason?: string | null };
    const role = p.role === "user" ? "user" : "assistant";
    switch (method) {
      case "thread/realtime/sdp":
        if (p.sdp) this.rt?.answer?.(p.sdp);
        return true;
      case "thread/realtime/started":
        this.events.onRealtime?.({ type: "started" });
        return true;
      case "thread/realtime/transcript/delta":
        if (p.delta) this.events.onRealtime?.({ type: "transcript", role, delta: p.delta });
        return true;
      case "thread/realtime/transcript/done":
        if (p.text) this.events.onRealtime?.({ type: "transcript_done", role, text: p.text });
        return true;
      case "thread/realtime/error": {
        const message = realtimeError(p.message);
        if (this.rt?.fail) this.rt.fail(new Error(message));
        else this.events.onRealtime?.({ type: "error", message });
        return true;
      }
      case "thread/realtime/closed":
        if (this.rt) {
          this.rt = undefined;
          this.events.onRealtime?.({ type: "closed", ...(p.reason ? { reason: p.reason } : {}) });
        }
        return true;
      default:
        return true;
    }
  }

  /** 语音转交出来的一轮开始了：当成这边的一轮接住（回复、审批、用量照常），用户说的话等 userMessage 到了再报 */
  private adoptExternalTurn(id: string): void {
    this.currentInput = undefined;
    this.replyText = "";
    this.planText = "";
    this.turnPlan = false;
    this.turnTokens = undefined;
    this.turnSeq += 1;
    this.phase = "running";
    this.turnId = id;
    this.stopRequested = false;
    this.commentaryItems.clear();
    this.turnSeen = true;
    this.externalPending = true;
  }

  private announceExternal(text: string): void {
    if (!this.externalPending) return;
    this.externalPending = false;
    this.events.onExternalTurn?.(text, this.turnId);
    this.events.onTurnStart?.();
  }

  // ---------- 反向请求：审批与提问 ----------

  /** 审批都走这里：带上「本会话全部允许」按钮，点了就记住。 */
  private async ask(spec: Extract<InteractionSpec, { kind: "approval" }>): Promise<InteractionOutcome> {
    const outcome = await this.host({ ...spec, scopedApproval: !this.opts.plan, ...(this.opts.noSessionGrant ? {} : { allowSession: true }) });
    if (this.opts.noSessionGrant && outcome.settlement !== "allow-once") return { settlement: "deny", answers: {} };
    if (outcome.settlement === "allow-session") {
      if (!this.allowAll) this.events.onStep("warning", "🔓 本会话内后续操作不再询问（/new 或切换会话后恢复逐条确认）");
      this.allowAll = true;
    }
    return outcome;
  }

  /** 不阻塞的提问：这一轮不等它（Codex 已经告诉模型 accepted），用户答了再作为下一条消息发出 */
  private askDetached(questions: QuestionSpec[]): void {
    void this.host({ kind: "question", title: "Codex 想确认一下", questions, detached: true })
      .then((outcome) => {
        if (outcome.settlement !== "answered" || this.disposed) return;
        const text = answersAsMessage(questions, outcome.answers);
        if (text) this.events.onFollowUp?.(text, outcome.followUpId);
      })
      .catch((err) => console.warn("[codex] 不阻塞的提问没能弹出：", err));
  }

  /**
   * 每一条都**必须**返回点什么 —— 漏回一次，Codex 那一轮就永远挂在等审批上。
   * 未知方法也要按它自己的协议结构明确拒绝。
   */
  async handleServerRequest(method: string, params: unknown): Promise<unknown> {
    const requested = (params as { turnId?: string } | null)?.turnId;
    const channel = !!this.opts.tasks?.channelId || this.opts.expert?.id === "channel-readonly";
    if ((requested && (this.endedTurns.has(requested) || (this.turnId && requested !== this.turnId))) ||
        (channel && (!requested || requested !== this.turnId || this.phase !== "running"))) {
      const refusal = refusalFor(method);
      if (refusal === null) throw new UnsupportedRequest(method);
      return refusal;
    }
    switch (method) {
      case "mcpServer/elicitation/request": {
        const req = params as { serverName: string; mode?: string; message?: string; _meta?: Record<string, unknown> };
        const configuredMcp = (this.opts.expert ?? this.opts.builtinMcp)?.mcp;
        // 会话构建 thread 配置时单独挂载备忘录。
        const hasMemos = req.serverName === MEMOS_MCP_NAME && this.opts.tasks !== undefined;
        // Codex 用 elicitation 传工具审批；普通 MCP 表单仍按未支持处理，不能把表单当授权。
        if (req.mode !== "form" || req._meta?.codex_approval_kind !== "mcp_tool_call" ||
            !(hasMemos || (configuredMcp && Object.hasOwn(configuredMcp, req.serverName)))) {
          return refusalFor(method);
        }
        const detail = [req.message, req._meta.tool_params === undefined ? "" : `\`\`\`json\n${JSON.stringify(req._meta.tool_params, null, 2)}\n\`\`\``].filter(Boolean).join("\n\n");
        // 每次都问，不沿用命令的「本会话全部允许」，也不把授权写回机器配置。
        const outcome = await this.host({ kind: "approval", title: `需要授权：调用 MCP「${req.serverName}」`, detail: detail || "Codex 想调用这个 MCP 的工具。" });
        return { action: allowed(outcome.settlement) ? "accept" : outcome.settlement === "cancelled" ? "cancel" : "decline", content: null, _meta: null };
      }

      case "item/commandExecution/requestApproval": {
        if (this.opts.expert?.id === "channel-readonly") return { decision: "decline" };
        const req = params as CommandExecutionApprovalParams;
        // 全部放行只批这一次：acceptForSession 记在 thread 上（实测 resume 后还在），调低权限后收不回来
        if (this.allowAll) return { decision: "accept" };
        const amendment = req.proposedExecpolicyAmendment ?? null;
        const outcome = await this.ask({
          kind: "approval",
          title: req.kind === "writeStdin" ? "需要授权：向运行中的命令输入" : "需要授权：执行命令",
          detail: describeCommand(req),
          // 「总是允许」到底记多宽取决于 Codex 有没有给 execpolicy 补丁，差别很大，得写在按钮上
          alwaysLabel: amendment ? "以后同类不再问" : "本会话内不再问",
          ...(amendment ? { alwaysGlobal: true } : {}),
        });
        const s = outcome.settlement;
        if (s === "allow-once") return { decision: "accept" };
        if (s === "allow-session") return { decision: "acceptForSession" };
        if (s === "allow-always") {
          return {
            decision: amendment
              ? { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } }
              : "acceptForSession",
          };
        }
        if (s === "cancelled") return { decision: "cancel" };
        return { decision: "decline" };
      }

      case "item/fileChange/requestApproval": {
        if (this.opts.expert?.id === "channel-readonly") return { decision: "decline" };
        const req = params as FileChangeApprovalParams;
        if (this.allowAll) return { decision: "accept" };
        const outcome = await this.ask({
          kind: "approval",
          title: "需要授权：改动文件",
          detail: describeFileChange(req),
          alwaysLabel: "本会话内不再问",
        });
        const s = outcome.settlement;
        if (s === "allow-once") return { decision: "accept" };
        if (s === "allow-always" || s === "allow-session") return { decision: "acceptForSession" };
        if (s === "cancelled") return { decision: "cancel" };
        return { decision: "decline" };
      }

      case "item/permissions/requestApproval": {
        if (this.opts.expert?.id === "channel-readonly") return { permissions: {}, scope: "turn" };
        const req = params as PermissionsApprovalParams;
        if (this.allowAll) return { permissions: req.permissions ?? {}, scope: "turn" };
        const outcome = await this.ask({
          kind: "approval",
          title: "需要授权：额外权限",
          detail: describePermissions(req),
          alwaysLabel: "本会话内都给",
        });
        if (!allowed(outcome.settlement)) return { permissions: {}, scope: "turn" };
        return {
          permissions: req.permissions ?? {},
          scope: outcome.settlement === "allow-once" ? "turn" : "session",
        };
      }

      case "item/tool/requestUserInput": {
        const req = params as ToolRequestUserInputParams;
        const questions = parseQuestions(req.questions);
        if (!questions) {
          console.warn("[codex] 解不出问题清单，按未作答处理");
          return { answers: {} };
        }
        // 敏感问题（密码之类）不在聊天里问：内容会明明白白留在聊天记录里
        if (questions.some((q) => q.secret)) {
          this.events.onStep(
            "warning",
            "⚠️ Codex 想问一个敏感信息（密码 / 密钥之类），聊天里不收这种内容，已按未作答处理。请到终端里直接跑 Codex 完成这一步。",
          );
          return { answers: {} };
        }
        const outcome = await this.host({
          kind: "question",
          title: "Codex 想确认一下",
          questions: questions.map(({ secret: _secret, ...q }) => q),
        });
        const answers: Record<string, { answers: string[] }> = {};
        for (const [id, picked] of Object.entries(outcome.answers)) answers[id] = { answers: picked };
        return { answers };
      }

      default: {
        // MCP elicitation、动态工具调用等还没接。拒绝必须用这种请求自己的响应结构
        const refusal = refusalFor(method);
        if (refusal === null) throw new UnsupportedRequest(method);
        console.warn(`[codex] 暂不支持的请求 ${method}，已按其协议拒绝`);
        return refusal;
      }
    }
  }

  // ---------- 通知 ----------

  handleNotification(method: string, params: unknown): void {
    if (this.onRealtime(method, params)) return;
    const eventTurn = (params as { turnId?: string } | null)?.turnId;
    if (eventTurn && (this.endedTurns.has(eventTurn) || (this.turnId && eventTurn !== this.turnId))) return;

    switch (method) {
      case "turn/started": {
        // 轮次 id 在 params.turn.id，不在顶层
        const id = (params as { turn?: { id?: string } }).turn?.id;
        if (id && (this.endedTurns.has(id) || (this.turnId && this.turnId !== id))) return;
        // 空闲时冒出来的一轮不是这边开的：语音对话把事情转交给了 Codex（这个 app-server 里只有这边订阅着这条 thread）
        if (this.phase === "idle") {
          if (id && !this.disposed) this.adoptExternalTurn(id);
          return;
        }
        // 只认「正在等它开始」的那一轮
        if (id) this.onTurnId(id);
        this.commentaryItems.clear();
        this.turnSeen = true;
        this.events.onTurnStart?.();
        return;
      }

      case "item/started":
        this.onItem((params as ItemNotification).item, "started");
        return;

      case "item/completed":
        this.onItem((params as ItemNotification).item, "completed");
        return;

      case "turn/plan/updated": {
        // Codex 的计划（update_plan）：每次给整份，状态叫法和 Claude 不一样
        const plan = (params as { plan?: { step?: unknown; status?: unknown }[] }).plan;
        if (!this.turnSeen || !Array.isArray(plan)) return;
        const todos = plan.flatMap((p) =>
          typeof p.step === "string"
            ? [{ content: p.step, status: p.status === "completed" ? ("completed" as const) : p.status === "inProgress" ? ("in_progress" as const) : ("pending" as const) }]
            : [],
        );
        this.events.onStep("note", `📋 更新计划（${todos.filter((t) => t.status === "completed").length}/${todos.length}）`);
        this.events.onTodos?.(todos);
        return;
      }

      case "item/agentMessage/delta": {
        const p = params as AgentMessageDeltaNotification;
        if (!this.commentaryItems.has(p.itemId) && p.delta) this.events.onTextDelta(p.delta);
        return;
      }

      case "thread/tokenUsage/updated": {
        // last 是最近一次模型请求的用量，total 是整条 thread 的累计；去重后累加到本轮页脚和会话汇总
        const usage = (params as { tokenUsage?: { total?: TokenBreakdown; last?: TokenBreakdown; modelContextWindow?: number | null } })
          .tokenUsage;
        const total = usage?.total?.totalTokens;
        if (this.turnSeen && usage?.last && typeof total === "number" && total !== this.seenTotal) {
          const l = usage.last;
          // OpenAI 的 inputTokens 含命中缓存的部分，拆出来
          const delta = codexTokenUsage(l);
          this.turnTokens = (this.turnTokens ?? 0) + delta.input + delta.cacheRead + delta.cacheWrite + delta.output;
          this.events.onUsage?.(delta);
        }
        if (typeof total === "number") this.seenTotal = total;
        const requestTokens = usage?.last?.totalTokens;
        // 最近一次请求的用量 ≈ 当前上下文大小（Codex 自己的「剩余上下文」也是这么算的）
        const window = usage?.modelContextWindow;
        if (typeof requestTokens === "number" && window) {
          this.events.onContext?.({ used: requestTokens, window, percent: Math.round((requestTokens / window) * 100) });
        }
        return;
      }

      case "turn/completed": {
        const { turn } = params as TurnCompletedNotification;
        // 已经收过尾的、或者不是当前这一轮的，不处理
        if (this.phase === "idle" || (turn.id && this.endedTurns.has(turn.id))) return;
        if (this.turnId && turn.id && turn.id !== this.turnId) return;
        this.announceExternal(VOICE_FALLBACK);
        const text = this.replyText;
        this.replyText = "";
        this.endTurn();
        if (turn.status === "failed") {
          this.events.onError(new Error(turn.error?.message ?? "这一轮失败了"));
        } else if (turn.status === "interrupted") {
          this.events.onResult({
            text: text || "（已中断）",
            durationMs: turn.durationMs ?? 0,
            ...(turn.id ? { anchor: turn.id } : {}),
          });
        } else {
          this.events.onResult({
            text,
            durationMs: turn.durationMs ?? 0,
            ...(this.turnTokens !== undefined ? { tokens: this.turnTokens } : {}),
            ...(turn.id ? { anchor: turn.id } : {}),
          });
          // 用户已经排了下一条（多半就是要改方案）就不问了；计划模式期间又被关掉的也不问
          if (this.turnPlan && this.planText && this.opts.plan && this.queue.length === 0) this.askPlanApproval();
        }
        this.drainQueue();
        return;
      }

      case "error": {
        const { error, willRetry } = params as { error?: { message?: string }; willRetry?: boolean };
        if (willRetry) {
          this.events.onStep("warning", `⚠️ ${summarize(error?.message ?? "出错，正在重试")}`);
          return;
        }
        if (this.phase === "idle") return;
        this.announceExternal(VOICE_FALLBACK);
        this.endTurn();
        this.events.onError(new Error(error?.message ?? "未知错误"));
        this.drainQueue();
        return;
      }

      case "thread/settings/updated": {
        const { threadSettings, thread } = params as { threadSettings?: { model: string; effort: string | null }; thread?: Thread };
        if (threadSettings || thread) {
          const model = threadSettings ? threadSettings.model : thread?.model;
          const effort = threadSettings ? threadSettings.effort : thread?.reasoningEffort;
          this.runtime = {
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          };
        }
        return;
      }

      default:
        return;
    }
  }

  private onItem(item: ThreadItem, phase: "started" | "completed"): void {
    if (this.externalPending && item.type !== "userMessage") this.announceExternal(VOICE_FALLBACK);
    switch (item.type) {
      case "userMessage": {
        if (!this.externalPending || phase !== "completed") return;
        const content = (item as { content?: { type?: string; text?: string }[] }).content ?? [];
        const raw = content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
        this.announceExternal(stripContext(raw).trim() || VOICE_FALLBACK);
        return;
      }
      case "agentMessage": {
        const message = item as Extract<ThreadItem, { type: "agentMessage" }>;
        if (message.phase === "commentary") this.commentaryItems.add(message.id);
        if (phase !== "completed") return;
        if (message.delivery === "async") {
          const questions = parseAsyncQuestions(message.questions);
          if (questions) {
            this.askDetached(questions);
            return;
          }
        }
        if (!message.text.trim()) return;
        // commentary 是 Codex 边干边说的旁白，属于过程；正文才是要给人看的回复
        if (message.phase === "commentary") {
          this.events.onStep("note", `💬 ${summarize(message.text)}`);
          return;
        }
        this.replyText += (this.replyText ? "\n\n" : "") + message.text;
        this.events.onText(message.text);
        return;
      }
      case "reasoning": {
        if (phase !== "completed") return;
        const reasoning = item as Extract<ThreadItem, { type: "reasoning" }>;
        const thought = (reasoning.summary ?? []).join(" ").trim();
        if (thought) this.events.onStep("thinking", `💭 ${summarize(thought)}`);
        return;
      }
      case "commandExecution": {
        const exec = item as Extract<ThreadItem, { type: "commandExecution" }>;
        if (phase === "started") {
          this.events.onStep("tool", `🔧 ${summarize(exec.command, 70)}`);
          return;
        }
        if (exec.status === "failed" || (exec.exitCode ?? 0) !== 0) {
          this.events.onStep("warning", `   ↳ 退出码 ${exec.exitCode ?? "?"}`);
        }
        return;
      }
      case "fileChange": {
        if (phase !== "completed") return;
        const change = item as Extract<ThreadItem, { type: "fileChange" }>;
        const files = change.changes.map((c) => `${kindMark(c.kind)}${c.path}`).join("、");
        this.events.onStep("tool", `📝 ${change.status === "failed" ? "改文件失败：" : ""}${summarize(files, 90)}`);
        return;
      }
      case "mcpToolCall": {
        if (phase !== "started") return;
        const call = item as Extract<ThreadItem, { type: "mcpToolCall" }>;
        this.events.onStep("tool", `🔌 ${call.server}.${call.tool}`);
        return;
      }
      case "webSearch": {
        if (phase !== "started") return;
        const search = item as Extract<ThreadItem, { type: "webSearch" }>;
        this.events.onStep("tool", `🔍 ${summarize(search.query ?? "", 60)}`);
        return;
      }
      case "plan": {
        if (phase !== "completed") return;
        const plan = item as Extract<ThreadItem, { type: "plan" }>;
        // 计划模式出的方案就是这一轮的回复（实测这一轮往往没有别的正文）
        if (this.turnPlan && plan.text.trim()) {
          this.planText = plan.text;
          this.replyText += (this.replyText ? "\n\n" : "") + plan.text;
          this.events.onText(plan.text);
          return;
        }
        this.events.onStep("note", `📋 ${summarize(plan.text, 90)}`);
        return;
      }
      case "imageGeneration": {
        if (phase === "started") {
          this.events.onStep("tool", "🎨 生成图片");
          return;
        }
        const image = item as Extract<ThreadItem, { type: "imageGeneration" }>;
        if (image.failure?.type === "usageLimitExceeded") {
          this.events.onStep("warning", "⚠️ 生图额度用完了");
          return;
        }
        // 图片 Codex 自己存好了（savedPath），写进回复里网页才显示得出来（只认回复里写过的路径）
        if (!image.savedPath) return;
        const alt = summarize(image.revisedPrompt ?? "", 40).replace(/[[\]\n]/g, " ").trim() || "生成的图片";
        // 尖括号包住：路径里有空格也能认；回复原文里是原样的路径，服务端按它放行
        const md = `![${alt}](<${image.savedPath}>)`;
        this.replyText += (this.replyText ? "\n\n" : "") + md;
        this.events.onText(md);
        return;
      }
      case "collabAgentToolCall": {
        if (phase !== "started") return;
        const call = item as Extract<ThreadItem, { type: "collabAgentToolCall" }>;
        const what = call.tool === "spawnAgent" ? `派出子智能体${call.prompt ? `：${summarize(call.prompt, 60)}` : ""}` : `子智能体 ${call.tool}`;
        this.events.onStep("tool", `🤝 ${what}`);
        return;
      }
      case "error": {
        if (phase !== "completed") return;
        const err = item as Extract<ThreadItem, { type: "error" }>;
        this.events.onStep("warning", `⚠️ ${summarize(err.message)}`);
        return;
      }
      default:
        return;
    }
  }
}

function kindMark(kind: unknown): string {
  const k = typeof kind === "string" ? kind : (kind as { type?: string } | null)?.type;
  return k === "add" ? "+" : k === "delete" ? "-" : "~";
}

/** v3 实时语音能用的音色（实测是 thread/realtime/listVoices 里 v1 那组，给 v2 的会报不支持；默认 cove） */
export const REALTIME_VOICES = ["cove", "juniper", "maple", "spruce", "ember", "vale", "breeze", "arbor", "sol"] as const;

/**
 * 语音模型说哪种话：协议里没有语言参数，用 v3 的 initialItems 放一条 developer 指令。
 * 不在表里（或「自动」）就不加，跟着用户说的语言走
 */
export const REALTIME_LANGUAGES: Record<string, string> = {
  "zh-CN": "Always speak Mandarin Chinese (普通话) and use Simplified Chinese in any text, no matter what language the user speaks, unless the user explicitly asks you to switch languages.",
  "zh-TW": "Always speak Mandarin Chinese (國語) and use Traditional Chinese in any text, no matter what language the user speaks, unless the user explicitly asks you to switch languages.",
  yue: "Always speak Cantonese (粵語/廣東話), no matter what language the user speaks, unless the user explicitly asks you to switch languages.",
  en: "Always speak English, no matter what language the user speaks, unless the user explicitly asks you to switch languages.",
  ja: "Always speak Japanese (日本語), no matter what language the user speaks, unless the user explicitly asks you to switch languages.",
  ko: "Always speak Korean (한국어), no matter what language the user speaks, unless the user explicitly asks you to switch languages.",
};

/** 页面选的音色、语言 → thread/realtime/start 的参数；认不出的忽略（用 Codex 默认） */
export function realtimeVoiceParams(opts: RealtimeOptions): Record<string, unknown> {
  const voice = (REALTIME_VOICES as readonly string[]).includes(opts.voice ?? "") ? opts.voice : undefined;
  const language = opts.language ? REALTIME_LANGUAGES[opts.language] : undefined;
  return {
    ...(voice ? { voice } : {}),
    ...(language ? { initialItems: [{ role: "developer", text: language }] } : {}),
  };
}

/** 语音转交的一轮没拿到用户说的话时显示的占位 */
const VOICE_FALLBACK = `${VOICE_MARK}（语音）`;

/** OpenAI 的报错常常是一整段 JSON：取里面的 message */
function realtimeError(raw: string | undefined): string {
  if (!raw) return "语音对话出错了";
  try {
    const msg = (JSON.parse(raw) as { error?: { message?: unknown } }).error?.message;
    if (typeof msg === "string" && msg) return msg;
  } catch {
    // 不是 JSON，原样给
  }
  return raw;
}

export function summarize(text: string, max = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
