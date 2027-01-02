// 多服务器「全部」融合模式的数据聚合与轻量通道（无后端代理，直连各台实例）：
//   - 已加载完整工作台的服务器：直接经由 Guest iframe 的 postMessage 实时推送摘要并执行查询/审批；
//   - 尚未打开工作台的服务器：复用轻量 /?loft-relay=1 通道按需拉取 /api/bootstrap 摘要、目录分页、搜索与审批；
//   - 所有融合列表（Bot/群组、最近会话、平铺项目目录、待处理审批、跨服搜索结果）均由纯函数归并，便于单测。

const NS = "agent-loft";
const REQ_TIMEOUT_MS = 12000;
const RELAY_READY_MS = 8000;
const POLL_MS = 20000;
const FRESH_MS = 5000;
const FED_CACHE_KEY = "aim.fedCache.v1";
const FED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function compactSummaryForCache(summary) {
  if (!summary?.ok) return null;
  return {
    user: summary.user ? { id: summary.user.id, name: summary.user.name, role: summary.user.role } : null,
    workspaceRoot: summary.workspaceRoot ?? "",
    conversations: (summary.conversations ?? []).slice(0, 40),
    dirs: (summary.dirs ?? []).slice(0, 40),
    personalBots: (summary.personalBots ?? []).slice(0, 30),
    botChannels: (summary.botChannels ?? []).slice(0, 30),
    feishuBots: (summary.feishuBots ?? []).slice(0, 20),
    resultReads: summary.resultReads ?? {},
    quotaEnabled: summary.quotaEnabled !== false,
    remote: summary.remote ?? null,
    pending: [],
  };
}

function readFedCache(ownerId) {
  if (!ownerId || typeof localStorage === "undefined") return null;
  try {
    const raw = JSON.parse(localStorage.getItem(FED_CACHE_KEY) || "null");
    if (!raw || raw.owner !== ownerId || !raw.entries || typeof raw.entries !== "object") return null;
    return raw.entries;
  } catch {
    return null;
  }
}

function writeFedCache(ownerId, entries) {
  if (!ownerId || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(FED_CACHE_KEY, JSON.stringify({ owner: ownerId, at: Date.now(), entries }));
  } catch {
    // 忽略配额限制
  }
}

function clearFedCache() {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(FED_CACHE_KEY);
  } catch {
    // 忽略
  }
}

/** 规范化任意一台服务器的 bootstrap / Guest 摘要数据为统一结构 */
export function normalizeServerSummary(raw, prev = null) {
  if (!raw || typeof raw !== "object") return prev;
  const convMap = new Map();
  if (prev?.conversations) {
    for (const c of prev.conversations) convMap.set(c.key, c);
  }
  if (Array.isArray(raw.conversations)) {
    // 整份快照覆盖，避免已删除/隐藏会话残留；但保留之前按目录分页拉过的额外会话
    const fresh = new Map(raw.conversations.filter((c) => c && !c.hidden).map((c) => [c.key, c]));
    if (prev?.dirConvs) {
      for (const list of prev.dirConvs.values()) {
        for (const c of list) {
          if (!fresh.has(c.key) && !c.hidden) fresh.set(c.key, c);
        }
      }
    }
    convMap.clear();
    for (const [k, v] of fresh) convMap.set(k, v);
  }
  const dirMap = new Map();
  const rawDirs = raw.dirs ?? raw.sidebar?.dirs ?? [];
  for (const d of rawDirs) {
    if (d && typeof d.dir === "string") dirMap.set(d.dir, Number(d.at) || 0);
  }
  for (const c of convMap.values()) {
    if (c.channel === "web" && !c.botId) {
      const dir = c.worktree?.projectCwd ?? c.cwd ?? "";
      if (dir) dirMap.set(dir, Math.max(dirMap.get(dir) ?? 0, c.activeAt ?? 0));
    }
  }
  const pending = Array.isArray(raw.pending) ? raw.pending.filter((ix) => ix && !ix.settled) : [];
  const personalBots = Array.isArray(raw.personalBots) ? raw.personalBots.filter((b) => !b.archivedAt) : [];
  const botChannels = Array.isArray(raw.botChannels) ? raw.botChannels.filter((c) => !c.archivedAt) : [];
  const feishuBots = Array.isArray(raw.bots) ? raw.bots : Array.isArray(raw.feishuBots) ? raw.feishuBots : [];
  const resultReads = raw.resultReads && typeof raw.resultReads === "object" ? raw.resultReads : {};
  const agents = Array.isArray(raw.agents) ? raw.agents : prev?.agents ?? [];
  const experts = Array.isArray(raw.experts) ? raw.experts : prev?.experts ?? [];
  const dirs = [...dirMap.entries()].map(([dir, at]) => ({ dir, at })).sort((a, b) => b.at - a.at);
  return {
    ok: true,
    updatedAt: Date.now(),
    user: raw.user ?? prev?.user ?? null,
    workspaceRoot: raw.workspaceRoot ?? prev?.workspaceRoot ?? "",
    agents,
    experts,
    conversations: [...convMap.values()],
    dirs,
    dirConvs: prev?.dirConvs ?? new Map(),
    personalBots,
    botChannels,
    feishuBots,
    pending,
    resultReads,
    quotaEnabled: raw.quotaEnabled !== undefined ? raw.quotaEnabled !== false : prev?.quotaEnabled ?? true,
    remote: raw.remote ?? prev?.remote ?? null,
    activeTarget: raw.activeTarget ?? prev?.activeTarget ?? null,
  };
}

/** 融合多台服务器的「最近」Web 会话（排除 Bot 会话与隐藏会话），按最近活跃时间倒序 */
export function mergeRecentConversations(serverEntries, { onlyActive = false } = {}) {
  const out = [];
  for (const { server, summary } of serverEntries) {
    if (!summary?.ok) continue;
    const askKeys = new Set(summary.pending.map((i) => i.convKey));
    const reads = summary.resultReads ?? {};
    for (const c of summary.conversations) {
      if (!c || c.hidden || c.channel !== "web" || c.botId) continue;
      const asking = askKeys.has(c.key);
      const busy = !!c.busy;
      const unread = (c.resultAt ?? 0) > (reads[c.key] ?? 0);
      if (onlyActive && !asking && !busy && !unread) continue;
      out.push({ server, conv: c, asking, busy, unread });
    }
  }
  out.sort((a, b) => (b.conv.activeAt ?? 0) - (a.conv.activeAt ?? 0) || (a.conv.key < b.conv.key ? 1 : -1));
  return out;
}

/** 融合多台服务器的项目目录（平铺），附带所属服务器与合并活跃时间 */
export function mergeProjectDirs(serverEntries) {
  const out = [];
  for (const { server, summary } of serverEntries) {
    if (!summary?.ok) continue;
    const askKeys = new Set(summary.pending.map((i) => i.convKey));
    const byDir = new Map();
    for (const c of summary.conversations) {
      if (!c || c.hidden || c.channel !== "web" || c.botId) continue;
      const dir = c.worktree?.projectCwd ?? c.cwd ?? "";
      if (!dir) continue;
      if (!byDir.has(dir)) byDir.set(dir, []);
      byDir.get(dir).push(c);
    }
    for (const { dir, at } of summary.dirs) {
      const convs = (byDir.get(dir) ?? []).sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));
      const latestAt = Math.max(at, convs[0]?.activeAt ?? 0);
      const asking = convs.some((c) => askKeys.has(c.key));
      const busy = convs.some((c) => c.busy);
      out.push({
        id: `${server.id}:${dir}`,
        server,
        dir,
        at: latestAt,
        convs,
        asking,
        busy,
      });
    }
  }
  out.sort((a, b) => b.at - a.at || a.dir.localeCompare(b.dir));
  return out;
}

/** 融合多台服务器的 Bot 与群组 */
export function mergeBotsAndChannels(serverEntries) {
  const bots = [];
  const channels = [];
  for (const { server, summary } of serverEntries) {
    if (!summary?.ok) continue;
    const convByKey = new Map(summary.conversations.map((c) => [c.key, c]));
    const askKeys = new Set(summary.pending.map((i) => i.convKey));
    const reads = summary.resultReads ?? {};
    for (const bot of summary.personalBots) {
      const keys = [bot.mainConvKey, bot.sharedConvKey, bot.dmConvKey, ...(bot.threads ?? []).map((t) => t.key)].filter(Boolean);
      const activeConv = convByKey.get(bot.defaultConvKey);
      const latestAt = Math.max(0, ...keys.map((k) => convByKey.get(k)?.activeAt ?? 0));
      const asking = keys.some((k) => askKeys.has(k));
      const busy = keys.some((k) => convByKey.get(k)?.busy);
      const unread = keys.some((k) => (convByKey.get(k)?.resultAt ?? 0) > (reads[k] ?? 0));
      bots.push({ id: `bot:${server.id}:${bot.id}`, server, bot, keys, activeConv, latestAt, asking, busy, unread, convByKey, askKeys, reads });
    }
    for (const ch of summary.botChannels) {
      const latestAt = Math.max(ch.lastMessage?.createdAt ?? 0, ch.updatedAt ?? 0, ch.createdAt ?? 0);
      channels.push({ id: `ch:${server.id}:${ch.id}`, server, channel: ch, latestAt });
    }
  }
  return { bots, channels };
}

/** 融合多台服务器的待授权审批项 */
export function mergePendingApprovals(serverEntries) {
  const out = [];
  for (const { server, summary } of serverEntries) {
    if (!summary?.ok) continue;
    const convByKey = new Map(summary.conversations.map((c) => [c.key, c]));
    const channelById = new Map(summary.botChannels.map((ch) => [ch.id, ch]));
    for (const ix of summary.pending) {
      if (!ix || ix.settled || ix.spec?.kind !== "approval") continue;
      out.push({
        uid: `${server.id}:${ix.id}`,
        server,
        ix,
        conv: convByKey.get(ix.convKey) ?? null,
        channelById,
      });
    }
  }
  out.sort((a, b) => (b.ix.createdAt ?? 0) - (a.ix.createdAt ?? 0));
  return out;
}

/** 后台/内部派生的 Bot 会话角色（侧栏不可见，绝不作为默认打开的最后会话） */
const INTERNAL_BOT_ROLES = new Set(["delegation", "analysis", "channel"]);

/** 从单台服务器的规范化摘要中选出默认落点：优先运行中（busy）的最新会话/群组，否则按最近活跃时间。 */
export function latestLandingTargetOfSummary(summary) {
  if (!summary?.ok) return null;
  let latest = null;
  let running = null;
  const consider = (target, activeAt, busy) => {
    const at = Number(activeAt) || 0;
    const item = { target, activeAt: at, busy: !!busy };
    if (!latest || item.activeAt > latest.activeAt) latest = item;
    if (item.busy && (!running || item.activeAt > running.activeAt)) running = item;
  };
  const visibleBotKeys = new Set();
  for (const pb of summary.personalBots ?? []) {
    if (!pb || pb.archivedAt) continue;
    if (pb.mainConvKey) visibleBotKeys.add(pb.mainConvKey);
    if (pb.sharedConvKey) visibleBotKeys.add(pb.sharedConvKey);
    if (pb.dmConvKey) visibleBotKeys.add(pb.dmConvKey);
    for (const t of pb.threads ?? []) if (t?.key) visibleBotKeys.add(t.key);
  }
  for (const conv of summary.conversations ?? []) {
    if (!conv || conv.hidden || conv.botThreadArchivedAt) continue;
    if (conv.botId) {
      if (INTERNAL_BOT_ROLES.has(conv.botRole)) continue;
      if (!visibleBotKeys.has(conv.key)) continue;
    }
    consider({ kind: "open", key: conv.key }, conv.activeAt ?? 0, conv.busy);
  }
  for (const ch of summary.botChannels ?? []) {
    if (!ch || ch.archivedAt) continue;
    const topics = Array.isArray(ch.topics) ? ch.topics.filter((t) => t && !t.archivedAt) : [];
    const mainMsgAt = Math.max(ch.mainState?.lastMessageAt ?? 0, ch.lastMessage?.createdAt ?? 0);
    const mainAt = topics.length
      ? (mainMsgAt || ch.createdAt || ch.updatedAt || 0)
      : Math.max(mainMsgAt, ch.updatedAt ?? 0, ch.createdAt ?? 0);
    const mainBusy = ch.mainState ? !!ch.mainState.busy : !!ch.busy;
    consider({ kind: "channel", channelId: ch.id }, mainAt, mainBusy);
    for (const t of topics) {
      const tAt = Math.max(t.lastMessageAt ?? 0, t.updatedAt ?? 0, t.createdAt ?? 0);
      consider({ kind: "channel", channelId: ch.id, topicId: t.id }, tAt, t.busy);
    }
  }
  return running ?? latest;
}

/**
 * 跨多台服务器按活跃时间选出冷启动默认落点：
 * - 仅采信本次实时可达（fresh !== false 且 summary.ok）的服务器；
 * - 优先跨服运行中（busy）的最新会话/群组，否则选 activeAt 最大的；
 * - 同级别且时间戳打平时，优先保留 preferServerId（如上次舞台），保持确定性。
 */
export function pickLatestFederatedTarget(serverEntries, { preferServerId = null } = {}) {
  let best = null;
  for (const entry of serverEntries ?? []) {
    if (!entry?.server || entry.fresh === false || !entry.summary?.ok) continue;
    const cand = latestLandingTargetOfSummary(entry.summary);
    if (!cand) continue;
    const item = { server: entry.server, ...cand };
    if (!best) {
      best = item;
      continue;
    }
    if (item.busy !== best.busy) {
      if (item.busy) best = item;
      continue;
    }
    if (item.activeAt !== best.activeAt) {
      if (item.activeAt > best.activeAt) best = item;
      continue;
    }
    if (preferServerId && item.server.id === preferServerId && best.server.id !== preferServerId) {
      best = item;
    }
  }
  return best;
}

/**
 * 打开 Bot 时在「主会话 + 活跃并行窗口」中选出最合适的入口会话：
 * - 若当前已经停留在目标 Bot 的某个窗口中，保持当前窗口不变（避免移动端误触关闭抽屉时切走）；
 * - 否则按优先级：待处理/审批（pending） > 正在进行（busy） > 最近活跃（activeAt） > 最后创建的并行窗口。
 */
export function pickBotEntryConvKey(bot, { convs, askKeys, currentKey = null } = {}) {
  const primary = bot?.defaultConvKey ?? bot?.mainConvKey ?? null;
  if (!primary) return null;
  const threads = (bot?.threads ?? []).filter((t) => t?.key);
  if (!threads.length) return primary;
  const candidateKeys = [primary, ...threads.map((t) => t.key)];
  if (currentKey && candidateKeys.includes(currentKey)) return currentKey;

  const score = (key, thread, idx) => {
    const info = convs?.get?.(key);
    const pending = !!(askKeys?.has?.(key) || (thread && (thread.pending ?? 0) > 0));
    const busy = !!(info ? info.busy : thread?.busy);
    const activeAt = Math.max(Number(info?.activeAt) || 0, Number(thread?.activeAt) || 0, Number(thread?.createdAt) || 0);
    return { key, pending, busy, activeAt, idx };
  };

  let best = score(primary, null, 0);
  for (let i = 0; i < threads.length; i++) {
    const cand = score(threads[i].key, threads[i], i + 1);
    if (cand.pending !== best.pending) {
      if (cand.pending) best = cand;
    } else if (cand.busy !== best.busy) {
      if (cand.busy) best = cand;
    } else if (cand.activeAt !== best.activeAt) {
      if (cand.activeAt > best.activeAt) best = cand;
    } else if (cand.idx > best.idx) {
      best = cand;
    }
  }
  return best.key;
}

/**
 * 打开群组时在「主频道 + 活跃并行话题」中选出最合适的入口 topicId（null 表示主频道）：
 * - 若当前已经停留在目标群组的主频道或某个活跃话题中，保持当前话题不变；
 * - 否则按优先级：待处理/审批（pendingCount） > 正在进行（busy） > 最近活跃（lastMessageAt/updatedAt/createdAt） > 最后创建的话题。
 */
export function pickChannelEntryTopicId(ch, { currentChannelId = null, currentTopicId = null } = {}) {
  if (!ch) return null;
  const topics = Array.isArray(ch.topics) ? ch.topics.filter((t) => t && !t.archivedAt && t.id) : [];
  if (!topics.length) return null;
  if (currentChannelId === ch.id && (currentTopicId === null || topics.some((t) => t.id === currentTopicId))) {
    return currentTopicId;
  }

  const mainMsgAt = Math.max(ch.mainState?.lastMessageAt ?? 0, ch.lastMessage?.createdAt ?? 0);
  let best = {
    topicId: null,
    pending: (ch.mainState?.pendingCount ?? 0) > 0,
    busy: ch.mainState ? !!ch.mainState.busy : !!ch.busy,
    activeAt: mainMsgAt || Number(ch.createdAt) || Number(ch.updatedAt) || 0,
    idx: 0,
  };

  for (let i = 0; i < topics.length; i++) {
    const t = topics[i];
    const cand = {
      topicId: t.id,
      pending: (t.pendingCount ?? 0) > 0,
      busy: !!t.busy,
      activeAt: Math.max(Number(t.lastMessageAt) || 0, Number(t.updatedAt) || 0, Number(t.createdAt) || 0),
      idx: i + 1,
    };
    if (cand.pending !== best.pending) {
      if (cand.pending) best = cand;
    } else if (cand.busy !== best.busy) {
      if (cand.busy) best = cand;
    } else if (cand.activeAt !== best.activeAt) {
      if (cand.activeAt > best.activeAt) best = cand;
    } else if (cand.idx > best.idx) {
      best = cand;
    }
  }
  return best.topicId;
}

/**
 * 打开飞书机器人或微信条目时选择最合适的会话：
 * 已停留在该 IM 条目下则保持不变；否则按 待处理 > 运行中 > 最近活跃 选取。
 */
export function pickImEntryConv(convs, { askKeys = null, currentKey = null } = {}) {
  const list = Array.isArray(convs) ? convs.filter((c) => c && !c.hidden) : [];
  if (!list.length) return null;
  if (currentKey) {
    const stayed = list.find((c) => c.key === currentKey);
    if (stayed) return stayed;
  }
  const hasAsk = (key) => (askKeys instanceof Set ? askKeys.has(key) : false);
  let best = list[0];
  let bestAsk = hasAsk(best.key);
  let bestBusy = !!best.busy;
  let bestAt = best.activeAt ?? 0;
  for (let i = 1; i < list.length; i++) {
    const c = list[i];
    const ask = hasAsk(c.key);
    const busy = !!c.busy;
    const at = c.activeAt ?? 0;
    if (ask !== bestAsk) {
      if (ask) { best = c; bestAsk = ask; bestBusy = busy; bestAt = at; }
    } else if (busy !== bestBusy) {
      if (busy) { best = c; bestAsk = ask; bestBusy = busy; bestAt = at; }
    } else if (at > bestAt) {
      best = c; bestAsk = ask; bestBusy = busy; bestAt = at;
    }
  }
  return best;
}

/** 融合跨服搜索结果（按匹配来源和活跃时间排序） */
export function mergeSearchResults(perServerResults) {
  const out = [];
  for (const { server, results } of perServerResults) {
    for (const hit of results ?? []) {
      if (!hit?.conv) continue;
      out.push({ server, conv: hit.conv, snippet: hit.snippet ?? "" });
    }
  }
  out.sort((a, b) => {
    const aHas = a.snippet ? 1 : 0;
    const bHas = b.snippet ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
    return (b.conv.activeAt ?? 0) - (a.conv.activeAt ?? 0);
  });
  return out;
}

/**
 * 创建跨服联邦协调器（在 Host 侧运行）：
 * - 管理每个远端服务器的摘要缓存、状态（loading/ready/auth/down/stale）；
 * - 优先复用已打开的完整 Guest iframe，未打开时使用超轻量 /?loft-relay=1 通道；
 * - 汇总待处理与运行中数量，并通知外部重新渲染融合侧栏与跨服审批托盘。
 */
export function createFederation({
  getServers,
  getHomeId,
  getGuestFrame,
  canFrame,
  getOwnerId,
  onChange,
  onServerState,
  now = () => Date.now(),
}) {
  /** serverId -> { status: "idle"|"loading"|"ready"|"auth"|"down"|"legacy", summary, error?, updatedAt, stale } */
  const store = new Map();
  /** serverId -> { url, iframe, ready, fedSupported, queue, timer } */
  const relays = new Map();
  /** reqId -> { resolve, timer, serverId } */
  const inflight = new Map();
  /** serverId -> Promise<boolean>（在途 bootstrap 去重，避免启动时重复轰炸远端） */
  const refreshInflight = new Map();
  let reqSeq = 0;
  let active = false;
  let pollTimer = 0;
  let deferTimer = 0;
  let hydratedFor = null;

  function stateOf(id) {
    let st = store.get(id);
    if (!st) {
      st = { status: "idle", summary: null, error: null, updatedAt: 0, stale: false };
      store.set(id, st);
    }
    return st;
  }

  function persistCache() {
    const owner = getOwnerId?.();
    if (!owner) return;
    const entries = {};
    for (const server of getServers()) {
      if (server.id === getHomeId()) continue;
      const st = store.get(server.id);
      if (st?.summary?.ok) {
        const compact = compactSummaryForCache(st.summary);
        if (compact) entries[server.url] = { at: st.updatedAt || Date.now(), summary: compact };
      }
    }
    writeFedCache(owner, entries);
  }

  function hydrateFromCache() {
    const owner = getOwnerId?.();
    if (!owner) return false;
    if (hydratedFor && hydratedFor !== owner) {
      store.clear();
      clearFedCache();
    }
    hydratedFor = owner;
    const cached = readFedCache(owner);
    if (!cached) return false;
    const now = Date.now();
    let changed = false;
    for (const server of getServers()) {
      if (server.id === getHomeId() || !server.url) continue;
      const st = stateOf(server.id);
      if (st.summary) continue;
      const hit = cached[server.url];
      if (!hit?.summary || now - (hit.at ?? 0) > FED_CACHE_TTL_MS) continue;
      st.status = "ready";
      st.error = null;
      st.stale = true;
      st.updatedAt = 0;
      st.summary = normalizeServerSummary(hit.summary);
      changed = true;
    }
    if (changed) onChange?.();
    return changed;
  }

  function countsOf(summary) {
    if (!summary?.ok) return { pending: 0, busy: 0 };
    const pending = summary.pending.length;
    const convBusy = summary.conversations.filter((c) => c.busy).length;
    const chBusy = summary.botChannels.filter((c) => c.busy).length;
    return { pending, busy: Math.max(convBusy, chBusy) };
  }

  function updateSummary(serverId, raw) {
    const st = stateOf(serverId);
    st.status = "ready";
    st.error = null;
    st.stale = false;
    st.updatedAt = now();
    st.summary = normalizeServerSummary(raw, st.summary);
    const { pending, busy } = countsOf(st.summary);
    onServerState?.(serverId, { pending, busy, state: "ready" });
    persistCache();
    onChange?.();
  }

  function dropRelay(serverId, { retryViaGuest = false } = {}) {
    const r = relays.get(serverId);
    if (!r) return;
    clearTimeout(r.timer);
    r.iframe.remove();
    relays.delete(serverId);
    const reason = retryViaGuest
      ? { ok: false, status: 0, retryViaGuest: true, error: "已切换到完整页面" }
      : { ok: false, status: 0, error: "连接已关闭" };
    for (const item of r.queue.splice(0)) item.fail(reason);
    for (const [reqId, req] of inflight) {
      if (req.serverId === serverId) {
        clearTimeout(req.timer);
        inflight.delete(reqId);
        req.resolve(reason);
      }
    }
  }

  function ensureRelay(server) {
    const existing = relays.get(server.id);
    if (existing && existing.url === server.url) return existing;
    if (existing) dropRelay(server.id);
    if (!canFrame(server.url)) {
      const st = stateOf(server.id);
      st.status = "down";
      st.error = "需要刷新页面以加载新服务器";
      return null;
    }
    const iframe = document.createElement("iframe");
    iframe.hidden = true;
    iframe.title = `联邦摘要 · ${server.name}`;
    iframe.src = `${server.url}/?loft-relay=1`;
    const r = { serverId: server.id, url: server.url, iframe, ready: false, fedSupported: false, queue: [], timer: 0 };
    r.timer = setTimeout(() => {
      if (r.ready) return;
      const st = stateOf(server.id);
      if (st.status !== "ready") {
        st.status = "down";
        st.error = "服务器无响应或尚未授权嵌入";
        onChange?.();
      }
      for (const item of r.queue.splice(0)) item.fail({ ok: false, status: 0, error: "连接超时" });
    }, RELAY_READY_MS);
    relays.set(server.id, r);
    document.body.append(iframe);
    return r;
  }

  function sendViaTarget(targetWindow, targetOrigin, serverId, action, payload) {
    return new Promise((resolve) => {
      const reqId = `fed_${++reqSeq}`;
      const timer = setTimeout(() => {
        inflight.delete(reqId);
        resolve({ ok: false, status: 0, error: "请求超时" });
      }, REQ_TIMEOUT_MS);
      inflight.set(reqId, { resolve, timer, serverId });
      targetWindow.postMessage({ ns: NS, t: "fed-req", reqId, action, ...payload }, targetOrigin);
    });
  }

  async function request(serverId, action, payload = {}) {
    const server = getServers().find((s) => s.id === serverId);
    if (!server || serverId === getHomeId()) return { ok: false, status: 400, error: "无效服务器" };

    // 1. 优先复用已经打开的完整 Guest iframe（支持实时推送，零额外连接）
    const guest = getGuestFrame(serverId);
    if (guest?.ready && guest.iframe?.contentWindow) {
      return sendViaTarget(guest.iframe.contentWindow, server.url, serverId, action, payload);
    }

    // 2. 未打开完整工作台时，走轻量 relay.js 通道
    const r = ensureRelay(server);
    if (!r) return { ok: false, status: 0, error: "需刷新页面后连接" };
    if (r.ready) {
      if (!r.fedSupported) return { ok: false, status: 501, legacy: true, error: "远端版本较旧" };
      return sendViaTarget(r.iframe.contentWindow, r.url, serverId, action, payload);
    }
    return new Promise((resolve) => {
      r.queue.push({
        run: () => {
          if (!r.fedSupported) return resolve({ ok: false, status: 501, legacy: true, error: "远端版本较旧" });
          void sendViaTarget(r.iframe.contentWindow, r.url, serverId, action, payload).then(resolve);
        },
        fail: resolve,
      });
    });
  }

  async function refreshServer(serverId, { force = false } = {}) {
    const existing = refreshInflight.get(serverId);
    if (existing) return existing;
    const st = stateOf(serverId);
    if (!force && st.status === "ready" && !st.stale && now() - st.updatedAt < FRESH_MS) {
      return true;
    }
    const job = (async () => {
      if (st.status === "idle") {
        st.status = "loading";
        onChange?.();
      }
      let res = await request(serverId, "bootstrap", { recent: 15 });
      if (res.retryViaGuest && getGuestFrame(serverId)?.ready) {
        res = await request(serverId, "bootstrap", { recent: 15 });
      }
      if (res.ok && res.data) {
        updateSummary(serverId, res.data);
        return true;
      }
      if (res.authRequired || res.status === 401) {
        st.status = "auth";
        st.error = "需要登录";
        st.stale = false;
        st.summary = null;
      } else if (res.legacy) {
        st.status = "legacy";
        st.error = "版本较旧，点击打开完整页面";
        st.stale = false;
      } else if (st.status !== "ready" || st.stale) {
        st.status = "down";
        st.error = res.error || "连不上";
      }
      onChange?.();
      return false;
    })().finally(() => {
      if (refreshInflight.get(serverId) === job) refreshInflight.delete(serverId);
    });
    refreshInflight.set(serverId, job);
    return job;
  }

  async function refreshAll({ force = false } = {}) {
    clearTimeout(deferTimer);
    deferTimer = 0;
    hydrateFromCache();
    const homeId = getHomeId();
    const remotes = getServers().filter((s) => s.id !== homeId);
    // 清理已移除服务器的状态与 relay
    const validIds = new Set(getServers().map((s) => s.id));
    for (const id of [...store.keys()]) {
      if (!validIds.has(id)) {
        store.delete(id);
        dropRelay(id);
      }
    }
    await Promise.all(remotes.map((s) => {
      const guest = getGuestFrame(s.id);
      const st = stateOf(s.id);
      // Guest 在后台 iframe 中可能被浏览器节流或运行旧版前端：超过一轮轮询间隔未收到主动推送时，仍通过 Guest 拉取兜底校准
      const guestFresh = !!guest?.ready && st.summary && !st.stale && now() - st.updatedAt < POLL_MS - 1000;
      if (!force && guestFresh) return Promise.resolve();
      return refreshServer(s.id, { force: force || (!!guest?.ready && !st.stale) });
    }));
  }

  async function loadDirPage(serverId, dir, limit = 10) {
    const res = await request(serverId, "page", { scope: "dir", dir, limit: String(limit) });
    if (!res.ok || !Array.isArray(res.data?.conversations)) return null;
    const st = stateOf(serverId);
    if (st.summary) {
      st.summary.dirConvs.set(dir, res.data.conversations);
      const map = new Map(st.summary.conversations.map((c) => [c.key, c]));
      for (const c of res.data.conversations) {
        if (!c.hidden) map.set(c.key, c);
      }
      st.summary.conversations = [...map.values()];
      onChange?.();
    }
    return res.data;
  }

  async function loadImPage(serverId, params) {
    const res = await request(serverId, "page", params);
    if (!res.ok || !Array.isArray(res.data?.conversations)) return null;
    const st = stateOf(serverId);
    if (st.summary) {
      const map = new Map(st.summary.conversations.map((c) => [c.key, c]));
      for (const c of res.data.conversations) {
        if (!c.hidden) map.set(c.key, c);
      }
      st.summary.conversations = [...map.values()];
      onChange?.();
    }
    return res.data;
  }

  async function searchRemote(serverId, q, expert) {
    const res = await request(serverId, "search", { q, ...(expert ? { expert } : {}) });
    return res.ok && Array.isArray(res.data?.results) ? res.data.results : [];
  }

  async function fetchQuota(serverId, opts = {}) {
    return request(serverId, "quota", opts?.force ? { force: true } : {});
  }

  async function fetchMetrics(serverId) {
    return request(serverId, "metrics");
  }

  async function settleInteraction(serverId, id, body) {
    const res = await request(serverId, "ix-op", { id, body });
    if (res.ok) {
      const st = stateOf(serverId);
      if (st.summary) {
        st.summary.pending = st.summary.pending.filter((ix) => ix.id !== id);
        const { pending, busy } = countsOf(st.summary);
        onServerState?.(serverId, { pending, busy, state: "ready" });
        onChange?.();
      }
    }
    return res;
  }

  async function settleInteractionBatch(serverId, ids, decision) {
    const res = await request(serverId, "ix-batch", { body: { op: "decide-batch", ids, decision } });
    if (res.ok) {
      const drop = new Set(ids);
      const st = stateOf(serverId);
      if (st.summary) {
        st.summary.pending = st.summary.pending.filter((ix) => !drop.has(ix.id));
        const { pending, busy } = countsOf(st.summary);
        onServerState?.(serverId, { pending, busy, state: "ready" });
        onChange?.();
      }
      return res;
    }
    // 兼容尚未升级的远端服务器：404 / unsupported action 时退回逐条调用
    if (res.status === 404 || res.error === "unsupported action") {
      let last = { ok: true };
      for (const id of ids) {
        last = await settleInteraction(serverId, id, { op: "decide", decision });
      }
      return last;
    }
    return res;
  }

  function onMessage(event) {
    const m = event.data;
    if (!m || typeof m !== "object" || m.ns !== NS) return false;

    if (m.t === "fed-res" && typeof m.reqId === "string") {
      const req = inflight.get(m.reqId);
      if (!req) return false;
      const server = getServers().find((s) => s.id === req.serverId);
      if (!server || event.origin !== server.url) return false;
      clearTimeout(req.timer);
      inflight.delete(m.reqId);
      req.resolve(m);
      return true;
    }

    // 匹配隐藏 relay iframe 的 ready 握手
    for (const r of relays.values()) {
      if (event.source !== r.iframe.contentWindow) continue;
      if (event.origin !== r.url) return true;
      if (m.t === "ready") {
        clearTimeout(r.timer);
        r.ready = true;
        r.fedSupported = m.fed === true;
        for (const item of r.queue.splice(0)) item.run();
      }
      return true;
    }
    return false;
  }

  function setActive(on, { defer = false } = {}) {
    const wasActive = active;
    active = !!on;
    clearTimeout(deferTimer);
    deferTimer = 0;
    if (active) {
      hydrateFromCache();
      if (!wasActive) {
        clearInterval(pollTimer);
        pollTimer = setInterval(() => {
          if (!document.hidden && active) void refreshAll();
        }, POLL_MS);
      }
      if (defer) {
        deferTimer = setTimeout(() => {
          deferTimer = 0;
          if (active) void refreshAll();
        }, 1200);
      } else {
        void refreshAll();
      }
    } else {
      clearInterval(pollTimer);
      pollTimer = 0;
      for (const id of [...relays.keys()]) dropRelay(id);
    }
  }

  async function waitForFresh(timeoutMs = 1200) {
    if (!active) return;
    const remotes = getServers().filter((s) => s.id !== getHomeId());
    if (!remotes.length) return;
    const job = refreshAll({ force: false });
    if (timeoutMs <= 0) return;
    let timer = 0;
    await Promise.race([
      job.catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }

  function onGuestReady(serverId) {
    // 完整 Guest iframe 就绪后释放同服务器的轻量 relay，避免重复连接；在途 bootstrap 自动改走 Guest 重试
    dropRelay(serverId, { retryViaGuest: true });
  }

  function reset() {
    setActive(false);
    refreshInflight.clear();
    store.clear();
    hydratedFor = null;
    clearFedCache();
  }

  return {
    getState: (id) => stateOf(id),
    updateSummary,
    refreshServer,
    refreshAll,
    waitForFresh,
    loadDirPage,
    loadImPage,
    searchRemote,
    fetchQuota,
    fetchMetrics,
    settleInteraction,
    settleInteractionBatch,
    onMessage,
    setActive,
    onGuestReady,
    reset,
  };
}

/**
 * 按已保存顺序排列条目，未出现在 savedOrder 中的新条目保持原有相对顺序接在末尾。
 * @template T
 * @param {T[]} items
 * @param {string[] | undefined | null} savedOrder
 * @param {(item: T) => string} getId
 * @returns {T[]}
 */
export function applySavedOrder(items, savedOrder, getId) {
  if (!Array.isArray(savedOrder) || !savedOrder.length || items.length <= 1) return items;
  const rank = new Map(savedOrder.map((id, idx) => [id, idx]));
  return items
    .map((item, idx) => ({ item, idx, r: rank.get(getId(item)) }))
    .sort((a, b) => {
      const ar = a.r ?? Number.MAX_SAFE_INTEGER;
      const br = b.r ?? Number.MAX_SAFE_INTEGER;
      return ar !== br ? ar - br : a.idx - b.idx;
    })
    .map((x) => x.item);
}

/**
 * 拖动排序计算新顺序：将 fromId 移到 targetId 前/后（targetId 为 null 时置顶），保留当前未显示条目的顺序。
 * @param {string[]} visible
 * @param {string[]} saved
 * @param {string} fromId
 * @param {string | null} targetId
 * @param {boolean} after
 * @returns {string[] | null}
 */
export function reorderSavedIds(visible, saved, fromId, targetId, after = false) {
  if (!fromId || fromId === targetId || !visible.includes(fromId)) return null;
  const list = visible.filter((id) => id !== fromId);
  const idx = targetId === null ? 0 : list.indexOf(targetId);
  if (idx < 0) return null;
  list.splice(idx + (after ? 1 : 0), 0, fromId);
  const displayed = new Set(visible);
  return [...list, ...(Array.isArray(saved) ? saved.filter((id) => !displayed.has(id)) : [])];
}
