import os from "node:os";
import { agentEnvironment } from "../../core/agent-env.js";
import { config } from "../../core/config.js";
import type { ModelInfo } from "../../core/types.js";
import { AcpConnection, flatOptions, initialize, type ConfigOption, type SessionUpdate } from "../acp/connection.js";

export function connect(cwd: string, env?: Record<string, string>) {
  return new AcpConnection({
    command: config().agents.agy.path,
    args: ["acp", "--stdio", "--process-per-session", "--include-default-customizations=false", "--sandbox"],
    cwd, env: { ...agentEnvironment(), ...env },
  });
}

export type SessionReply = { sessionId?: string; configOptions?: ConfigOption[] };

export function modelsOf(options: ConfigOption[]): ModelInfo[] {
  const model = options.find(o => o.id === "model");
  return flatOptions(model).map(o => ({
    id: o.value, label: o.name || o.value, description: o.description, isDefault: o.value === model?.currentValue,
  }));
}

export function chunkText(update: SessionUpdate): string {
  const content = update.content as { type?: string; text?: string } | undefined;
  return content?.type === "text" && typeof content.text === "string" ? content.text : "";
}

/** History and settings requests never prompt the model or grant tool permissions. */
export async function withConnection<T>(cwd: string | undefined, fn: (c: AcpConnection) => Promise<T>): Promise<T> {
  const conn = connect(cwd ?? os.tmpdir());
  const timer = setTimeout(() => void conn.shutdown(100), 20_000);
  try {
    await initialize(conn);
    return await fn(conn);
  } finally {
    clearTimeout(timer);
    await conn.shutdown(500);
  }
}
