import os from "node:os";
import type { QuickAskRequest } from "../core/types.js";

// Claude 和 WorkBuddy 的单轮 SDK 查询使用相同的流事件和权限配置。
type Message = { type: string; parent_tool_use_id?: string | null; event?: unknown;
  subtype?: string; is_error?: boolean; result?: string };

function options(req: QuickAskRequest, abortController: AbortController) {
  return {
    cwd: os.tmpdir(),
    systemPrompt: req.system,
    ...(req.model ? { model: req.model } : {}),
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    persistSession: false,
    maxTurns: 1,
    includePartialMessages: true,
    abortController,
    canUseTool: async () => ({ behavior: "deny" as const, message: "快速提问不允许使用工具" }),
  };
}

export async function streamSdkAnswer(req: QuickAskRequest, onDelta: (delta: string) => void,
  signal: AbortSignal | undefined, query: (opts: ReturnType<typeof options>) => AsyncIterable<Message>) {
  signal?.throwIfAborted();
  const abort = new AbortController();
  const cancel = () => abort.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for await (const m of query(options(req, abort))) {
      signal?.throwIfAborted();
      if (m.type === "stream_event" && !m.parent_tool_use_id) {
        const event = m.event as { type?: string; delta?: { type?: string; text?: string } };
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) onDelta(event.delta.text);
      }
      if (m.type === "result") {
        if (m.subtype !== "success" || m.is_error || !m.result) throw new Error("快速提问失败");
        return m.result;
      }
    }
    throw new Error("快速提问没有结果");
  } finally {
    signal?.removeEventListener("abort", cancel);
    abort.abort();
  }
}
