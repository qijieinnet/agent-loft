import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-batch-test-"));
process.env.AGENT_LOFT_HOME = home;
fs.mkdirSync(path.join(home, "data"), { recursive: true });

const { interactions, isBatchableApproval } = await import("../src/core/interactions.js");
const { decodeEnvelope, createEnvelope } = await import("../src/channels/feishu/envelope.js");
const { batchApprovalCard, batchSettledCard } = await import("../src/channels/feishu/cards.js");
const { approvalNoticeTag, buildApprovalNoticePayload } = await import("../src/channels/web/server.js");

test("isBatchableApproval 仅放行同会话常规待授权，高危/隔离/自定义卡保持独立", () => {
  const convKey = "web:batch-flag-1";
  const p1 = interactions.create(convKey, { kind: "approval", title: "grep -n foo", detail: "{}", allowSession: true }, 60_000, 1);
  const p2 = interactions.create(convKey, { kind: "approval", title: "rm -rf /tmp/x", detail: "{}", allowSession: true }, 60_000, 1);
  const p3 = interactions.create(convKey, { kind: "approval", title: "浏览器操作", detail: "{}", scopedToolTask: true, toolKey: "device:browser" }, 60_000, 1);
  const p4 = interactions.create(convKey, { kind: "approval", title: "批准计划", detail: "plan", allowLabel: "批准", denyLabel: "驳回" }, 60_000, 1);
  const list = interactions.listPending(convKey);
  assert.equal(list.length, 4);
  const byTitle = new Map(list.map((x) => [x.spec.title, x]));
  assert.equal(isBatchableApproval(byTitle.get("grep -n foo")!), true);
  assert.equal(isBatchableApproval(byTitle.get("rm -rf /tmp/x")!), false);
  assert.equal(isBatchableApproval(byTitle.get("浏览器操作")!), false);
  assert.equal(isBatchableApproval(byTitle.get("批准计划")!), false);
  interactions.cancelAll(convKey, "cleanup");
  return Promise.all([p1, p2, p3, p4]).then(() => {});
});

test("decideBatch 批量允许同会话常规授权，并严格拦截跨会话、高危混入和 allow-always", async () => {
  const convA = "web:batch-a";
  const convB = "web:batch-b";
  const p1 = interactions.create(convA, { kind: "approval", title: "grep -n foo", detail: "{}", allowSession: true }, 60_000, 10);
  const p2 = interactions.create(convA, { kind: "approval", title: "git pull --ff-only", detail: "{}", allowSession: true }, 60_000, 10);
  const pHigh = interactions.create(convA, { kind: "approval", title: "rm -rf dist", detail: "{}", allowSession: true }, 60_000, 10);
  const pOther = interactions.create(convB, { kind: "approval", title: "ls -la", detail: "{}", allowSession: true }, 60_000, 11);

  const listA = interactions.listPending(convA);
  const listB = interactions.listPending(convB);
  const id1 = listA.find((x) => x.spec.title === "grep -n foo")!.id;
  const id2 = listA.find((x) => x.spec.title === "git pull --ff-only")!.id;
  const idHigh = listA.find((x) => x.spec.title === "rm -rf dist")!.id;
  const idOther = listB[0]!.id;

  // 1) 混入高危操作禁止批量放行
  assert.deepEqual(interactions.decideBatch([id1, idHigh], "allow-once", "Web"), []);
  assert.equal(interactions.isPending(id1), true);
  assert.equal(interactions.isPending(idHigh), true);

  // 2) 跨会话禁止批量放行
  assert.deepEqual(interactions.decideBatch([id1, idOther], "allow-once", "Web"), []);
  assert.equal(interactions.isPending(id1), true);
  assert.equal(interactions.isPending(idOther), true);

  // 3) 批量禁止 allow-always
  assert.deepEqual(interactions.decideBatch([id1, id2], "allow-always", "Web"), []);

  // 4) 同会话常规操作批量 allow-once 成功，高危操作依然保持待确认
  const ok = interactions.decideBatch([id1, id2], "allow-once", "已在 Web 处理");
  assert.equal(ok.length, 2);
  assert.equal((await p1).settlement, "allow-once");
  assert.equal((await p2).settlement, "allow-once");
  assert.equal(interactions.isPending(idHigh), true);

  // 清理剩余
  interactions.decide(idHigh, "deny", "Web");
  interactions.decide(idOther, "deny", "Web");
  assert.equal((await pHigh).settlement, "deny");
  assert.equal((await pOther).settlement, "deny");
});

test("buildApprovalNoticePayload 与 approvalNoticeTag 正确合并同会话通知文案与复用 tag", () => {
  const conv = "web:notice-1";
  const p1 = interactions.create(conv, { kind: "approval", title: "需要授权：grep -n foo", detail: "{}" }, 60_000, 1);
  const p2 = interactions.create(conv, { kind: "approval", title: "需要授权：git pull --ff-only", detail: "{}" }, 60_000, 1);
  const pending = interactions.listPending(conv);

  assert.equal(approvalNoticeTag("channel/ch_1"), "ix-approval:channel/ch_1");
  const single = buildApprovalNoticePayload("#Agent Loft", [pending[0]!]);
  assert.equal(single.title, "#Agent Loft · 需要授权");
  assert.match(single.body, /grep -n foo/);

  const multi = buildApprovalNoticePayload("#Agent Loft", pending);
  assert.equal(multi.title, "#Agent Loft · 2 项待授权");
  assert.match(multi.body, /等 2 项操作/);

  const p3 = interactions.create(conv, { kind: "approval", title: "rm -rf /tmp/foo", detail: "{}" }, 60_000, 1);
  const withRisk = buildApprovalNoticePayload("#Agent Loft", interactions.listPending(conv));
  assert.equal(withRisk.title, "#Agent Loft · 3 项待授权（含高风险）");

  interactions.cancelAll(conv, "cleanup");
  return Promise.all([p1, p2, p3]).then(() => {});
});

test("飞书 approval-batch 信封校验与批量卡片渲染/收束", async () => {
  const conv = "web:feishu-batch-1";
  const p1 = interactions.create(conv, { kind: "approval", title: "grep -n foo", detail: "cmd 1", allowSession: true }, 60_000, 1);
  const p2 = interactions.create(conv, { kind: "approval", title: "git pull --ff-only", detail: "cmd 2", allowSession: true }, 60_000, 1);
  const pending = interactions.listPending(conv);
  const ctx = { operatorOpenId: "ou_123", chatId: "oc_456", expiresAt: Date.now() + 60_000 };

  const validEnv = createEnvelope({ a: "approval-batch", rs: pending.map((x) => x.id), d: "allow-once" }, ctx);
  const decoded = decodeEnvelope({
    value: validEnv,
    operatorOpenId: "ou_123",
    chatId: "oc_456",
    isAllowed: () => true,
  });
  assert.equal(decoded.ok, true);

  const badAlways = decodeEnvelope({
    value: { ...validEnv, d: "allow-always" },
    operatorOpenId: "ou_123",
    chatId: "oc_456",
    isAllowed: () => true,
  });
  assert.equal(badAlways.ok, false);

  const card = batchApprovalCard(pending, ctx, "莫斯");
  assert.equal(card.header?.title.content, "莫斯 · 2 项待授权");
  assert.equal(card.header?.template, "orange");

  interactions.decideBatch(pending.map((x) => x.id), "allow-once", "已在飞书处理");
  await Promise.all([p1, p2]);
  const settledItems = pending.map((x) => interactions.get(x.id)!);
  const doneCard = batchSettledCard(settledItems, "莫斯");
  assert.equal(doneCard.header?.title.content, "莫斯 · 已全部允许（2 项）");
  assert.equal(doneCard.header?.template, "green");
});

test.after(() => {
  try {
    fs.rmSync(home, { recursive: true, force: true });
  } catch {}
});
