import assert from "node:assert/strict";
import test from "node:test";
import { compactWindows, quotaBars, quotaChoices } from "../src/quota-selection.js";

test("per-window choices preserve legacy groups, server scope and ring/split-arc layout", () => {
  const servers = [10, 30].map((percent, i) => ({ id: "s" + i, quotas: [
    { agent: "claude", windows: [{ short: "5h", percent: 20 }, { short: "7d", percent: 40 }] },
    { agent: "codex", windows: [{ short: "7d", percent }] },
    { agent: "agy", windows: [
      { id: "gemini-5h", short: "G 5h", percent: 4 },
      { id: "gemini-weekly", short: "G 7d", percent: 12 },
      { id: "3p-5h", short: "3P 5h", percent: 25 },
      { id: "3p-weekly", short: "3P 7d", percent },
    ] },
  ] }));

  // 单个窗口用完整圆环，双窗口用顶部 5h + 底部 7d 的双半圆，每项带稳定唯一的 key 以便各自独立成菜单栏图标
  assert.deepEqual(quotaBars(servers, ["*:codex"]), [{ key: '["*","codex",""]', agent: "codex", ring: 70 }]);
  assert.deepEqual(quotaBars(servers, ["*:claude"]), [{ key: '["*","claude",""]', agent: "claude", top: 80, bottom: 60 }]);

  // 同一范围下先选三方再选 Gemini，输出时 Gemini 仍排在三方前面且不带文字标识
  const mixed = ["*:agy:3p-5h", "*:agy:3p-weekly", "*:agy:gemini-5h", "*:agy:gemini-weekly"];
  assert.deepEqual(quotaBars(servers, mixed), [
    { key: '["*","agy","gemini"]', agent: "agy", top: 96, bottom: 88 },
    { key: '["*","agy","3p"]', agent: "agy", top: 75, bottom: 70 },
  ]);

  // 同一 agent 从单窗口切到双窗口时 key 保持不变，图标就地更新不丢位置
  assert.equal(quotaBars(servers, ["*:claude:5h"])[0].key, quotaBars(servers, ["*:claude"])[0].key);

  // 仅选单窗口时保持单环，并按服务器范围区分数值与 key
  const items = ["*:agy:3p-weekly", "s0:agy:3p-weekly"];
  assert.deepEqual(compactWindows(servers, items).map(w => w.percent), [30, 10]);
  assert.deepEqual(quotaBars(servers, items, "used"), [
    { key: '["*","agy","3p"]', agent: "agy", ring: 30 },
    { key: '["s0","agy","3p"]', agent: "agy", ring: 10 },
  ]);
  assert.deepEqual(compactWindows(servers, []), []);
  assert.equal(quotaChoices(servers).filter(w => w.agent === "agy").length, 4);
});
