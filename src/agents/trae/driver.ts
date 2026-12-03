import { config } from "../../core/config.js";
import type { AgentDriver, AgentEvents, AgentSession, InteractionHost, SessionOptions } from "../../core/types.js";
import { listAcpSessions, readAcpHistory } from "../acp/history.js";
import { flushAcpShutdowns } from "../acp/protocol.js";
import { AcpError } from "../acp/connection.js";
import { listLocalSessions, localSessionExists, readLocalHistory } from "./history.js";
import { catalog, withConnection } from "./protocol.js";
import { TraeSession } from "./session.js";

export class TraeDriver implements AgentDriver {
  readonly id = "trae";
  readonly label = "TRAE 企业版";
  readonly capabilities = { effort: true, fork: false, cost: false, streaming: true };
  async start() {}
  async stop() { await flushAcpShutdowns(); }
  createSession(opts: SessionOptions, events: AgentEvents, host: InteractionHost) {
    return new TraeSession(opts, events, host);
  }
  async listSessions(cwd?: string, limit = 10) {
    return listLocalSessions(cwd, limit) ?? withConnection(cwd, c => listAcpSessions(c, cwd, limit));
  }
  async sessionExists(id: string, cwd: string) {
    if (localSessionExists(id)) return true;
    return (await withConnection(cwd, c => listAcpSessions(c, undefined, 1, id))).length > 0;
  }
  async readHistory(id: string, cwd: string) {
    const local = readLocalHistory(id);
    if (local !== undefined) return local;
    return withConnection(cwd, c => readAcpHistory(c, id, cwd));
  }
  listModels(session: AgentSession) { return (session as TraeSession).listModels(); }
  catalog() { return catalog(); }
  async defaults() {
    const cfg = config().agents.trae;
    return { model: cfg.defaultModel || undefined, effort: cfg.defaultEffort || undefined };
  }
  async statusLines() { return []; }
  diagnose(err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "interrupted") return { chatMessage: "这一轮已中断。", consoleHint: message, kind: "turn_aborted" };
    const auth = (err instanceof AcpError && err.code === -32000) || /not logged in|authentication required/i.test(message);
    return { chatMessage: auth ? "请用运行 Loft 的系统账号执行 traecli login。" : message, consoleHint: message, kind: auth ? "auth" : "trae" };
  }
}
