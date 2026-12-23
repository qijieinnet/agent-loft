import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error 前端模块没有类型声明
import { applySavedOrder, mergeBotsAndChannels, mergePendingApprovals, mergeProjectDirs, mergeRecentConversations, mergeSearchResults, normalizeServerSummary, reorderSavedIds } from "../web/lib/shell-federation.js";

const home = { id: "home", name: "Mac mini", icon: "🖥️" };
const nas = { id: "nas1", name: "NAS", icon: "🗄️" };

test("normalizeServerSummary 规范化摘要并保留按目录分页加载过的会话", () => {
  const first = normalizeServerSummary({
    user: { id: "u1", name: "qijie" },
    workspaceRoot: "/work",
    conversations: [
      { key: "c1", channel: "web", cwd: "/work/app", activeAt: 100, title: "对话 1" },
      { key: "c_hidden", channel: "web", cwd: "/work/app", activeAt: 200, hidden: true },
    ],
    sidebar: { dirs: [{ dir: "/work/app", at: 100 }, { dir: "/work/old", at: 50 }] },
    personalBots: [
      { id: "b1", name: "莫斯", defaultConvKey: "bot:b1" },
      { id: "b_arch", name: "旧Bot", archivedAt: 10 },
    ],
    botChannels: [
      { id: "ch1", name: "开发群", updatedAt: 300 },
      { id: "ch_arch", name: "归档群", archivedAt: 10 },
    ],
    pending: [
      { id: "ix1", convKey: "c1", spec: { kind: "approval", title: "执行命令" } },
      { id: "ix2", convKey: "c1", spec: { kind: "approval", title: "已处理" }, settled: { settlement: "allow-once" } },
    ],
    resultReads: { c1: 80 },
  });

  assert.equal(first.ok, true);
  assert.deepEqual(first.conversations.map((c: any) => c.key), ["c1"]);
  assert.deepEqual(first.personalBots.map((b: any) => b.id), ["b1"]);
  assert.deepEqual(first.botChannels.map((c: any) => c.id), ["ch1"]);
  assert.deepEqual(first.pending.map((p: any) => p.id), ["ix1"]);
  assert.deepEqual(first.dirs.map((d: any) => d.dir), ["/work/app", "/work/old"]);

  // 模拟展开目录后缓存了历史会话 c_old，下次摘要快照刷新时不应丢失
  first.dirConvs.set("/work/old", [{ key: "c_old", channel: "web", cwd: "/work/old", activeAt: 50, title: "老对话" }]);
  const second = normalizeServerSummary(
    {
      conversations: [{ key: "c1", channel: "web", cwd: "/work/app", activeAt: 120, title: "对话 1 更新" }],
      dirs: [{ dir: "/work/app", at: 120 }, { dir: "/work/old", at: 50 }],
      pending: [],
    },
    first,
  );
  assert.deepEqual(second.conversations.map((c: any) => c.key).sort(), ["c1", "c_old"]);
});

test("mergeRecentConversations 跨服按活跃时间融合，支持仅看待处理/运行中/未读筛选", () => {
  const sHome = normalizeServerSummary({
    conversations: [
      { key: "h1", channel: "web", cwd: "/a", activeAt: 100, busy: false, resultAt: 90 },
      { key: "h2", channel: "web", cwd: "/a", activeAt: 300, busy: true, resultAt: 50 },
      { key: "h_bot", channel: "web", botId: "b1", cwd: "/a", activeAt: 999 },
      { key: "h_fs", channel: "feishu", cwd: "/a", activeAt: 888 },
    ],
    pending: [],
    resultReads: { h1: 90, h2: 50 },
  });
  const sNas = normalizeServerSummary({
    conversations: [
      { key: "n1", channel: "web", cwd: "/b", activeAt: 200, busy: false, resultAt: 200 },
      { key: "n2", channel: "web", cwd: "/b", activeAt: 150, busy: false, resultAt: 100 },
    ],
    pending: [{ id: "ix_n2", convKey: "n2", spec: { kind: "approval", title: "审批" } }],
    resultReads: { n1: 100, n2: 100 },
  });

  const all = mergeRecentConversations([
    { server: home, summary: sHome },
    { server: nas, summary: sNas },
  ]);
  assert.deepEqual(all.map((r: any) => `${r.server.id}:${r.conv.key}`), ["home:h2", "nas1:n1", "nas1:n2", "home:h1"]);

  const activeOnly = mergeRecentConversations(
    [
      { server: home, summary: sHome },
      { server: nas, summary: sNas },
    ],
    { onlyActive: true },
  );
  // h2(busy), n1(unread: resultAt 200 > read 100), n2(asking); h1 静默被过滤
  assert.deepEqual(activeOnly.map((r: any) => `${r.server.id}:${r.conv.key}`), ["home:h2", "nas1:n1", "nas1:n2"]);
  assert.equal(activeOnly[0].busy, true);
  assert.equal(activeOnly[1].unread, true);
  assert.equal(activeOnly[2].asking, true);
});

test("mergeProjectDirs 跨服平铺所有项目目录，同名目录按 serverId 区分不合并", () => {
  const sHome = normalizeServerSummary({
    conversations: [
      { key: "h1", channel: "web", cwd: "/projects/agent-loft", activeAt: 400, busy: true },
    ],
    dirs: [{ dir: "/projects/agent-loft", at: 400 }, { dir: "/projects/blog", at: 100 }],
    pending: [],
  });
  const sNas = normalizeServerSummary({
    conversations: [
      { key: "n1", channel: "web", cwd: "/projects/agent-loft", activeAt: 250 },
    ],
    dirs: [{ dir: "/projects/agent-loft", at: 250 }],
    pending: [{ id: "ix1", convKey: "n1", spec: { kind: "approval", title: "写入文件" } }],
  });

  const dirs = mergeProjectDirs([
    { server: home, summary: sHome },
    { server: nas, summary: sNas },
  ]);
  assert.deepEqual(
    dirs.map((d: any) => [d.id, d.server.id, d.at, d.busy, d.asking]),
    [
      ["home:/projects/agent-loft", "home", 400, true, false],
      ["nas1:/projects/agent-loft", "nas1", 250, false, true],
      ["home:/projects/blog", "home", 100, false, false],
    ],
  );
});

test("mergeBotsAndChannels、mergePendingApprovals 与 mergeSearchResults 正确跨服聚合", () => {
  const sHome = normalizeServerSummary({
    conversations: [{ key: "bot:1", channel: "web", botId: "b1", activeAt: 500, busy: true }],
    personalBots: [{ id: "b1", name: "莫斯", mainConvKey: "bot:1", defaultConvKey: "bot:1" }],
    botChannels: [{ id: "ch1", name: "开发群", updatedAt: 600, busy: false }],
    pending: [
      { id: "p1", convKey: "bot:1", createdAt: 100, spec: { kind: "approval", title: "A" } },
      { id: "q1", convKey: "bot:1", createdAt: 200, spec: { kind: "question", title: "提问不进审批托盘" } },
    ],
  });
  const sNas = normalizeServerSummary({
    conversations: [{ key: "c_nas", channel: "web", cwd: "/nas", activeAt: 450 }],
    personalBots: [{ id: "b2", name: "巡检", mainConvKey: "bot:2", defaultConvKey: "bot:2" }],
    botChannels: [],
    pending: [
      { id: "p1", convKey: "c_nas", createdAt: 300, spec: { kind: "approval", title: "同名 ID 不同服不冲突" } },
    ],
  });

  const { bots, channels } = mergeBotsAndChannels([
    { server: home, summary: sHome },
    { server: nas, summary: sNas },
  ]);
  assert.equal(bots.length, 2);
  assert.equal(channels.length, 1);
  assert.equal(bots[0].asking, true);
  assert.equal(bots[0].busy, true);

  const approvals = mergePendingApprovals([
    { server: home, summary: sHome },
    { server: nas, summary: sNas },
  ]);
  assert.deepEqual(approvals.map((a: any) => a.uid), ["nas1:p1", "home:p1"]);

  const hits = mergeSearchResults([
    {
      server: home,
      results: [
        { conv: { key: "h_title", activeAt: 900 }, snippet: "" },
        { conv: { key: "h_body", activeAt: 200 }, snippet: "命中片段" },
      ],
    },
    {
      server: nas,
      results: [{ conv: { key: "n_body", activeAt: 500 }, snippet: "NAS 命中" }],
    },
  ]);
  assert.deepEqual(hits.map((h: any) => `${h.server.id}:${h.conv.key}`), ["nas1:n_body", "home:h_body", "home:h_title"]);
});

test("applySavedOrder 与 reorderSavedIds 支持「全部」侧栏自定义拖动排序并保留隐藏项", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  const sorted = applySavedOrder(items, ["c", "a"], (x: any) => x.id);
  assert.deepEqual(sorted.map((x: any) => x.id), ["c", "a", "b", "d"]);

  // 把 d 拖到 a 之前，并保留当前未显示的离线项 offline_x
  const next = reorderSavedIds(["c", "a", "b", "d"], ["c", "a", "offline_x"], "d", "a", false);
  assert.deepEqual(next, ["c", "d", "a", "b", "offline_x"]);

  // 把 c 拖到 b 之后
  const afterB = reorderSavedIds(["c", "d", "a", "b"], next, "c", "b", true);
  assert.deepEqual(afterB, ["d", "a", "b", "c", "offline_x"]);
});

test("并行窗口的审批、忙碌和未读归入 Bot，不进入跨服最近与项目", () => {
  const summary = normalizeServerSummary({
    conversations: [
      { key: "main", botId: "b", channel: "web", cwd: "/project" },
      { key: "t", botId: "b", botRole: "thread", channel: "web", cwd: "/project", activeAt: 12, busy: true, resultAt: 10 },
    ],
    personalBots: [{ id: "b", mainConvKey: "main", defaultConvKey: "main", threads: [{ key: "t" }] }],
    pending: [{ id: "p", convKey: "t", spec: { kind: "approval", title: "执行" } }],
  });
  const entries = [{ server: home, summary }];
  const { bots } = mergeBotsAndChannels(entries);
  assert.ok(bots[0].busy && bots[0].asking && bots[0].unread);
  assert.equal(bots[0].latestAt, 12);
  assert.deepEqual(mergeRecentConversations(entries), []);
  assert.deepEqual(mergeProjectDirs(entries), []);
});
