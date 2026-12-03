import os from "node:os";
import { config } from "../../core/config.js";
import { agentEnvironment } from "../../core/agent-env.js";
import type { SessionOptions } from "../../core/types.js";
import { AcpConnection, flatOptions } from "../acp/connection.js";
import { modelsOf, withAcpConnection, type SessionReply } from "../acp/protocol.js";
import { cachedProbe } from "../claude/probe.js";

export function connect(cwd: string, opts?: SessionOptions) {
  const sandbox = opts?.plan ? "read-only" : opts?.permission === "full" ? "danger-full-access"
    : opts?.permission === "edit" ? "workspace-write" : "read-only";
  return new AcpConnection({
    command: config().agents.trae.path, cwd,
    args: ["--sandbox", sandbox, "--ask-for-approval", opts?.plan || opts?.permission === "full" ? "never" : "on-request", "acp", "serve"],
    env: { ...agentEnvironment(), ...opts?.skills?.env },
  });
}

export function withConnection<T>(cwd: string | undefined, fn: (conn: AcpConnection) => Promise<T>) {
  return withAcpConnection(connect(cwd ?? os.tmpdir()), fn);
}

async function probe() {
  const cwd = os.tmpdir();
  return withConnection(cwd, async conn => {
    const session = await conn.request<SessionReply>("session/new", { cwd, mcpServers: [] });
    if (!session.sessionId) throw new Error("TRAE 模型查询未返回会话 ID");
    const initial = session.configOptions ?? [];
    const models = modelsOf(initial);
    // TRAE returns the reasoning options for the selected model only.
    for (const model of models) {
      const options = model.isDefault ? initial : (await conn.request<SessionReply>("session/set_config_option", {
        sessionId: session.sessionId, configId: "model", value: model.id,
      })).configOptions ?? [];
      const effort = options.find(o => o.id === "reasoning_effort");
      model.efforts = flatOptions(effort).map(o => o.value);
      model.defaultEffort = effort?.currentValue;
    }
    return models;
  });
}

let cache: { key: string; read: typeof probe } | undefined;
export function catalog() {
  const { path, owner } = config().agents.trae;
  const key = JSON.stringify([path, owner]);
  if (cache?.key !== key) cache = { key, read: cachedProbe(300_000, "TRAE 模型", probe) };
  return cache.read();
}
