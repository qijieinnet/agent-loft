import os from "node:os";
import { config } from "../../core/config.js";
import type { AgentCommand } from "../../core/command-catalog.js";
import type { ModelInfo } from "../../core/types.js";
import { cachedProbe } from "../claude/probe.js";
import { flatOptions } from "../acp/connection.js";
import { modelsOf, withConnection, type SessionReply } from "./protocol.js";

type Catalog = { models: ModelInfo[]; commands: AgentCommand[] };
let cache: { key: string; read: () => Promise<Catalog> } | undefined;

export function readCatalog() {
  const { path, owner } = config().agents.agy;
  const key = JSON.stringify([path, owner]);
  if (cache?.key !== key) cache = { key, read: cachedProbe(600_000, "Antigravity 模型与命令", probe) };
  return cache.read();
}

async function probe(): Promise<Catalog> {
  return withConnection(undefined, async conn => {
    let signalCommands!: () => void;
    const commandsReady = new Promise<void>(resolve => { signalCommands = resolve; });
    const bySession = new Map<string, AgentCommand[]>();
    let sessionId: string | undefined;
    conn.onUpdate = (sid, u) => {
      if (u.sessionUpdate !== "available_commands_update" || !Array.isArray(u.availableCommands)) return;
      bySession.set(sid, u.availableCommands.filter(c => typeof c?.name === "string").map(c => ({
        name: c.name, description: c.description || c.name, args: c.input?.hint, builtin: true,
      })));
      if (sid === sessionId) signalCommands();
    };
    const reply = await conn.request<SessionReply>("session/new", { cwd: os.tmpdir(), mcpServers: [] });
    sessionId = reply.sessionId;
    if (!sessionId) throw new Error("Antigravity 模型查询未返回会话 ID");
    try {
      const initial = reply.configOptions ?? [];
      const models = modelsOf(initial);
      // Probe only the disposable session. Switching a live chat to enumerate options changes its model.
      for (const model of models) {
        const options = model.isDefault ? initial : (await conn.request<SessionReply>("session/set_config_option", {
          sessionId, configId: "model", value: model.id,
        })).configOptions ?? [];
        const level = options.find(o => o.id === "thought_level");
        model.efforts = flatOptions(level).map(o => o.value);
        model.defaultEffort = level?.currentValue;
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
