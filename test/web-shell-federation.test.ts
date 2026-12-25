import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error 前端模块没有类型声明
import { applySavedOrder, createFederation, latestLandingTargetOfSummary, mergeBotsAndChannels, mergePendingApprovals, mergeProjectDirs, mergeRecentConversations, mergeSearchResults, normalizeServerSummary, pickBotEntryConvKey, pickChannelEntryTopicId, pickImEntryConv, pickLatestFederatedTarget, reorderSavedIds } from "../web/lib/shell-federation.js";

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

test("latestLandingTargetOfSummary 兼容普通会话、Bot 并行窗口、群组话题，优先运行中并排除内部/归档会话", () => {
  const summary = normalizeServerSummary({
    conversations: [
      { key: "web:1", channel: "web", activeAt: 100 },
      { key: "bot:internal", botId: "b1", botRole: "delegation", channel: "web", activeAt: 999, busy: true },
      { key: "bot:arch-thread", botId: "b1", botRole: "thread", botThreadArchivedAt: 50, channel: "web", activeAt: 950 },
      { key: "bot:t1", botId: "b1", botRole: "thread", channel: "web", activeAt: 300 },
    ],
    personalBots: [
      { id: "b1", name: "莫斯", mainConvKey: "bot:main", defaultConvKey: "bot:main", threads: [{ key: "bot:t1" }] },
    ],
    botChannels: [
      {
        id: "ch_1",
        name: "开发群",
        createdAt: 50,
        updatedAt: 500,
        mainState: { busy: false, lastMessageAt: 200 },
        topics: [
          { id: "topic_a", lastMessageAt: 450, busy: false },
          { id: "topic_arch", lastMessageAt: 999, archivedAt: 10, busy: true },
        ],
      },
    ],
  });
  const idlePick = latestLandingTargetOfSummary(summary);
  assert.deepEqual(idlePick, {
    target: { kind: "channel", channelId: "ch_1", topicId: "topic_a" },
    activeAt: 450,
    busy: false,
  });

  // 当某个 Bot 并行窗口正在运行时，优先命中该运行中窗口
  const busySummary = normalizeServerSummary({
    conversations: [
      { key: "web:1", channel: "web", activeAt: 800 },
      { key: "bot:t1", botId: "b1", botRole: "thread", channel: "web", activeAt: 300, busy: true },
    ],
    personalBots: [
      { id: "b1", name: "莫斯", mainConvKey: "bot:main", defaultConvKey: "bot:main", threads: [{ key: "bot:t1" }] },
    ],
    botChannels: [],
  });
  assert.deepEqual(latestLandingTargetOfSummary(busySummary), {
    target: { kind: "open", key: "bot:t1" },
    activeAt: 300,
    busy: true,
  });
});

test("pickLatestFederatedTarget 跨服按活跃时间定位，忽略过期/离线缓存并支持 preferServerId 打平", () => {
  const sHome = normalizeServerSummary({
    conversations: [{ key: "h1", channel: "web", activeAt: 200 }],
    pending: [],
  });
  const sNas = normalizeServerSummary({
    conversations: [{ key: "n1", channel: "web", activeAt: 500 }],
    pending: [],
  });
  const sStale = normalizeServerSummary({
    conversations: [{ key: "stale1", channel: "web", activeAt: 9999, busy: true }],
    pending: [],
  });

  // 远端更新时，即使 preferServerId 是 home，也命中远端最新会话
  const pickedRemote = pickLatestFederatedTarget(
    [
      { server: home, summary: sHome, fresh: true },
      { server: nas, summary: sNas, fresh: true },
      { server: { id: "offline", name: "Offline" }, summary: sStale, fresh: false },
    ],
    { preferServerId: "home" },
  );
  assert.equal(pickedRemote?.server.id, "nas1");
  assert.deepEqual(pickedRemote?.target, { kind: "open", key: "n1" });
  assert.equal(pickedRemote?.activeAt, 500);

  // 时间戳打平时，优先保留 preferServerId（上次舞台）
  const sTie = normalizeServerSummary({
    conversations: [{ key: "n_tie", channel: "web", activeAt: 200 }],
    pending: [],
  });
  const pickedTie = pickLatestFederatedTarget(
    [
      { server: home, summary: sHome, fresh: true },
      { server: nas, summary: sTie, fresh: true },
    ],
    { preferServerId: "nas1" },
  );
  assert.equal(pickedTie?.server.id, "nas1");
  assert.deepEqual(pickedTie?.target, { kind: "open", key: "n_tie" });

  // 主服为空会话时，自动落到远端有会话的服务器
  const sEmpty = normalizeServerSummary({ conversations: [], botChannels: [], pending: [] });
  const pickedFromEmptyHome = pickLatestFederatedTarget(
    [
      { server: home, summary: sEmpty, fresh: true },
      { server: nas, summary: sNas, fresh: true },
    ],
    { preferServerId: "home" },
  );
  assert.equal(pickedFromEmptyHome?.server.id, "nas1");
});

test("createFederation.waitForFresh 在远端全部返回后立即结束，并在超慢远端时受 timeoutMs 上限保护", async (t) => {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const relays: any[] = [];
  const fakeDoc = {
    hidden: false,
    createElement: (tag: string) => {
      const el: any = {
        tagName: tag.toUpperCase(),
        hidden: false,
        src: "",
        removed: false,
        remove() { this.removed = true; },
        contentWindow: {
          postMessage(msg: any) {
            el.sent.push(msg);
            if (el.onPost) el.onPost(msg);
          },
        },
        sent: [] as any[],
      };
      return el;
    },
    body: {
      append(el: any) {
        relays.push(el);
      },
    },
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDoc });
  t.after(() => {
    if (!prevDoc) Reflect.deleteProperty(globalThis, "document");
    else Object.defineProperty(globalThis, "document", prevDoc);
  });

  const servers = [
    { id: "home", name: "Home" },
    { id: "fast", name: "Fast", url: "https://fast.example.test" },
    { id: "slow", name: "Slow", url: "https://slow.example.test" },
  ];
  const fed = createFederation({
    getServers: () => servers,
    getHomeId: () => "home",
    getGuestFrame: () => null,
    canFrame: () => true,
    getOwnerId: () => null,
    onChange: () => {},
    onServerState: () => {},
  });
  t.after(() => fed.reset());

  fed.setActive(true, { defer: true });
  // 触发 waitForFresh：fast 很快响应，slow 一直挂起
  const waitPromise = fed.waitForFresh(120);
  const fastEl = relays.find((r) => r.src.startsWith("https://fast.example.test"));
  assert.ok(fastEl, "应立即创建 fast relay");
  fastEl.onPost = (msg: any) => {
    if (msg.t === "fed-req") {
      fed.onMessage({
        source: fastEl.contentWindow,
        origin: "https://fast.example.test",
        data: {
          ns: "agent-loft",
          t: "fed-res",
          reqId: msg.reqId,
          ok: true,
          status: 200,
          data: { conversations: [{ key: "f1", channel: "web", activeAt: 888 }], pending: [] },
        },
      });
    }
  };
  fed.onMessage({
    source: fastEl.contentWindow,
    origin: "https://fast.example.test",
    data: { ns: "agent-loft", t: "ready", relay: true, fed: true },
  });

  const t0 = Date.now();
  await waitPromise;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 600, `超时上限应生效，实际耗时 ${elapsed}ms`);
  assert.equal(fed.getState("fast").status, "ready");
  assert.equal(fed.getState("fast").stale, false);
  assert.equal(fed.getState("fast").summary.conversations[0].key, "f1");
  assert.notEqual(fed.getState("slow").status, "ready");
});

test("pickBotEntryConvKey 打开多窗口 Bot 时优先待处理/运行中/最后活跃窗口，已在该 Bot 内则保持当前窗口", () => {
  const bot = {
    id: "b1",
    defaultConvKey: "bot:main",
    threads: [
      { key: "bot:t1", activeAt: 200, createdAt: 100, busy: false, pending: 0 },
      { key: "bot:t2", activeAt: 400, createdAt: 300, busy: false, pending: 0 },
    ],
  };
  const convs = new Map([
    ["bot:main", { key: "bot:main", activeAt: 150, busy: false }],
    ["bot:t1", { key: "bot:t1", activeAt: 200, busy: false }],
    ["bot:t2", { key: "bot:t2", activeAt: 400, busy: false }],
  ]);

  // 全部空闲：打开最后活跃的任务窗口 t2
  assert.equal(pickBotEntryConvKey(bot, { convs }), "bot:t2");

  // t1 正在进行：优先打开 t1
  convs.set("bot:t1", { key: "bot:t1", activeAt: 200, busy: true });
  assert.equal(pickBotEntryConvKey(bot, { convs }), "bot:t1");

  // 主会话有待审批：待处理优先于运行中
  assert.equal(pickBotEntryConvKey(bot, { convs, askKeys: new Set(["bot:main"]) }), "bot:main");

  // 当前已停留在 t2 时，点击侧栏不切走
  assert.equal(pickBotEntryConvKey(bot, { convs, currentKey: "bot:t2" }), "bot:t2");

  // 时间戳相同（如连续新建空窗口）：选最后一个并行窗口
  const freshBot = {
    id: "b2",
    defaultConvKey: "bot:m",
    threads: [
      { key: "bot:a", activeAt: 500, createdAt: 500 },
      { key: "bot:b", activeAt: 500, createdAt: 500 },
    ],
  };
  assert.equal(pickBotEntryConvKey(freshBot, { convs: new Map([["bot:m", { key: "bot:m", activeAt: 500 }]]) }), "bot:b");
});

test("pickChannelEntryTopicId 打开多话题群组时优先待处理/运行中/最后活跃话题，兼容无话题与已停留保护", () => {
  assert.equal(pickChannelEntryTopicId({ id: "ch_single", topics: [] }), null);

  const ch = {
    id: "ch_1",
    createdAt: 100,
    updatedAt: 900,
    mainState: { busy: false, pendingCount: 0, lastMessageAt: 200 },
    topics: [
      { id: "topic_1", busy: false, pendingCount: 0, lastMessageAt: 350, createdAt: 250 },
      { id: "topic_2", busy: false, pendingCount: 0, lastMessageAt: 600, createdAt: 500 },
      { id: "topic_arch", archivedAt: 10, busy: true, pendingCount: 1, lastMessageAt: 9999 },
    ],
  };

  // 全部空闲：打开最后活跃的 topic_2（忽略已归档的 topic_arch）
  assert.equal(pickChannelEntryTopicId(ch), "topic_2");

  // topic_1 正在运行：优先打开 topic_1
  ch.topics[0]!.busy = true;
  assert.equal(pickChannelEntryTopicId(ch), "topic_1");

  // 主频道有待审批：优先回到主频道 (null)
  ch.mainState.pendingCount = 1;
  assert.equal(pickChannelEntryTopicId(ch), null);

  // 当前已停留在 topic_2 时，保持 topic_2 不变
  assert.equal(pickChannelEntryTopicId(ch, { currentChannelId: "ch_1", currentTopicId: "topic_2" }), "topic_2");
});

test("createFederation.refreshAll 对已打开但久未推送的 Guest 仍执行兜底校准，避免远端群组卡在 loading", async (t) => {
  let clock = 1000;
  let guestBootstrapCount = 0;
  const guestWin = {
    postMessage(msg: any) {
      if (msg.t === "fed-req" && msg.action === "bootstrap") {
        guestBootstrapCount++;
        fed.onMessage({
          source: guestWin,
          origin: "https://nas.example.test",
          data: {
            ns: "agent-loft",
            t: "fed-res",
            reqId: msg.reqId,
            ok: true,
            status: 200,
            data: { conversations: [], botChannels: [{ id: "ch_1", name: "开发群", busy: false }], pending: [] },
          },
        });
      }
    },
  };
  const servers = [
    { id: "home", name: "Home" },
    { id: "nas1", name: "NAS", url: "https://nas.example.test" },
  ];
  const fed = createFederation({
    getServers: () => servers,
    getHomeId: () => "home",
    getGuestFrame: (id: string) => (id === "nas1" ? { ready: true, iframe: { contentWindow: guestWin } } : null),
    canFrame: () => true,
    getOwnerId: () => null,
    onChange: () => {},
    onServerState: () => {},
    now: () => clock,
  });
  t.after(() => fed.reset());

  // 刚收到 Guest 推送 busy=true，5 秒内轮询不重复拉取
  fed.updateSummary("nas1", { conversations: [], botChannels: [{ id: "ch_1", name: "开发群", busy: true }], pending: [] });
  assert.equal(fed.getState("nas1").summary.botChannels[0].busy, true);
  clock += 5000;
  await fed.refreshAll();
  assert.equal(guestBootstrapCount, 0);

  // 超过一轮轮询间隔（20s）未再收到推送，兜底通过 Guest 拉取并清除 busy=true
  clock += 20000;
  await fed.refreshAll();
  assert.equal(guestBootstrapCount, 1);
  assert.equal(fed.getState("nas1").summary.botChannels[0].busy, false);
});

test("pickImEntryConv 打开飞书/微信直开条目时按 已停留 > 待处理 > 运行中 > 最近活跃 选会话", () => {
  const convs = [
    { key: "feishu:b1:c1", activeAt: 300, busy: false },
    { key: "feishu:b1:c2", activeAt: 200, busy: true },
    { key: "feishu:b1:c3", activeAt: 100, busy: false },
    { key: "feishu:b1:hidden", activeAt: 999, hidden: true },
  ];
  // 1) 无待处理时优先运行中
  assert.equal(pickImEntryConv(convs)?.key, "feishu:b1:c2");
  // 2) 有待处理时优先待处理
  assert.equal(pickImEntryConv(convs, { askKeys: new Set(["feishu:b1:c3"]) })?.key, "feishu:b1:c3");
  // 3) 已停留在该 IM 条目下某条历史会话时保持不动
  assert.equal(pickImEntryConv(convs, { askKeys: new Set(["feishu:b1:c3"]), currentKey: "feishu:b1:c1" })?.key, "feishu:b1:c1");
  // 4) 均空闲且无待处理时取最近活跃（忽略 hidden）
  assert.equal(pickImEntryConv([convs[0], convs[2], convs[3]])?.key, "feishu:b1:c1");
  // 5) 空列表返回 null
  assert.equal(pickImEntryConv([]), null);
});
