import assert from "node:assert/strict";
import test from "node:test";
import { metricBars, metricTargets } from "../src/metric-selection.js";
import { quotaBars } from "../src/quota-selection.js";

const admin = {
  id: "a", status: "online", isAdmin: true,
  metrics: { cpu: { percent: 12.5 }, memory: { percent: 75.4 }, disk: { percent: 90 } },
};
const other = { ...admin, id: "b", metrics: { cpu: { percent: 41 }, disk: null } };

test("按选择顺序展示每台服务器的已用率并去重，不合并服务器", () => {
  const items = ["b:cpu", "a:disk", "a:mem", "a:cpu", "b:cpu", "*:mem", "a:load", "a:mem:foo", "missing:disk"];
  const bars = metricBars([admin, other], items);
  assert.deepEqual(bars, [
    { key: '["metric","b","cpu"]', kind: "metric", metric: "cpu", ring: 41 },
    { key: '["metric","a","disk"]', kind: "metric", metric: "disk", ring: 90 },
    { key: '["metric","a","mem"]', kind: "metric", metric: "mem", ring: 75 },
    { key: '["metric","a","cpu"]', kind: "metric", metric: "cpu", ring: 13 },
  ]);
  assert.deepEqual(metricBars([admin], []), []);
});

test("用量变化和服务器排序不影响 key，不与额度图标混用", () => {
  const items = ["a:cpu", "b:cpu"];
  const keys = metricBars([admin, other], items).map(b => b.key);
  const changed = { ...admin, metrics: { cpu: { percent: 88 } } };
  assert.deepEqual(metricBars([other, changed], items).map(b => b.key), keys);
  const quota = quotaBars([{ id: "a", quotas: [{ agent: "codex", windows: [{ short: "5h", percent: 88 }] }] }], ["a:codex"]);
  assert.equal(new Set([...keys, quota[0].key]).size, 3);
});

test("缺少磁盘、缺少采样和无效数字不画环，有限数值限制在 0–100", () => {
  const metrics = { cpu: { percent: -8 }, memory: { percent: 102 }, disk: { percent: NaN } };
  const items = ["a:cpu", "a:mem", "a:disk", "b:disk"];
  assert.deepEqual(metricBars([{ ...admin, metrics }, other], items).map(b => b.ring), [0, 100]);
  assert.deepEqual(metricBars([{ ...admin, metrics: null }, other], items), []);
});

test("仅在线管理员可拉取和展示，忽略已拒绝或不支持的服务器及其旧缓存", () => {
  for (const flags of [{ status: "offline" }, { status: "login" }, { isAdmin: false }, { isAdmin: undefined },
    { metricsForbidden: true }, { metricsUnsupported: true }]) {
    const list = [{ ...admin, ...flags }];
    assert.deepEqual(metricTargets(list, ["a:cpu"], true), []);
    assert.deepEqual(metricBars(list, ["a:cpu"]), []);
  }
});

test("面板打开时查询全部可用服务器，关闭时只查询有勾选项的服务器", () => {
  const list = [admin, { ...other, metrics: undefined }];
  assert.deepEqual(metricTargets(list, [], false), []);
  assert.deepEqual(metricTargets(list, ["*:cpu", "a:load"], false), []);
  assert.deepEqual(metricTargets(list, ["b:cpu", "b:disk"], false), [list[1]]);
  assert.deepEqual(metricTargets(list, [], true), list);
});
