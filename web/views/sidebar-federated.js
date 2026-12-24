// 多服务器「全部」融合侧栏（方案 C：联邦侧栏 + 隔离舞台）
// - 顶部仅在存在未登录/离线/旧版服务器时展示紧凑状态胶囊（全部在线时零噪音）；
// - Bot 与群组跨服统一展示，附紧凑来源服务器标签；
// - 「最近」跨服按活跃时间合并，支持一键筛选「待处理/运行中/未读」；
// - 项目目录按用户偏好跨服平铺，同行显示来源标签与 + 新建入口，展开时按需分页拉取。

import { h, icon, ICON } from "../lib/dom.js";
import {
  activeStageServer,
  getFederationState,
  HOME,
  loadRemoteDirPage,
  loadRemoteImPage,
  openForAuth,
  refreshFederation,
  SH,
  switchStage,
} from "../lib/shell.js";
import {
  applySavedOrder,
  mergeBotsAndChannels,
  mergePendingApprovals,
  mergeProjectDirs,
  mergeRecentConversations,
  normalizeServerSummary,
  pickBotEntryConvKey,
  pickChannelEntryTopicId,
  reorderSavedIds,
} from "../lib/shell-federation.js";
import { baseName } from "./topbar.js";
import { renderBotAvatar } from "./bots.js";
import { renderChannelBadge, renderChannelBotStack } from "./channels.js";
import { expertIcon } from "./experts.js";

const FED_SIDE_KEY = "aim.fedSide";
const RECENT_LIMIT = 10;
const DIR_LIMIT = 8;
const MORE_STEP = 12;

/** 拖动排序进行中时暂停重绘，避免被拖 DOM 节点被替换 */
let fedDrag = null;
export function isFederatedDragging() {
  return !!fedDrag;
}

const fedState = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(FED_SIDE_KEY) || "{}");
    const botItemOrders = saved.botItemOrders && typeof saved.botItemOrders === "object" && !Array.isArray(saved.botItemOrders)
      ? Object.fromEntries(
          Object.entries(saved.botItemOrders).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.filter((x) => typeof x === "string")]),
        )
      : {};
    const projectDirOrders = saved.projectDirOrders && typeof saved.projectDirOrders === "object" && !Array.isArray(saved.projectDirOrders)
      ? Object.fromEntries(
          Object.entries(saved.projectDirOrders).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.filter((x) => typeof x === "string")]),
        )
      : {};
    return {
      botsFolded: !!saved.botsFolded,
      foldedBotServers: new Set(Array.isArray(saved.foldedBotServers) ? saved.foldedBotServers : []),
      botGroupOrder: Array.isArray(saved.botGroupOrder) ? saved.botGroupOrder.filter((x) => typeof x === "string") : [],
      botItemOrders,
      foldedProjectServers: new Set(Array.isArray(saved.foldedProjectServers) ? saved.foldedProjectServers : []),
      projectGroupOrder: Array.isArray(saved.projectGroupOrder) ? saved.projectGroupOrder.filter((x) => typeof x === "string") : [],
      projectDirOrders,
      groupOrder: Array.isArray(saved.groupOrder) ? saved.groupOrder.filter((x) => typeof x === "string") : [],
      recentFolded: !!saved.recentFolded,
      onlyActive: !!saved.onlyActive,
      openDirs: new Set(Array.isArray(saved.openDirs) ? saved.openDirs : []),
      openIm: new Set(Array.isArray(saved.openIm) ? saved.openIm : []),
      recentShow: RECENT_LIMIT,
      dirShow: new Map(),
      dirLoading: new Set(),
      dirLoaded: new Set(),
      imShow: new Map(),
      imLoading: new Set(),
      imLoaded: new Set(),
    };
  } catch {
    return {
      botsFolded: false,
      foldedBotServers: new Set(),
      botGroupOrder: [],
      botItemOrders: {},
      foldedProjectServers: new Set(),
      projectGroupOrder: [],
      projectDirOrders: {},
      groupOrder: [],
      recentFolded: false,
      onlyActive: false,
      openDirs: new Set(),
      openIm: new Set(),
      recentShow: RECENT_LIMIT,
      dirShow: new Map(),
      dirLoading: new Set(),
      dirLoaded: new Set(),
      imShow: new Map(),
      imLoading: new Set(),
      imLoaded: new Set(),
    };
  }
})();

function saveFedState() {
  try {
    localStorage.setItem(
      FED_SIDE_KEY,
      JSON.stringify({
        botsFolded: fedState.botsFolded,
        foldedBotServers: [...fedState.foldedBotServers],
        botGroupOrder: fedState.botGroupOrder,
        botItemOrders: fedState.botItemOrders,
        foldedProjectServers: [...fedState.foldedProjectServers],
        projectGroupOrder: fedState.projectGroupOrder,
        projectDirOrders: fedState.projectDirOrders,
        groupOrder: fedState.groupOrder,
        recentFolded: fedState.recentFolded,
        onlyActive: fedState.onlyActive,
        openDirs: [...fedState.openDirs],
        openIm: [...fedState.openIm],
      }),
    );
  } catch {
    // 忽略存储配额错误
  }
}

function fedDragAttrs(scope, id, onMove, onDragEnd) {
  const clearDrop = (root) => {
    root?.querySelectorAll(".drop-before, .drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
  };
  const isAfter = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2;
  };
  return {
    draggable: "true",
    ondragstart: (e) => {
      fedDrag = { scope, id };
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", id);
      e.currentTarget.classList.add("dragging");
    },
    ondragend: (e) => {
      e.currentTarget.classList.remove("dragging");
      clearDrop(e.currentTarget.parentElement);
      fedDrag = null;
      onDragEnd?.();
    },
    ondragover: (e) => {
      if (fedDrag?.scope !== scope) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const after = isAfter(e);
      if (!e.currentTarget.classList.contains(after ? "drop-after" : "drop-before")) {
        clearDrop(e.currentTarget.parentElement);
        if (fedDrag.id !== id) e.currentTarget.classList.add(after ? "drop-after" : "drop-before");
      }
    },
    ondragleave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove("drop-before", "drop-after");
    },
    ondrop: (e) => {
      if (fedDrag?.scope !== scope) return;
      e.preventDefault();
      const from = fedDrag.id;
      const after = isAfter(e);
      fedDrag = null;
      clearDrop(e.currentTarget.parentElement);
      if (from !== id) onMove(from, id, after);
      else onDragEnd?.();
    },
  };
}

/** 构造所有服务器的规范化摘要数组（本机实时 + 远端联邦缓存） */
export function collectFederatedEntries(localRaw) {
  const out = [];
  for (const server of SH.servers) {
    if (server.id === HOME) {
      out.push({ server, status: "ready", summary: normalizeServerSummary(localRaw) });
    } else {
      const st = getFederationState(server.id);
      out.push({ server, status: st.status, error: st.error, summary: st.summary });
    }
  }
  return out;
}

/** 汇总跨服所有待授权审批（供 approval-tray 使用） */
export function collectFederatedApprovals(localRaw) {
  return mergePendingApprovals(collectFederatedEntries(localRaw));
}

function serverTag(server) {
  return h("span", { class: "srv-tag", title: server.name }, server.name);
}

function convTitleOf(c) {
  if (!c) return "新对话";
  if (c.title) return c.title;
  if (c.channel === "feishu") return `飞书会话 ${c.key.split(":")[2]?.slice(-6) ?? ""}`;
  if (c.channel === "weixin") return "微信";
  return "新对话";
}

function statusIndicator({ asking, busy, unread }) {
  if (asking) return h("span", { class: "dot ask", title: "等你处理" });
  if (busy) return h("span", { class: "conv-spin", title: "进行中" });
  if (unread) return h("span", { class: "dot unread", role: "img", "aria-label": "有未读回复", title: "有未读回复" });
  return null;
}

function caretEl(folded) {
  return h("span", { class: `caret${folded ? " folded" : ""}`, html: ICON.caret });
}

function isTargetActive(server, summary, targetKind, targetId) {
  if (activeStageServer() !== server.id) return false;
  const active = summary?.activeTarget;
  if (!active) return false;
  if (targetKind === "channel") return active.kind === "channel" && active.channelId === targetId;
  return active.kind === "conv" && active.key === targetId;
}

/**
 * 渲染「全部」融合模式下的完整侧栏列表节点。
 * 返回 { nodes, totalPending } 交由 sidebar.js 的 paintList 绘制。
 */
export function renderFederatedSidebar({
  localSummary,
  closeSide,
  openLocalConv,
  openLocalChannel,
  newLocalDraft,
  loadLocalDir,
  loadLocalIm,
  rerender,
}) {
  const entries = collectFederatedEntries(localSummary);
  const nodes = [];

  const openConvOn = (server, key) => {
    closeSide();
    if (server.id === HOME) {
      switchStage(HOME);
      void openLocalConv(key);
    } else {
      switchStage(server.id, { kind: "open", key });
    }
  };

  const openChannelOn = (server, channelId, topicId = null) => {
    closeSide();
    if (server.id === HOME) {
      switchStage(HOME);
      void openLocalChannel(channelId, topicId);
    } else {
      switchStage(server.id, { kind: "channel", channelId, ...(topicId ? { topicId } : {}) });
    }
  };

  const newChatInDir = (server, dir) => {
    closeSide();
    if (server.id === HOME) {
      switchStage(HOME);
      void newLocalDraft(dir);
    } else {
      switchStage(server.id, { kind: "new", cwd: dir });
    }
  };

  // 1. 仅在有远端异常（未登录 / 离线 / 旧版本）时显示紧凑状态胶囊；离线态同时提供「登录/授权」与「重试」
  const abnormal = entries.filter((e) => e.server.id !== HOME && e.status !== "ready" && e.status !== "idle");
  if (abnormal.length) {
    nodes.push(
      h(
        "div",
        { class: "fed-status-bar", role: "status", "aria-label": "远端服务器状态" },
        abnormal.map((e) => {
          const isAuth = e.status === "auth";
          const isLoading = e.status === "loading";
          const isLegacy = e.status === "legacy";
          const label = e.server.icon ? `${e.server.icon} ${e.server.name}` : e.server.name;
          if (e.status === "down") {
            return h(
              "div",
              { class: "fed-pill is-down", title: `${e.server.name}：${e.error || "连接异常，可点击授权登录或重试"}` },
              h("span", { class: "fed-pill-dot", "aria-hidden": "true" }),
              h("span", { class: "fed-pill-name" }, label),
              h(
                "button",
                {
                  class: "fed-pill-btn primary",
                  title: `打开 ${e.server.name} 完成登录或授权`,
                  onclick: () => openForAuth(e.server),
                },
                "授权",
              ),
              h(
                "button",
                {
                  class: "fed-pill-btn",
                  title: `重新连接 ${e.server.name}`,
                  onclick: () => void refreshFederation(e.server.id),
                },
                "重试",
              ),
            );
          }
          const actionText = isAuth ? "登录" : isLegacy ? "打开" : "连接中";
          return h(
            "button",
            {
              class: `fed-pill${isAuth ? " is-auth" : ""}`,
              title: `${e.server.name}：${e.error || actionText}`,
              onclick: () => {
                if (isAuth || isLegacy) {
                  closeSide();
                  switchStage(e.server.id);
                }
              },
            },
            h("span", { class: "fed-pill-dot", "aria-hidden": "true" }),
            h("span", { class: "fed-pill-name" }, label),
            h("span", { class: "fed-pill-act" }, actionText),
          );
        }),
      ),
    );
  }

  // 2. 「Bot 与群组」按服务器分开显示，支持拖动排序 Bot 分类及分类内的 Bot/群组
  const { bots, channels } = mergeBotsAndChannels(entries);
  const summaryByServer = new Map(entries.map((e) => [e.server.id, e.summary]));
  const botServerEntries = applySavedOrder(
    entries.filter(({ server }) => bots.some((b) => b.server.id === server.id) || channels.some((c) => c.server.id === server.id)),
    fedState.botGroupOrder,
    (e) => e.server.id,
  );
  const visibleBotServerIds = botServerEntries.map((e) => e.server.id);
  const moveBotServerGroup = (fromId, targetId, after) => {
    const next = reorderSavedIds(visibleBotServerIds, fedState.botGroupOrder, fromId, targetId, after);
    if (!next) return;
    fedState.botGroupOrder = next;
    saveFedState();
    rerender();
  };

  for (const { server } of botServerEntries) {
    const srvBots = bots.filter((b) => b.server.id === server.id);
    const srvChannels = channels.filter((c) => c.server.id === server.id);

    const folded = fedState.foldedBotServers.has(server.id);
    const anyBotAsk = srvBots.some((b) => b.asking) || srvChannels.some((c) => (c.channel.pendingCount ?? 0) > 0);
    const anyBotBusy = srvBots.some((b) => b.busy) || srvChannels.some((c) => c.channel.busy);
    const anyBotUnread = srvBots.some((b) => b.unread) || srvChannels.some((c) => c.channel.unread || (c.channel.unreadCount ?? 0) > 0);
    const summary = summaryByServer.get(server.id);

    nodes.push(
      h(
        "div",
        {
          class: "proj-row bot-group-row",
          "data-bot-group": server.id,
          ...fedDragAttrs("bot-group", server.id, moveBotServerGroup, rerender),
        },
        h(
          "button",
          {
            class: "conv-item proj",
            title: `Bot 与群组 · ${server.name}（可拖动排序）`,
            "aria-expanded": String(!folded),
            onclick: () => {
              if (fedState.foldedBotServers.has(server.id)) fedState.foldedBotServers.delete(server.id);
              else fedState.foldedBotServers.add(server.id);
              saveFedState();
              rerender();
            },
          },
          h("span", { class: "title" }, "Bot"),
          serverTag(server),
          caretEl(folded),
          folded ? statusIndicator({ asking: anyBotAsk, busy: anyBotBusy, unread: anyBotUnread }) : null,
        ),
      ),
    );

    if (folded) continue;

    const rawCombined = [
      ...srvBots.map((item) => ({ id: `bot:${item.bot.id}`, kind: "bot", at: item.latestAt, item })),
      ...srvChannels.map((item) => ({ id: `channel:${item.channel.id}`, kind: "channel", at: item.latestAt, item })),
    ].sort((a, b) => b.at - a.at);
    const savedBotItems = fedState.botItemOrders[server.id] ?? [];
    const combined = applySavedOrder(rawCombined, savedBotItems, (x) => x.id);
    const visibleItemIds = combined.map((x) => x.id);
    const moveBotItem = (fromId, targetId, after) => {
      const next = reorderSavedIds(visibleItemIds, savedBotItems, fromId, targetId, after);
      if (!next) return;
      fedState.botItemOrders[server.id] = next;
      saveFedState();
      rerender();
    };

    for (const entry of combined) {
      if (entry.kind === "bot") {
        const { bot, asking, busy, unread, convByKey, askKeys, reads } = entry.item;
        const primaryKey = bot.defaultConvKey;
        const active = isTargetActive(server, summary, "conv", primaryKey) ||
          bot.threads?.some((t) => isTargetActive(server, summary, "conv", t.key));
        const expertInfo = bot.expert ?? {
          id: bot.expertId || bot.agent || "claude",
          engine: bot.agent ?? "claude",
          name: bot.agent || bot.expertId || "智能体",
        };
        const dmRow = bot.isShared && bot.dmConvKey
          ? (() => {
              const dmActive = isTargetActive(server, summary, "conv", bot.dmConvKey);
              const dmConv = convByKey.get(bot.dmConvKey);
              const dmStatus = statusIndicator({
                asking: askKeys.has(bot.dmConvKey),
                busy: !!dmConv?.busy,
                unread: !!(dmConv && (dmConv.resultAt ?? 0) > (reads[bot.dmConvKey] ?? 0)),
              });
              return h(
                "button",
                {
                  class: `conv-item sub bot-sub-row${dmActive ? " active" : ""}`,
                  title: `${bot.name}（私聊） · ${server.name}`,
                  onclick: () => openConvOn(server, bot.dmConvKey),
                },
                h("span", { class: "title" }, "私聊"),
                dmStatus,
              );
            })()
          : null;
        const activeTarget = activeStageServer() === server.id ? summary?.activeTarget : null;
        const entryKey = pickBotEntryConvKey(bot, {
          convs: convByKey,
          askKeys,
          currentKey: activeTarget?.kind === "conv" ? activeTarget.key : null,
        });
        nodes.push(
          h(
            "div",
            {
              "data-bot-item": entry.id,
              ...fedDragAttrs(`bot-item:${server.id}`, entry.id, moveBotItem, rerender),
            },
            h(
              "button",
              {
                class: `conv-item sub bot-conv-item${active ? " active" : ""}`,
                title: `${bot.name} · ${server.name}${bot.description ? `\n${bot.description}` : ""}`,
                onclick: () => entryKey && openConvOn(server, entryKey),
              },
              renderBotAvatar(bot, "side"),
              h("span", { class: "title" }, bot.name, bot.description ? h("span", { class: "bot-item-desc" }, bot.description) : null),
              h("span", { class: "expert-mark", title: `智能体：${expertInfo.name || bot.agent || ""}` }, expertIcon(expertInfo, "expert-mark-icon")),
              bot.openRequestCount > 0 ? h("span", { class: "bot-badge-count", title: `${bot.openRequestCount} 条待处理请求` }, String(bot.openRequestCount)) : null,
              bot.unavailable ? h("span", { class: "badge warn", title: bot.unavailable }, "不可用") : null,
              statusIndicator({ asking, busy, unread }),
            ),
            dmRow,
          ),
        );
      } else {
        const { channel: ch } = entry.item;
        const active = isTargetActive(server, summary, "channel", ch.id);
        const activeTarget = activeStageServer() === server.id ? summary?.activeTarget : null;
        const entryTopicId = pickChannelEntryTopicId(ch, {
          currentChannelId: activeTarget?.kind === "channel" ? activeTarget.channelId : null,
          currentTopicId: activeTarget?.kind === "channel" ? (activeTarget.topicId ?? null) : null,
        });
        nodes.push(
          h(
            "div",
            {
              "data-bot-item": entry.id,
              ...fedDragAttrs(`bot-item:${server.id}`, entry.id, moveBotItem, rerender),
            },
            h(
              "button",
              {
                class: `conv-item sub ch-side-item${active ? " active" : ""}`,
                "data-channel-id": ch.id,
                title: `#${ch.name} · ${server.name}${ch.title ? `\n${ch.title}` : ""}`,
                onclick: () => openChannelOn(server, ch.id, entryTopicId),
              },
              renderChannelBadge(ch, "side"),
              h("span", { class: "title" }, ch.name, ch.title ? h("span", { class: "bot-item-desc" }, ch.title) : null),
              renderChannelBotStack(ch.bots),
              ch.pendingCount > 0
                ? h("span", { class: "ch-side-meta" }, h("span", { class: "dot ask", title: `${ch.pendingCount} 项待处理授权` }))
                : ch.busy
                  ? h("span", { class: "ch-side-meta" }, h("span", { class: "conv-spin", title: "成员运行中" }))
                  : ch.unreadCount > 0 && !active
                    ? h("span", { class: "ch-side-meta" }, h("span", { class: "ch-unread-pill" }, String(ch.unreadCount > 99 ? "99+" : ch.unreadCount)))
                    : ch.unread && !active
                      ? h("span", { class: "ch-side-meta" }, statusIndicator({ asking: false, busy: false, unread: true }))
                      : null,
            ),
          ),
        );
      }
    }
  }

  // 3. 统一「最近」跨服时间线（附紧凑活跃筛选芯片）
  const allRecent = mergeRecentConversations(entries, { onlyActive: false });
  const activeCount = allRecent.filter((r) => r.asking || r.busy || r.unread).length;
  const shownRecent = fedState.onlyActive ? allRecent.filter((r) => r.asking || r.busy || r.unread) : allRecent;

  nodes.push(
    h(
      "div",
      { class: "proj-row recent-row" },
      h(
        "button",
        {
          class: "conv-item proj",
          "aria-expanded": String(!fedState.recentFolded),
          onclick: () => {
            fedState.recentFolded = !fedState.recentFolded;
            saveFedState();
            rerender();
          },
        },
        h("span", { class: "title" }, "最近"),
        caretEl(fedState.recentFolded),
        fedState.recentFolded
          ? statusIndicator({
              asking: allRecent.some((r) => r.asking),
              busy: allRecent.some((r) => r.busy),
              unread: allRecent.some((r) => r.unread),
            })
          : null,
      ),
      activeCount > 0 || fedState.onlyActive
        ? h(
            "button",
            {
              class: `fed-filter-chip${fedState.onlyActive ? " on" : ""}`,
              title: fedState.onlyActive ? "显示全部最近会话" : "仅看待处理、运行中或未读",
              "aria-pressed": String(fedState.onlyActive),
              onclick: (e) => {
                e.stopPropagation();
                fedState.onlyActive = !fedState.onlyActive;
                if (fedState.onlyActive) fedState.recentFolded = false;
                saveFedState();
                rerender();
              },
            },
            h("span", { class: "fed-filter-dot", "aria-hidden": "true" }),
            String(activeCount),
          )
        : null,
    ),
  );

  if (!fedState.recentFolded) {
    const slice = shownRecent.slice(0, fedState.recentShow);
    for (const item of slice) {
      const { server, conv, asking, busy, unread } = item;
      const active = isTargetActive(server, summaryByServer.get(server.id), "conv", conv.key);
      nodes.push(
        h(
          "button",
          {
            class: `conv-item sub recent${active ? " active" : ""}`,
            "data-key": server.id === HOME ? conv.key : null,
            title: `${convTitleOf(conv)}\n${server.name} · ${conv.worktree?.projectCwd ?? conv.cwd ?? ""}`,
            onclick: () => openConvOn(server, conv.key),
          },
          conv.forkOf ? h("span", { class: "brand-icon lead fork-mark", html: ICON.fork }) : null,
          conv.worktree && !conv.forkOf ? h("span", { class: "brand-icon lead wt-mark", html: ICON.fork }) : null,
          h("span", { class: "title" }, convTitleOf(conv)),
          serverTag(server),
          conv.taskId || conv.tasks?.length ? h("span", { class: "brand-icon task-mark", title: "定时任务的对话", html: ICON.clock }) : null,
          statusIndicator({ asking, busy, unread }),
        ),
      );
    }
    if (!slice.length) {
      nodes.push(h("div", { class: "conv-empty sub" }, fedState.onlyActive ? "暂无待处理或运行中的会话" : "还没有会话"));
    }
    if (shownRecent.length > fedState.recentShow) {
      nodes.push(
        h(
          "div",
          { class: "sub-more recent-more" },
          h(
            "button",
            {
              class: "conv-more",
              onclick: () => {
                fedState.recentShow += MORE_STEP;
                rerender();
              },
            },
            "展开显示",
          ),
        ),
      );
    } else if (fedState.recentShow > RECENT_LIMIT && shownRecent.length > RECENT_LIMIT) {
      nodes.push(
        h(
          "div",
          { class: "sub-more recent-more" },
          h(
            "button",
            {
              class: "conv-more",
              onclick: () => {
                fedState.recentShow = RECENT_LIMIT;
                rerender();
              },
            },
            "收起",
          ),
        ),
      );
    }
  }

  // 4. 「项目」按服务器分类折叠展示（与 Bot 分类保持一致），项目行左侧不缩进，支持拖动排序服务器分类与分类内项目
  const rawDirs = mergeProjectDirs(entries);
  const projectServerEntries = applySavedOrder(
    entries.filter(({ server }) => rawDirs.some((d) => d.server.id === server.id)),
    fedState.projectGroupOrder,
    (e) => e.server.id,
  );
  const visibleProjectServerIds = projectServerEntries.map((e) => e.server.id);
  const moveProjectServerGroup = (fromId, targetId, after) => {
    const next = reorderSavedIds(visibleProjectServerIds, fedState.projectGroupOrder, fromId, targetId, after);
    if (!next) return;
    fedState.projectGroupOrder = next;
    saveFedState();
    rerender();
  };

  for (const { server } of projectServerEntries) {
    const srvDirsRaw = rawDirs.filter((d) => d.server.id === server.id);
    const savedSrvDirs = fedState.projectDirOrders[server.id] ?? fedState.groupOrder;
    const srvDirs = applySavedOrder(srvDirsRaw, savedSrvDirs, (d) => d.id);
    const visibleDirIds = srvDirs.map((d) => d.id);
    const moveServerDir = (fromId, targetId, after) => {
      const next = reorderSavedIds(visibleDirIds, fedState.projectDirOrders[server.id] ?? savedSrvDirs, fromId, targetId, after);
      if (!next) return;
      fedState.projectDirOrders[server.id] = next;
      saveFedState();
      rerender();
    };

    const folded = fedState.foldedProjectServers.has(server.id);
    const summary = summaryByServer.get(server.id);
    const reads = summary?.resultReads ?? {};
    const askKeys = new Set((summary?.pending ?? []).map((i) => i.convKey));
    const anyProjAsk = srvDirs.some((d) => d.asking);
    const anyProjBusy = srvDirs.some((d) => d.busy);
    const anyProjUnread = srvDirs.some((d) => d.convs.some((c) => (c.resultAt ?? 0) > (reads[c.key] ?? 0)));

    nodes.push(
      h(
        "div",
        {
          class: "proj-row proj-group-row",
          "data-proj-group": server.id,
          ...fedDragAttrs("proj-group", server.id, moveProjectServerGroup, rerender),
        },
        h(
          "button",
          {
            class: "conv-item proj",
            title: `项目 · ${server.name}（可拖动排序）`,
            "aria-expanded": String(!folded),
            onclick: () => {
              if (fedState.foldedProjectServers.has(server.id)) fedState.foldedProjectServers.delete(server.id);
              else fedState.foldedProjectServers.add(server.id);
              saveFedState();
              rerender();
            },
          },
          h("span", { class: "title" }, "项目"),
          serverTag(server),
          caretEl(folded),
          folded ? statusIndicator({ asking: anyProjAsk, busy: anyProjBusy, unread: anyProjUnread }) : null,
        ),
      ),
    );

    if (folded) continue;

    for (const item of srvDirs) {
      const { id, dir, convs, asking, busy } = item;
      const expanded = fedState.openDirs.has(id);

      nodes.push(
        h(
          "div",
          {
            class: "proj-row",
            "data-dir": dir,
            "data-group": id,
            ...fedDragAttrs(`proj-dir:${server.id}`, id, moveServerDir, rerender),
          },
          h(
            "button",
            {
              class: "conv-item proj",
              title: `${server.name}\n${dir}（可拖动排序）`,
              "aria-expanded": String(expanded),
              onclick: () => {
                if (fedState.openDirs.has(id)) {
                  fedState.openDirs.delete(id);
                } else {
                  fedState.openDirs.add(id);
                  const limit = fedState.dirShow.get(id) ?? DIR_LIMIT;
                  if (server.id === HOME) {
                    void loadLocalDir(dir, limit);
                  } else if (!fedState.dirLoaded.has(id) && !fedState.dirLoading.has(id)) {
                    fedState.dirLoading.add(id);
                    void loadRemoteDirPage(server.id, dir, limit).finally(() => {
                      fedState.dirLoading.delete(id);
                      fedState.dirLoaded.add(id);
                      rerender();
                    });
                  }
                }
                saveFedState();
                rerender();
              },
            },
            h("span", { class: "brand-icon proj-folder", "aria-hidden": "true", html: expanded ? ICON.folderOpen : ICON.folder }),
            h("span", { class: "title" }, baseName(dir) || dir),
            expanded ? null : statusIndicator({ asking, busy, unread: false }),
          ),
          h(
            "button",
            {
              class: "proj-new",
              title: `在 ${server.name} · ${baseName(dir) || dir} 中开新对话`,
              onclick: (e) => {
                e.stopPropagation();
                newChatInDir(server, dir);
              },
            },
            icon("plus"),
          ),
        ),
      );

      if (!expanded) continue;
      const show = fedState.dirShow.get(id) ?? DIR_LIMIT;
      const loading = fedState.dirLoading.has(id);
      for (const c of convs.slice(0, show)) {
        const active = isTargetActive(server, summary, "conv", c.key);
        nodes.push(
          h(
            "button",
            {
              class: `conv-item sub proj-child${active ? " active" : ""}`,
              "data-key": server.id === HOME ? c.key : null,
              title: `${convTitleOf(c)}\n${server.name} · ${dir}`,
              onclick: () => openConvOn(server, c.key),
            },
            c.forkOf ? h("span", { class: "brand-icon lead fork-mark", html: ICON.fork }) : null,
            c.worktree && !c.forkOf ? h("span", { class: "brand-icon lead wt-mark", html: ICON.fork }) : null,
            h("span", { class: "title" }, convTitleOf(c)),
            c.taskId || c.tasks?.length ? h("span", { class: "brand-icon task-mark", title: "定时任务的对话", html: ICON.clock }) : null,
            statusIndicator({
              asking: askKeys.has(c.key),
              busy: !!c.busy,
              unread: (c.resultAt ?? 0) > (reads[c.key] ?? 0),
            }),
          ),
        );
      }
      if (loading) {
        nodes.push(h("div", { class: "sub-more proj-child" }, h("button", { class: "conv-more", disabled: true }, "加载中…")));
      } else if (!convs.length) {
        nodes.push(h("div", { class: "conv-empty sub proj-child" }, "还没有会话"));
      } else if (convs.length > show) {
        nodes.push(
          h(
            "div",
            { class: "sub-more proj-child" },
            h(
              "button",
              {
                class: "conv-more",
                onclick: () => {
                  const next = show + MORE_STEP;
                  fedState.dirShow.set(id, next);
                  if (server.id === HOME) void loadLocalDir(dir, next);
                  else void loadRemoteDirPage(server.id, dir, next);
                  rerender();
                },
              },
              "展开显示",
            ),
          ),
        );
      } else if (show > DIR_LIMIT) {
        nodes.push(
          h(
            "div",
            { class: "sub-more proj-child" },
            h(
              "button",
              {
                class: "conv-more",
                onclick: () => {
                  fedState.dirShow.set(id, DIR_LIMIT);
                  rerender();
                },
              },
              "收起",
            ),
          ),
        );
      }
    }
  }

  // 5. 跨服 IM 分组：支持自由拖动排序（顺序持久化在 aim.fedSide）
  const rawImGroups = [];
  for (const { server, summary } of entries) {
    if (!summary?.ok) continue;
    const askKeys = new Set(summary.pending.map((i) => i.convKey));
    const reads = summary.resultReads ?? {};
    const feishuConvs = summary.conversations
      .filter((c) => !c.hidden && c.channel === "feishu")
      .sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));
    // 与单服 sidebar.js 保持一致：只展示当前已配置的飞书机器人（不再把已删除机器人的孤立历史会话复活成同名「飞书」幽灵分组）
    for (const bot of summary.feishuBots ?? []) {
      const convs = feishuConvs.filter((c) => c.channelId === bot.id);
      if (bot.enabled === false && convs.length === 0) continue;
      rawImGroups.push({
        id: `feishu:${server.id}:${bot.id}`,
        channel: "feishu",
        channelId: bot.id,
        name: bot.name || "飞书",
        server,
        summary,
        convs,
        askKeys,
        reads,
        at: convs[0]?.activeAt ?? 0,
      });
    }
    const weixinByUser = new Map();
    for (const c of summary.conversations.filter((c) => !c.hidden && c.channel === "weixin")) {
      if (!weixinByUser.has(c.channelId)) weixinByUser.set(c.channelId, []);
      weixinByUser.get(c.channelId).push(c);
    }
    for (const [user, convs] of weixinByUser) {
      convs.sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));
      rawImGroups.push({
        id: `weixin:${server.id}:${user}`,
        channel: "weixin",
        channelId: user,
        name: "微信",
        server,
        summary,
        convs,
        askKeys,
        reads,
        at: convs[0]?.activeAt ?? 0,
      });
    }
  }
  rawImGroups.sort((a, b) => b.at - a.at);

  const imGroups = applySavedOrder(rawImGroups, fedState.groupOrder, (g) => g.id);
  const visibleImIds = imGroups.map((g) => g.id);
  const moveImGroup = (fromId, targetId, after) => {
    const next = reorderSavedIds(visibleImIds, fedState.groupOrder, fromId, targetId, after);
    if (!next) return;
    fedState.groupOrder = next;
    saveFedState();
    rerender();
  };

  for (const g of imGroups) {
    const expanded = fedState.openIm.has(g.id);
    const label = g.channel === "feishu" ? "飞书" : "微信";
    const anyAsk = g.convs.some((c) => g.askKeys.has(c.key));
    const anyBusy = g.convs.some((c) => c.busy);
    const anyUnread = g.convs.some((c) => (c.resultAt ?? 0) > (g.reads[c.key] ?? 0));
    nodes.push(
      h(
        "div",
        {
          class: "proj-row bot-row",
          "data-group": g.id,
          ...fedDragAttrs("fed-im", g.id, moveImGroup, rerender),
        },
        h(
          "button",
          {
            class: "conv-item proj",
            title: `${label} · ${g.name} · ${g.server.name}（可拖动排序）`,
            "aria-expanded": String(expanded),
            onclick: () => {
              if (fedState.openIm.has(g.id)) {
                fedState.openIm.delete(g.id);
              } else {
                fedState.openIm.add(g.id);
                if (g.server.id === HOME) {
                  void loadLocalIm?.(g.channel, g.channelId, DIR_LIMIT);
                } else if (!fedState.imLoaded.has(g.id) && !fedState.imLoading.has(g.id)) {
                  fedState.imLoading.add(g.id);
                  const params = g.channel === "feishu"
                    ? { scope: "bot", bot: g.channelId, limit: String(DIR_LIMIT) }
                    : { scope: "weixin", user: g.channelId, limit: String(DIR_LIMIT) };
                  void loadRemoteImPage(g.server.id, params).finally(() => {
                    fedState.imLoading.delete(g.id);
                    fedState.imLoaded.add(g.id);
                    rerender();
                  });
                }
              }
              saveFedState();
              rerender();
            },
          },
          h("span", { class: "title" }, g.name),
          serverTag(g.server),
          caretEl(!expanded),
          expanded ? null : statusIndicator({ asking: anyAsk, busy: anyBusy, unread: anyUnread }),
        ),
        h(
          "span",
          { class: "bot-channel", title: label },
          h("span", { class: `brand-icon channel-mark ${g.channel}-mark`, html: ICON[g.channel], "aria-hidden": "true" }),
        ),
      ),
    );
    if (!expanded) continue;
    const imShow = fedState.imShow.get(g.id) ?? DIR_LIMIT;
    const loading = fedState.imLoading.has(g.id);
    for (const c of g.convs.slice(0, imShow)) {
      const active = isTargetActive(g.server, g.summary, "conv", c.key);
      nodes.push(
        h(
          "button",
          {
            class: `conv-item sub${active ? " active" : ""}`,
            "data-key": g.server.id === HOME ? c.key : null,
            title: `${convTitleOf(c)}\n${label} · ${g.server.name}`,
            onclick: () => openConvOn(g.server, c.key),
          },
          h("span", { class: "title" }, convTitleOf(c)),
          statusIndicator({
            asking: g.askKeys.has(c.key),
            busy: !!c.busy,
            unread: (c.resultAt ?? 0) > (g.reads[c.key] ?? 0),
          }),
        ),
      );
    }
    if (loading) {
      nodes.push(h("div", { class: "sub-more" }, h("button", { class: "conv-more", disabled: true }, "加载中…")));
    } else if (!g.convs.length) {
      nodes.push(h("div", { class: "conv-empty sub" }, "还没有会话"));
    } else if (g.convs.length > imShow) {
      nodes.push(
        h(
          "div",
          { class: "sub-more" },
          h(
            "button",
            {
              class: "conv-more",
              onclick: () => {
                const next = imShow + MORE_STEP;
                fedState.imShow.set(g.id, next);
                if (g.server.id === HOME) void loadLocalIm?.(g.channel, g.channelId, next);
                else {
                  const params = g.channel === "feishu"
                    ? { scope: "bot", bot: g.channelId, limit: String(next) }
                    : { scope: "weixin", user: g.channelId, limit: String(next) };
                  void loadRemoteImPage(g.server.id, params);
                }
                rerender();
              },
            },
            "展开显示",
          ),
        ),
      );
    } else if (imShow > DIR_LIMIT) {
      nodes.push(
        h(
          "div",
          { class: "sub-more" },
          h(
            "button",
            {
              class: "conv-more",
              onclick: () => {
                fedState.imShow.set(g.id, DIR_LIMIT);
                rerender();
              },
            },
            "收起",
          ),
        ),
      );
    }
  }

  const totalPending = SH.servers.reduce((n, s) => n + (s.pending || 0), 0);
  return { nodes, totalPending };
}
