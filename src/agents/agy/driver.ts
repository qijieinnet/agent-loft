import { listAcpSessions, readAcpHistory } from "../acp/history.js";
import { flushAcpShutdowns } from "../acp/protocol.js";
import { listLocalSessions, localSessionExists, localSessionTitle, readLocalHistory, savedCards } from "./history.js";
import { readCatalog } from "./catalog.js";
import { config } from "../../core/config.js";
import type { AgentDriver, AgentEvents, AgentSession, InteractionHost, SessionOptions } from "../../core/types.js";
import { AcpError } from "../acp/connection.js";
import { cachedProbe } from "../claude/probe.js";
import { withConnection } from "./protocol.js";
import { probeQuota } from "./quota.js";
import { AgySession } from "./session.js";

function sessions(cwd: string | undefined, limit: number, id?: string) {
  return withConnection(cwd, conn => listAcpSessions(conn, cwd, limit, id));
}

export class AgyDriver implements AgentDriver {
  readonly id = "agy";
  readonly label = "Antigravity";
  readonly capabilities = { effort: true, fork: false, cost: false, streaming: true };

  async start() {}
  async stop() { await flushAcpShutdowns(); }
  createSession(opts: SessionOptions, events: AgentEvents, host: InteractionHost) {
    return new AgySession(opts, events, host);
  }
  async listSessions(cwd?: string, limit = 10) {
    return listLocalSessions(cwd, limit) ?? sessions(cwd, limit);
  }
  async sessionExists(id: string) {
    if (localSessionExists(id)) return true;
    return (await sessions(undefined, 1, id)).length > 0;
  }
  async readHistory(id: string, cwd: string) {
    const cards = savedCards(config().agents.agy.owner, id);
    const local = readLocalHistory(id, cards);
    if (local !== undefined) return local;
    return withConnection(cwd, conn => readAcpHistory(conn, id, cwd, cards));
  }
  listModels(session: AgentSession) { return (session as AgySession).listModels(); }
  async catalog() { return (await readCatalog()).models; }
  async commands() {
    return [...(await readCatalog()).commands, { name: "steer", args: "<补充内容>", description: "向正在运行的 AGY 补充指令", builtin: true }];
  }
  async sessionTitle(id: string, cwd: string) {
    const local = localSessionTitle(id);
    if (local.found) return local.title;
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
