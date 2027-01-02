import { listAcpSessions, readAcpHistory } from "../acp/history.js";
import { flushAcpShutdowns } from "../acp/protocol.js";
import { listLocalSessions, localSessionExists, localSessionTitle, readLocalHistory, savedCards } from "./history.js";
import { readCatalog } from "./catalog.js";
import { config } from "../../core/config.js";
import { sql } from "../../core/db.js";
import type { AgentDriver, AgentEvents, AgentSession, InteractionHost, QuotaInfo, SessionOptions } from "../../core/types.js";
import { AcpError } from "../acp/connection.js";
import { withConnection } from "./protocol.js";
import { probeQuota } from "./quota.js";
import { AgySession } from "./session.js";
import { markAgyAuthState } from "../health.js";

const QUOTA_FALLBACK: QuotaInfo = { windows: [], extra: "暂时读不到 AGY 订阅额度，请检查 CLI 登录状态后刷新。" };

type QuotaState = {
  key: string;
  cached: QuotaInfo | null;
  updatedAt: number;
  dirty: boolean;
  failedAt: number;
  inflight: Promise<QuotaInfo | null> | null;
};

function hasRealQuota(q: QuotaInfo | null | undefined): q is QuotaInfo {
  return !!q && (q.windows.length > 0 || (!!q.extra && q.extra !== QUOTA_FALLBACK.extra));
}

function loadPersistedQuota(key: string): { cached: QuotaInfo | null; updatedAt: number } {
  try {
    const row = sql("SELECT cache_key, data, updated_at FROM quota_cache WHERE agent = 'agy' LIMIT 1").get() as
      | { cache_key: string; data: string; updated_at: number }
      | undefined;
    if (!row || row.cache_key !== key) return { cached: null, updatedAt: 0 };
    const parsed = JSON.parse(row.data) as QuotaInfo;
    if (!hasRealQuota(parsed)) return { cached: null, updatedAt: 0 };
    return { cached: parsed, updatedAt: Number(row.updated_at) || 0 };
  } catch {
    return { cached: null, updatedAt: 0 };
  }
}

export function hasPersistedAgyQuota(cliPath: string, owner: string): boolean {
  return loadPersistedQuota(JSON.stringify([cliPath, owner])).cached !== null;
}

function savePersistedQuota(key: string, data: QuotaInfo, at: number) {
  try {
    sql("INSERT OR REPLACE INTO quota_cache (agent, cache_key, data, updated_at) VALUES ('agy', ?, ?, ?)").run(
      key,
      JSON.stringify(data),
      at,
    );
  } catch {
    // 持久化缓存失败不影响当次返回
  }
}

function sessions(cwd: string | undefined, limit: number, id?: string) {
  return withConnection(cwd, conn => listAcpSessions(conn, cwd, limit, id));
}

export class AgyDriver implements AgentDriver {
  readonly id = "agy";
  readonly label = "Antigravity";
  readonly capabilities = { effort: true, fork: false, cost: false, streaming: true };
  /** AGY 配额采用事件驱动 + 按需刷新，避免后台定时拉起短命进程频繁检查点 26MB 主库 */
  quotaTiming = { dirtyCooldownMs: 120_000, forceCooldownMs: 10_000, failureBackoffMs: 600_000 };
  private quotaState?: QuotaState;
  private pendingDirty = false;

  async start() {}
  async stop() { await flushAcpShutdowns(); }
  createSession(opts: SessionOptions, events: AgentEvents, host: InteractionHost) {
    return new AgySession(opts, events, host, () => this.markQuotaDirty());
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
  markQuotaDirty() {
    if (this.quotaState) this.quotaState.dirty = true;
    else this.pendingDirty = true;
  }
  private ensureQuotaState(key: string): QuotaState {
    if (this.quotaState?.key === key) return this.quotaState;
    const persisted = loadPersistedQuota(key);
    this.quotaState = {
      key,
      cached: persisted.cached,
      updatedAt: persisted.updatedAt,
      dirty: this.pendingDirty,
      failedAt: 0,
      inflight: null,
    };
    this.pendingDirty = false;
    return this.quotaState;
  }
  quota(opts?: { force?: boolean }): Promise<QuotaInfo | null> {
    const { path, owner } = config().agents.agy;
    const key = JSON.stringify([path, owner]);
    const state = this.ensureQuotaState(key);
    if (state.inflight) return state.inflight;
    const force = !!opts?.force;
    const now = Date.now();
    const hasReal = hasRealQuota(state.cached);
    const shouldProbe = force
      ? !hasReal || now - state.updatedAt >= this.quotaTiming.forceCooldownMs
      : state.dirty
        ? now - state.updatedAt >= this.quotaTiming.dirtyCooldownMs
        : !hasReal && now - state.failedAt >= this.quotaTiming.failureBackoffMs;
    if (!shouldProbe) {
      return Promise.resolve(hasReal ? state.cached : QUOTA_FALLBACK);
    }
    const pending = probeQuota(path)
      .then((value) => {
        if (hasRealQuota(value)) {
          const at = Date.now();
          state.cached = value;
          state.updatedAt = at;
          state.dirty = false;
          state.failedAt = 0;
          savePersistedQuota(key, value, at);
          markAgyAuthState(true);
          return value;
        }
        state.failedAt = Date.now();
        state.dirty = false;
        return hasRealQuota(state.cached) ? state.cached : QUOTA_FALLBACK;
      })
      .catch((err) => {
        console.error("[Antigravity 额度] 读取失败:", err instanceof Error ? err.message : err);
        state.failedAt = Date.now();
        state.dirty = false;
        return hasRealQuota(state.cached) ? state.cached : QUOTA_FALLBACK;
      })
      .finally(() => {
        if (state.inflight === pending) state.inflight = null;
      });
    state.inflight = pending;
    return pending;
  }
  async statusLines() {
    const q = config().web.quotaEnabled ? await this.quota() : null;
    return q ? [...q.windows.map(w => `${w.label}：已用 ${Math.round(w.percent)}%`), ...(q.extra ? [q.extra] : [])] : [];
  }
  diagnose(err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "interrupted") return { chatMessage: "这一轮已中断。", consoleHint: message, kind: "turn_aborted" };
    const login = err instanceof AcpError && err.code === -32000;
    if (login) markAgyAuthState(false);
    const hint = login ? "请在运行 Loft 的系统账号下执行 agy acp --login" : message;
    return { chatMessage: hint, consoleHint: hint, kind: login ? "auth" : "agy" };
  }
}
