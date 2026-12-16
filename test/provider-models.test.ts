import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchProviderModels, mergeProviderModels } from "../src/agents/provider-models.js";

test("自定义模型按 ID 更新，保留未修改的能力和高级字段，支持清空参数", () => {
  const previous = [
    { id: "a", reasoning: true, input: ["text", "image"], maxTokens: 1024, cost: { input: 1 } },
    { id: "b", contextWindow: 32768, compat: { supportsStore: false } },
    { id: "removed" },
  ];
  assert.deepEqual(mergeProviderModels([
    { id: "b" }, { id: "a", image: false, maxTokens: null }, { id: "a" }, { id: "new" },
  ], previous), [
    previous[1], { id: "a", reasoning: true, input: ["text"], cost: { input: 1 } }, { id: "new" },
  ]);
  assert.throws(() => mergeProviderModels([{ id: "bad", contextWindow: 3 }], previous), /contextWindow/);
  assert.throws(() => mergeProviderModels(Array.from({ length: 201 }, (_, i) => ({ id: String(i) })), []), /200/);
});

test("模型探测去重、识别分页，允许选择第 200 个以后的模型并报告截断", async (t) => {
  const data = Array.from({ length: 250 }, (_, i) => ({ id: "m-" + i }));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    data, models: [{ name: "models/m-1" }, { id: " m-2 " }, { name: "models/gemini" }],
  }));
  const load = () => fetchProviderModels("https://test.invalid/v1", "openai-completions", "");
  const result = await load();
  assert.equal(result.total, 251);
  assert.equal(result.truncated, false);
  assert.equal(result.models[250], "gemini");
  fetch.mock.mockImplementation(async () => Response.json({ data, has_more: true }));
  assert.equal((await load()).truncated, true);
  fetch.mock.mockImplementation(async () => Response.json({ data: Array.from({ length: 5001 }, (_, i) => ({ id: String(i) })) }));
  const large = await load();
  assert.equal(large.total, 5001);
  assert.equal(large.models.length, 5000);
  assert.equal(large.truncated, true);
});
