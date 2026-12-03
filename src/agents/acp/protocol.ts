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

const pendingShutdowns = new Set<Promise<void>>();

function retireConnection(conn: AcpConnection, graceMs = 500): void {
  const job = conn.shutdown(graceMs).catch(() => {});
  pendingShutdowns.add(job);
  void job.finally(() => pendingShutdowns.delete(job));
}

/** 等待所有后台异步回收中的短命 ACP 进程退出（服务关闭或测试清理时调用）。 */
export async function flushAcpShutdowns(): Promise<void> {
  while (pendingShutdowns.size > 0) {
    await Promise.allSettled([...pendingShutdowns]);
  }
}

/** History and settings requests never prompt the model or grant tool permissions. */
export async function withAcpConnection<T>(conn: AcpConnection, fn: (c: AcpConnection) => Promise<T>): Promise<T> {
  const timer = setTimeout(() => retireConnection(conn, 100), 20_000);
  timer.unref?.();
  try {
    await initialize(conn);
    return await fn(conn);
  } finally {
    clearTimeout(timer);
    // 结果已拿到，进程回收放后台异步完成，不再阻塞接口响应
    retireConnection(conn, 500);
  }
}
