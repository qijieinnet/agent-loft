import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { agentEnvironment } from "../../core/agent-env.js";
import { config } from "../../core/config.js";
import { sql } from "../../core/db.js";
import type { AgentCommand } from "../../core/command-catalog.js";
import type { ModelInfo } from "../../core/types.js";
import { flatOptions } from "../acp/connection.js";
import { modelsOf, withConnection, type SessionReply } from "./protocol.js";

const execFileAsync = promisify(execFile);

export type AgyCatalog = { models: ModelInfo[]; commands: AgentCommand[] };

/** 模型与斜杠命令只随 AGY CLI 版本变动，长缓存 + SQLite 持久化避免每 10 分钟冷启 Language Server */
export const agyCatalogTiming = { ttlMs: 24 * 60 * 60_000, versionTtlMs: 5 * 60_000 };

type MemoryCache = { key: string; at: number; value: AgyCatalog };
type VersionCache = { path: string; at: number; version: string };

let memoryCache: MemoryCache | null = null;
let versionCache: VersionCache | null = null;
let inflight: { key: string; promise: Promise<AgyCatalog> } | null = null;

function hasUsableCatalog(value: AgyCatalog | null | undefined): value is AgyCatalog {
  return !!value && Array.isArray(value.models) && Array.isArray(value.commands) && (value.models.length > 0 || value.commands.length > 0);
}

async function readCliVersion(command: string): Promise<string> {
  const now = Date.now();
  if (versionCache?.path === command && now - versionCache.at < agyCatalogTiming.versionTtlMs) {
    return versionCache.version;
  }
  let version = "";
  try {
    const { stdout } = await execFileAsync(command, ["--version"], {
      env: agentEnvironment(),
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    version = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  } catch {
    version = "";
  }
  versionCache = { path: command, at: Date.now(), version };
  return version;
}

function loadPersistedCatalog(key: string): { value: AgyCatalog; updatedAt: number } | null {
  try {
    const row = sql("SELECT cache_key, data, updated_at FROM agent_catalog_cache WHERE agent = 'agy' LIMIT 1").get() as
      | { cache_key: string; data: string; updated_at: number }
      | undefined;
    if (!row || row.cache_key !== key) return null;
    const parsed = JSON.parse(row.data) as AgyCatalog;
    if (!hasUsableCatalog(parsed)) return null;
    const updatedAt = Number(row.updated_at) || 0;
    if (Date.now() - updatedAt >= agyCatalogTiming.ttlMs) return null;
    return { value: parsed, updatedAt };
  } catch {
    return null;
  }
}

function savePersistedCatalog(key: string, value: AgyCatalog, at: number) {
  try {
    sql("INSERT OR REPLACE INTO agent_catalog_cache (agent, cache_key, data, updated_at) VALUES ('agy', ?, ?, ?)").run(
      key,
      JSON.stringify(value),
      at,
    );
  } catch {
    // 持久化缓存失败不影响本次返回
  }
}

export function hasPersistedAgyCatalog(cliPath: string, owner: string, version: string): boolean {
  const key = JSON.stringify([cliPath, owner, version]);
  return loadPersistedCatalog(key) !== null;
}

export function invalidateAgyCatalog(clearPersisted = false) {
  memoryCache = null;
  versionCache = null;
  if (clearPersisted) {
    try {
      sql("DELETE FROM agent_catalog_cache WHERE agent = 'agy'").run();
    } catch {
      // 忽略数据库尚未初始化或清理失败
    }
  }
}

export async function readCatalog(force = false): Promise<AgyCatalog> {
  const { path, owner } = config().agents.agy;
  const version = await readCliVersion(path);
  const key = JSON.stringify([path, owner, version]);
  const now = Date.now();
  if (!force && memoryCache?.key === key && now - memoryCache.at < agyCatalogTiming.ttlMs) {
    return memoryCache.value;
  }
  if (!force) {
    const persisted = loadPersistedCatalog(key);
    if (persisted) {
      memoryCache = { key, at: persisted.updatedAt, value: persisted.value };
      return persisted.value;
    }
  }
  if (inflight?.key === key) return inflight.promise;
  const promise = probe()
    .then(value => {
      const at = Date.now();
      memoryCache = { key, at, value };
      if (hasUsableCatalog(value)) savePersistedCatalog(key, value, at);
      return value;
    })
    .finally(() => {
      if (inflight?.promise === promise) inflight = null;
    });
  inflight = { key, promise };
  return promise;
}

async function probe(): Promise<AgyCatalog> {
  return withConnection(undefined, async conn => {
    let signalCommands!: () => void;
    const commandsReady = new Promise<void>(resolve => { signalCommands = resolve; });
    const bySession = new Map<string, AgentCommand[]>();
    let sessionId: string | undefined;
    conn.onUpdate = (sid, u) => {
      if (u.sessionUpdate !== "available_commands_update" || !Array.isArray(u.availableCommands)) return;
      bySession.set(sid, u.availableCommands.filter(c => typeof c?.name === "string").map(c => ({
        name: c.name,
        description: c.description || c.name,
        ...(c.input?.hint ? { args: c.input.hint } : {}),
        builtin: true,
      })));
      if (sid === sessionId) signalCommands();
    };
    const reply = await conn.request<SessionReply>("session/new", { cwd: os.tmpdir(), mcpServers: [] });
    sessionId = reply.sessionId;
    if (!sessionId) throw new Error("Antigravity 模型查询未返回会话 ID");
    try {
      const initial = reply.configOptions ?? [];
      const models = modelsOf(initial).map(m => {
        const clean: ModelInfo = { id: m.id, label: m.label, isDefault: m.isDefault };
        if (m.description !== undefined) clean.description = m.description;
        return clean;
      });
      // Probe only the disposable session. Switching a live chat to enumerate options changes its model.
      for (const model of models) {
        const options = model.isDefault ? initial : (await conn.request<SessionReply>("session/set_config_option", {
          sessionId, configId: "model", value: model.id,
        })).configOptions ?? [];
        const level = options.find(o => o.id === "thought_level");
        model.efforts = flatOptions(level).map(o => o.value);
        if (level?.currentValue !== undefined) model.defaultEffort = level.currentValue;
      }
      if (!bySession.has(sessionId)) {
        const timer = setTimeout(signalCommands, 1500);
        try { await commandsReady; } finally { clearTimeout(timer); }
      }
      return { models, commands: bySession.get(sessionId) ?? [] };
    } finally {
      await conn.request("session/close", { sessionId });
    }
  });
}
