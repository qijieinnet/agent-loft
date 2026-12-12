import { test } from "node:test";
import assert from "node:assert/strict";
import { streamSdkAnswer } from "../src/agents/quick-ask.js";

test("Claude / WorkBuddy 快问调用无工具、无 MCP、不留会话，仅提取文本增量", async () => {
  const chunks: string[] = [];
  const result = await streamSdkAnswer({ system: "只读", prompt: "解释" }, text => chunks.push(text),
    undefined, async function* (options) {
      assert.equal(options.persistSession, false);
      assert.deepEqual(options.tools, []);
      assert.deepEqual(options.settingSources, []);
      assert.equal(options.strictMcpConfig, true);
      assert.deepEqual(options.mcpServers, {});
      assert.equal((await options.canUseTool()).behavior, "deny");
      assert.equal(options.includePartialMessages, true);
      const event = { type: "content_block_delta", delta: { type: "text_delta", text: "正文" } };
      yield { type: "stream_event", parent_tool_use_id: "child", event };
      yield { type: "stream_event", event };
      yield { type: "result", subtype: "success", result: "正文" };
    });
  assert.deepEqual(chunks, ["正文"]);
  assert.equal(result, "正文");
});

test("快速提问 SSE 在 UTF-8 字符和帧边界拆包后仍能拼接", async t => {
  // @ts-expect-error 前端模块没有类型声明
  const { streamQuickAsk } = await import("../web/lib/quick-ask.js");
  const frames = 'event: delta\ndata: {"delta":"汉"}\n\nevent: done\ndata: {"text":"汉字","by":"测试"}\n\n';
  const body = new ReadableStream({
    start(controller) {
      for (const byte of new TextEncoder().encode(frames)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  const deltas: string[] = [];
  const result = await streamQuickAsk({}, (text: string) => deltas.push(text));
  assert.deepEqual(deltas, ["汉"]);
  assert.deepEqual(result, { text: "汉字", by: "测试" });
});
