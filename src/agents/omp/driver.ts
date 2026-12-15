// Oh My Pi（omp）驱动：基于标准 ACP 协议的独立引擎，与内置 pi 引擎完全解耦。
import type { AgentCommand } from "../../core/command-catalog.js";
import { config } from "../../core/config.js";
import type {
  AgentDriver,
  AgentEvents,
  AgentSession,
  CompleteRequest,
  HistoryMessage,
  InteractionHost,
  ModelInfo,
  RuntimeInfo,
  SessionOptions,
  SessionSummary,
} from "../../core/types.js";
import { AcpError, flatOptions } from "../acp/connection.js";
import { listAcpSessions, readAcpHistory } from "../acp/history.js";
import { chunkText, flushAcpShutdowns } from "../acp/protocol.js";
import { listLocalSessions, localSessionExists, localSessionTitle, readLocalHistory } from "./history.js";
import { catalog, sweepOverlays, withConnection, withProbe } from "./sdk.js";
import { OmpSession } from "./session.js";

const COMMANDS: AgentCommand[] = [
  { name: "steer", args: "<补充内容>", description: "向正在运行的 Oh My Pi 补充指令", builtin: true },
];

export class OmpDriver implements AgentDriver {
  readonly id = "omp";
  readonly label = "Oh My Pi";
  readonly capabilities = { effort: true, fork: true, cost: true, streaming: true };

  async start(): Promise<void> {
    sweepOverlays();
  }

  async stop(): Promise<void> {
    await flushAcpShutdowns();
  }

  createSession(opts: SessionOptions, events: AgentEvents, host: InteractionHost): OmpSession {
    return new OmpSession(opts, events, host);
  }

  async listSessions(cwd?: string, limit = 10): Promise<SessionSummary[]> {
    const local = listLocalSessions(cwd, limit);
    if (local !== undefined) return local;
    return withConnection(cwd, (conn) => listAcpSessions(conn, cwd, limit)).catch(() => []);
  }

  async sessionExists(id: string, cwd: string): Promise<boolean> {
    if (localSessionExists(id)) return true;
    return (await withConnection(cwd, (conn) => listAcpSessions(conn, undefined, 1, id)).catch(() => [])).length > 0;
  }

  async sessionTitle(id: string): Promise<string | undefined> {
    return localSessionTitle(id);
  }

  async readHistory(id: string, cwd: string): Promise<HistoryMessage[]> {
    const local = readLocalHistory(id);
    if (local !== undefined) return local;
    return withConnection(cwd, (conn) => readAcpHistory(conn, id, cwd));
  }

  async forkAt(id: string, cwd: string, anchor?: string): Promise<string> {
    if (anchor) throw new Error("Oh My Pi 暂不支持从指定消息位置分叉，请使用 /fork 分叉当前会话。");
    return withConnection(cwd, async (conn) => {
      const reply = await conn.request<{ sessionId?: string }>("session/fork", { sessionId: id, cwd, mcpServers: [] });
      if (!reply.sessionId) throw new Error("Oh My Pi 分叉会话未返回新的会话 ID");
      return reply.sessionId;
    });
  }

  listModels(session: AgentSession): Promise<ModelInfo[]> {
    return (session as OmpSession).listModels();
  }

  catalog(): Promise<ModelInfo[]> {
    return catalog();
  }

  async commands(): Promise<AgentCommand[]> {
    return COMMANDS;
  }

  async defaults(): Promise<RuntimeInfo> {
    const cfg = config().agents.omp;
    if (cfg.defaultModel || cfg.defaultEffort) {
      return {
        ...(cfg.defaultModel ? { model: cfg.defaultModel } : {}),
        ...(cfg.defaultEffort ? { effort: cfg.defaultEffort } : {}),
      };
    }
    const def = (await catalog().catch(() => [] as ModelInfo[])).find((m) => m.isDefault);
    return def ? { model: def.id } : {};
  }

  async statusLines(): Promise<string[]> {
    return [];
  }

  /** 后台调用（记忆整理等）：临时进程、独立会话目录、禁工具、硬超时回收进程并删除临时目录。 */
  async complete(req: CompleteRequest): Promise<unknown> {
    const append = [
      req.system,
      "这是一次后台调用：不要用任何工具，直接回答。",
      `只输出一个 JSON 对象（不要代码块、不要解释），符合这个 JSON Schema：\n${JSON.stringify(req.schema)}`,
    ].join("\n\n");
    return withProbe(
      async (conn, sessionId, options) => {
        if (req.model) {
          const models = flatOptions(options.find((o) => o.id === "model"));
          if (models.length && !models.some((m) => m.value === req.model)) {
            throw new Error(`Oh My Pi 当前未提供模型「${req.model}」`);
          }
          await conn.request("session/set_config_option", { sessionId, configId: "model", value: req.model });
        }
        const thinking = options.find((o) => o.id === "thinking");
        if (thinking && flatOptions(thinking).some((o) => o.value === "off")) {
          await conn.request("session/set_config_option", { sessionId, configId: "thinking", value: "off" }).catch(() => {});
        }
        const chunks: string[] = [];
        conn.onUpdate = (sid, update) => {
          if (sid === sessionId && update.sessionUpdate === "agent_message_chunk") {
            const text = chunkText(update);
            if (text) chunks.push(text);
          }
        };
        conn.onPermission = async (r) => {
          const reject = r.options.find((o) => o.kind === "reject_once");
          return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
        };
        await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: req.prompt }] });
        const raw = chunks.join("").trim();
        const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
        const start = cleaned.indexOf("{");
        const end = cleaned.lastIndexOf("}");
        if (start < 0 || end <= start) throw new Error("Oh My Pi 没有返回 JSON");
        return JSON.parse(cleaned.slice(start, end + 1)) as unknown;
      },
      { append, noTools: true, noMachineSkills: true, disableProjectMcp: true },
      req.timeoutMs ?? 120_000,
    );
  }

  diagnose(err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "interrupted") return { chatMessage: "这一轮已中断。", consoleHint: message, kind: "turn_aborted" };
    if (/ENOENT|not found|找不到/i.test(message)) {
      return {
        chatMessage: "找不到 omp 可执行文件，请在运行 agent-loft 的机器上安装 Oh My Pi（curl -fsSL https://omp.sh/install | sh）并在设置里填写正确路径。",
        consoleHint: message,
        kind: "omp_missing",
      };
    }
    const auth =
      (err instanceof AcpError && err.code === -32000) ||
      /no models available|unauthorized|authentication|api key|401/i.test(message);
    if (auth) {
      return {
        chatMessage: `Oh My Pi 认证或模型配置失败：${message}（请在服务器运行 omp login 或配置 ~/.omp/agent/models.yml）。`,
        consoleHint: message,
        kind: "auth",
      };
    }
    return { chatMessage: message, consoleHint: message, kind: "omp" };
  }
}
