import type { ModelInfo } from "../../core/types.js";
import { AcpConnection, initialize, flatOptions, type SessionUpdate, type ConfigOption } from "./connection.js";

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
export async function withAcpConnection<T>(conn: AcpConnection, fn: (c: AcpConnection) => Promise<T>): Promise<T> {
  const timer = setTimeout(() => void conn.shutdown(100), 20_000);
  try {
    await initialize(conn);
    return await fn(conn);
  } finally {
    clearTimeout(timer);
    await conn.shutdown(500);
  }
}
