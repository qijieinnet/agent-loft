import assert from "node:assert/strict";
import test from "node:test";
import { compactWindows, quotaBars, quotaChoices } from "../src/quota-selection.js";

test("per-window choices preserve legacy groups, server scope and full quota data", () => {
  const servers = [10, 30].map((percent, i) => ({ id: "s" + i, quotas: [
    { agent: "codex", windows: [{ short: "7d", percent }] },
    { agent: "agy", windows: [{ id: "gemini-5h", short: "G 5h", percent: 4 }, { id: "3p-weekly", short: "3P 7d", percent }] },
  ] }));
  assert.deepEqual(quotaBars(servers, ["*:codex"]), [{ agent: "codex", ring: 70 }]);
  const items = ["*:agy:3p-weekly", "s0:agy:3p-weekly"];
  assert.deepEqual(compactWindows(servers, items).map(w => w.percent), [30, 10]);
  assert.deepEqual(quotaBars(servers, items, "used").map(w => w.mark), ["3P 7d", "3P 7d"]);
  assert.deepEqual(compactWindows(servers, []), []);
  assert.equal(quotaChoices(servers).filter(w => w.agent === "agy").length, 2);
});
