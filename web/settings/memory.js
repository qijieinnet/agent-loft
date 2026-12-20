import { fill, h, icon, toast } from "../lib/dom.js";
import { ui } from "../state.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { agentCatalog } from "../views/topbar.js";
import { expertChoices } from "../views/experts.js";
import { confirmDialog, showMenu } from "../lib/overlay.js";
import { field, loadError, markClean, markDirty, saveButton } from "./common.js";
import { openEvidenceDrawer } from "./memory-evidence.js";
import { closeProfileSelection, renderColdStartBanner, renderProfileView } from "./memory-profile-view.js";

// ---------- 记忆工作台（支持个人 / 群组 / Bot 多视角 + 综合画像 / 事实台账双视图 + 溯源与划词纠偏） ----------

/** 列表一次先显示这么多条 */
const PAGE = 50;

/** 筛选词、类型和显示条数：刷新后保留 */
const listState = { filter: "", kind: "all", shown: PAGE };

/** 当前工作台视角与视图模式 */
const viewState = {
  scope: { type: "user", id: "me", name: "个人记忆" },
  mode: null, // null 表示按是否已有画像自动决定；用户切换后记住 "profile" | "items"
};

const KIND_LABELS = { fact: "事实", preference: "偏好", constraint: "禁区" };

function dayText(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 展开着的区块：改了东西页面会刷新，刷新后还开着 */
const openSections = new Set();

/** 一个点开才读的区块 */
function lazySection(key, title, load) {
  const body = h("div", { class: "memory-more-body" });
  const details = h("details", { "data-section": key, open: openSections.has(key) }, h("summary", { class: "memory-more" }, title), body);
  let loaded = false;
  details.ontoggle = () => {
    if (details.open) openSections.add(key);
    else openSections.delete(key);
    if (!details.open || loaded) return;
    loaded = true;
    void load(body);
  };
  return h("div", { class: "section" }, details);
}

/** 根据当前作用域构造对应 REST 路径 */
function scopeApi(scope) {
  if (scope.type === "channel") {
    const base = `/api/channels/${encodeURIComponent(scope.id)}`;
    return {
      supportsProfile: true,
      listView: (view) => `${base}/memories?view=${view}`,
      addItem: () => `${base}/memories`,
      patchItem: (id) => `${base}/memories/${encodeURIComponent(id)}`,
      deleteItem: (id) => `${base}/memories/${encodeURIComponent(id)}`,
      restoreItem: (id) => `${base}/memories/${encodeURIComponent(id)}/restore`,
      clearAll: () => `${base}/memories`,
      log: (before) => `${base}/memories/log${before ? `?before=${before}` : ""}`,
      undoLog: (logId) => `${base}/memories/log/${logId}/undo`,
      profile: () => `${base}/memory-profile`,
      synthesize: () => `${base}/memory-profile/synthesize`,
      correct: () => `${base}/memory-profile/correct`,
      restoreRev: (revId) => `${base}/memory-profile/revisions/${revId}/restore`,
      clearProfile: () => `${base}/memory-profile`,
      canPurge: false,
      extractList: (res) => res.memories ?? [],
    };
  }
  if (scope.type === "bot") {
    const base = `/api/bots/${encodeURIComponent(scope.id)}`;
    return {
      supportsProfile: false,
      listView: (view) => `${base}/memories?view=${view}`,
      addItem: () => `${base}/memories`,
      patchItem: (id) => `${base}/memories/${encodeURIComponent(id)}`,
      deleteItem: (id) => `${base}/memories/${encodeURIComponent(id)}`,
      restoreItem: (id) => `${base}/memories/${encodeURIComponent(id)}/restore`,
      clearAll: null,
      log: (before) => `${base}/memories/log${before ? `?before=${before}` : ""}`,
      undoLog: (logId) => `${base}/memories/log/${logId}/undo`,
      canPurge: false,
      extractList: (res) => res.items ?? [],
    };
  }
  return {
    supportsProfile: true,
    listView: (view) => `/api/account/memory/items?view=${view}`,
    addItem: () => "/api/account/memory/items",
    patchItem: (id) => `/api/account/memory/items/${encodeURIComponent(id)}`,
    deleteItem: (id, purge) => `/api/account/memory/items/${encodeURIComponent(id)}${purge ? "?purge=1" : ""}`,
    restoreItem: (id) => `/api/account/memory/items/${encodeURIComponent(id)}/restore`,
    clearAll: () => "/api/account/memory",
    log: (before) => `/api/account/memory/log${before ? `?before=${before}` : ""}`,
    undoLog: (logId) => `/api/account/memory/log/${logId}/undo`,
    profile: () => "/api/account/memory/profile",
    synthesize: () => "/api/account/memory/profile/synthesize",
    correct: () => "/api/account/memory/profile/correct",
    restoreRev: (revId) => `/api/account/memory/profile/revisions/${revId}/restore`,
    clearProfile: () => "/api/account/memory/profile",
    canPurge: true,
    extractList: (res) => res.items ?? [],
  };
}

/** 归档和回收站：点开才读 */
function otherItemsSection(scope, title, view, count, hint, reload, run) {
  const ep = scopeApi(scope);
  return lazySection(`${scope.type}:${scope.id}:${view}`, `${title}（${count}）`, async (body) => {
    fill(body, h("span", { class: "spinner" }));
    let items;
    try {
      const res = await api(ep.listView(view));
      items = ep.extractList(res);
    } catch (err) {
      fill(body, h("div", { class: "error-text" }, err.message));
      return;
    }
    const row = (it) => {
      const restore = h("button", { class: "btn small" }, "恢复");
      const evBtn = h("button", { class: "btn small", onclick: () => openEvidenceDrawer(scope, it.id) }, "溯源");
      const buttons = [evBtn, restore];
      if (view === "archive") {
        restore.onclick = run(restore, () => api(ep.patchItem(it.id), { method: "PATCH", body: { tier: "active" } }));
        const del = h("button", { class: "btn small danger" }, "删除");
        del.onclick = run(del, () => api(ep.deleteItem(it.id, false), { method: "DELETE" }));
        buttons.push(del);
      } else {
        restore.onclick = run(restore, () => api(ep.restoreItem(it.id), { method: "POST" }));
        if (ep.canPurge) {
          const purge = h("button", { class: "btn small danger" }, "彻底删除");
          purge.onclick = run(purge, async () => {
            const sure = await confirmDialog({ title: "彻底删除这条？", message: "连同它的改动记录一起删掉，不能恢复。", confirmText: "彻底删除", danger: true });
            if (!sure) return false;
            await api(ep.deleteItem(it.id, true), { method: "DELETE" });
          });
          buttons.push(purge);
        }
      }
      const when = view === "trash" ? `删于 ${relTime(it.deletedAt)}` : relTime(it.updatedAt);
      return h("div", { class: "list-item memory-item" }, h("div", { class: "grow" }, h("div", { class: "t", style: { whiteSpace: "pre-wrap" } }, it.text), h("div", { class: "s" }, when)), ...buttons);
    };
    fill(body, h("div", { class: "muted" }, hint), items.length ? items.slice(0, 200).map(row) : h("div", { class: "muted" }, "这里没有东西。"));
  });
}

const ACTORS = { user: "你", agent: "agent", auto: "自动整理", system: "系统" };

function describeChange(e) {
  const text = e.newText ?? e.oldText ?? "";
  const note = e.note ? `（${e.note}）` : "";
  if (e.action === "about") return "改了「关于我」";
  if (e.action === "add") return `记下：${text}${note}`;
  if (e.action === "update") return `改成：${text}（原来是：${e.oldText ?? ""}）${note}`;
  if (e.action === "delete") return `删掉：${text}${note}`;
  if (e.action === "restore") return `恢复：${text}${note}`;
  const tiers = { core: "长期", active: "活跃", archive: "归档" };
  return `把一条从「${tiers[e.oldTier] ?? e.oldTier}」挪到「${tiers[e.newTier] ?? e.newTier}」${note}`;
}

/** 改动记录：谁在什么时候改了什么，可以撤销 */
function logSection(scope, reload) {
  const ep = scopeApi(scope);
  return lazySection(`${scope.type}:${scope.id}:log`, "改动记录", async (body) => {
    const list = h("div");
    let before;
    const more = h("button", { class: "btn small" }, "再看更早的");
    const row = (e) => {
      const undo = h("button", { class: "btn small" }, "撤销");
      undo.onclick = async () => {
        undo.disabled = true;
        try {
          await api(ep.undoLog(e.id), { method: "POST" });
          toast("已撤销");
          await reload();
        } catch (err) {
          toast(err.message);
          undo.disabled = false;
        }
      };
      return h(
        "div",
        { class: "list-item memory-item" },
        h("div", { class: "grow" }, h("div", { class: "t", style: { whiteSpace: "pre-wrap" } }, describeChange(e)), h("div", { class: "s" }, `${ACTORS[e.actor] ?? e.actor} · ${relTime(e.at)}${e.undoneAt ? " · 已撤销" : ""}`)),
        e.undoneAt ? null : undo,
      );
    };
    const page = async () => {
      try {
        const { log } = await api(ep.log(before));
        if (!before && log.length === 0) list.append(h("div", { class: "muted" }, "还没有改动。"));
        for (const e of log) list.append(row(e));
        before = log.at(-1)?.id;
        more.hidden = log.length < 30;
      } catch (err) {
        toast(err.message);
      }
    };
    more.onclick = page;
    fill(body, h("div", { class: "muted" }, "记忆的每一次改动都在这里，改错了可以一键撤销。"), list, more);
    await page();
  });
}

/** 摘要：月度的和每段对话的 */
function summariesSection(mem) {
  const total = (mem.summaries?.conv ?? 0) + (mem.summaries?.month ?? 0);
  return lazySection("summaries", `摘要（${total}）`, async (body) => {
    const list = h("div");
    let offset = 0;
    const more = h("button", { class: "btn small" }, "再看更早的");
    const row = (s) => {
      const del = h("button", { class: "btn small danger" }, "删除");
      const item = h(
        "div",
        { class: "list-item memory-item" },
        h(
          "div",
          { class: "grow" },
          h("div", { class: "t" }, `${s.kind === "month" ? `${s.scope} 月度：` : ""}${s.title}`),
          h("div", { style: { whiteSpace: "pre-wrap" } }, s.text),
          h("div", { class: "s" }, `${dayText(s.toTs)}${s.project ? ` · ${s.project}` : ""}`),
        ),
        del,
      );
      del.onclick = async () => {
        del.disabled = true;
        try {
          await api(`/api/account/memory/summaries/${s.id}`, { method: "DELETE" });
          item.remove();
        } catch (err) {
          toast(err.message);
          del.disabled = false;
        }
      };
      return item;
    };
    const page = async () => {
      try {
        const { summaries } = await api(`/api/account/memory/summaries?offset=${offset}`);
        if (offset === 0 && summaries.length === 0) list.append(h("div", { class: "muted" }, "还没有。整理记忆时会顺带给每段对话写摘要，一个月过去之后合成月度摘要。"));
        for (const s of summaries) list.append(row(s));
        offset += 30;
        more.hidden = summaries.length < 30;
      } catch (err) {
        toast(err.message);
      }
    };
    more.onclick = page;
    fill(body, h("div", { class: "muted" }, "agent 回答「那段时间做了什么」「那件事的经过」时会看这些。整理范围内的对话才有。"), list, more);
    await page();
  });
}

/** 导出、导入、备份、搜索统计 */
function dataSection(mem, reload) {
  const file = h("input", { type: "file", accept: "application/json,.json", style: { display: "none" } });
  const importBtn = h("button", { class: "btn small" }, "导入记忆");
  importBtn.onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files?.[0];
    file.value = "";
    if (!f) return;
    importBtn.disabled = true;
    try {
      const r = await api("/api/account/memory/import", { method: "POST", body: JSON.parse(await f.text()) });
      toast(`导入了 ${r.added} 条记忆${r.summaries ? `、${r.summaries} 份摘要` : ""}${r.skipped ? `，${r.skipped} 条已有的跳过` : ""}`);
      await reload();
    } catch (err) {
      toast(err instanceof SyntaxError ? "这个文件不是合法的 JSON" : err.message);
    } finally {
      importBtn.disabled = false;
    }
  };
  const stats = mem.searchStats;
  return h(
    "div",
    { class: "section", "data-section": "data" },
    h("h4", {}, "个人数据导入导出"),
    h(
      "div",
      { class: "row" },
      h("a", { class: "btn small memory-link", href: "/api/account/memory/export", download: "" }, "导出记忆"),
      h("a", { class: "btn small memory-link", href: "/api/account/history/export", download: "" }, "导出聊天记录"),
      importBtn,
      file,
    ),
    h("div", { class: "muted" }, "记忆导出成 JSON（条目、摘要和改动记录），可以导入到别的账号或服务器，内容一样的会跳过。聊天记录导出成一行一句的 JSONL。"),
    stats?.searches ? h("div", { class: "muted" }, `近 30 天 agent 搜了 ${stats.searches} 次聊天记录，${stats.empty} 次没搜到。`) : null,
  );
}

// ---------- 入口 Tab ----------

export async function memoryTab(panel) {
  const status = h("span", { class: "muted grow" }, "正在读取同步状态…");
  const shortcut = h("div", { class: "row memory-sync-shortcut" }, status,
    h("button", { class: "btn small", onclick: () => ui.settings.follow("memory-sync") }, "记忆同步"));
  void api("/api/account/memory/sync").then(state => {
    const mode = { off: "未开启", client: "已连接中转", relay: "本机为中转" }[state.mode];
    status.textContent = ["跨实例同步", mode, state.error && "同步异常",
      state.conflicts?.length ? state.conflicts.length + " 个冲突" : null].filter(Boolean).join(" · ");
  }, () => { status.textContent = "跨实例同步 · 状态暂不可用"; });
  const edits = new Map();
  await loadWorkbench(panel, false, shortcut, edits);
}
export const memoryDataTab = panel => loadMemory(panel, false, (el, mem, reload) => fill(el, dataSection(mem, reload)));
export const memoryPrefsTab = panel => loadMemory(panel, false, renderPreferences);

async function loadMemory(panel, refresh, render) {
  const box = h("div", { class: "section" }, h("h4", {}, "记忆"), h("span", { class: "spinner" }));
  if (!refresh) fill(panel, box);
  let mem;
  try {
    mem = await api("/api/account/memory");
  } catch (err) {
    if (refresh) toast(err.message);
    else fill(box, h("h4", {}, "记忆"), loadError(err, () => loadMemory(panel, false, render)));
    return;
  }
  const reload = () => loadMemory(panel, true, render);
  const run = (btn, fn) => async () => {
    btn.disabled = true;
    try {
      if ((await fn()) !== false) await reload();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  };
  await render(panel, mem, reload, run);
}

/** 加载统一多视角工作台（个人 / 群组 / Bot） */
async function loadWorkbench(panel, refresh, shortcut, edits) {
  const box = h("div", { class: "section" }, h("h4", {}, "记忆工作台"), h("span", { class: "spinner" }));
  if (!refresh) fill(panel, box);

  const scopesData = await api("/api/account/memory/scopes").catch(() => null);
  // 若当前选中的群组或 Bot 已被删，自动回退到个人记忆
  if (viewState.scope.type === "channel" && scopesData && !scopesData.channels?.some((c) => c.id === viewState.scope.id)) {
    viewState.scope = { type: "user", id: "me", name: "个人记忆" };
  }
  if (viewState.scope.type === "bot" && scopesData && !scopesData.bots?.some((b) => b.id === viewState.scope.id)) {
    viewState.scope = { type: "user", id: "me", name: "个人记忆" };
  }

  const scope = viewState.scope;
  let state;
  try {
    if (scope.type === "user") {
      const mem = await api("/api/account/memory");
      state = {
        items: mem.items ?? [],
        counts: mem.counts ?? { core: 0, active: 0, archive: 0, trash: 0 },
        limits: mem.limits ?? { item: 500 },
        profile: mem.profile,
        unsynthesizedCount: mem.unsynthesizedCount ?? 0,
        summaries: mem.summaries,
        rawMem: mem,
      };
    } else if (scope.type === "channel") {
      const res = await api(`/api/channels/${encodeURIComponent(scope.id)}/memories?view=live`);
      state = {
        items: res.memories ?? [],
        counts: res.counts ?? { core: 0, active: 0, archive: 0, trash: 0 },
        limits: { item: 500 },
        profile: res.profile,
        unsynthesizedCount: res.unsynthesizedCount ?? 0,
      };
    } else {
      const res = await api(`/api/bots/${encodeURIComponent(scope.id)}/memories?view=live`);
      state = {
        items: res.items ?? [],
        counts: res.counts ?? { core: 0, active: 0, archive: 0, trash: 0 },
        limits: { item: 500 },
      };
    }
  } catch (err) {
    if (refresh) toast(err.message);
    else fill(box, h("h4", {}, "记忆工作台"), loadError(err, () => loadWorkbench(panel, false, shortcut, edits)));
    return;
  }

  const reload = () => loadWorkbench(panel, true, shortcut, edits);
  const run = (btn, fn) => async () => {
    btn.disabled = true;
    try {
      if ((await fn()) !== false) await reload();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  };

  renderWorkbench(panel, scope, scopesData, state, reload, run, shortcut, edits);
}

function renderScopeBar(scope, scopesData, onPick) {
  if (!scopesData) return null;
  const chips = [];
  const totalOf = (c) => (c?.core ?? 0) + (c?.active ?? 0);

  const mkChip = (s, label, badge) => {
    const active = scope.type === s.type && (s.type === "user" || scope.id === s.id);
    return h(
      "button",
      {
        type: "button",
        class: `mem-scope-chip ${active ? "active" : ""}`,
        onclick: () => {
          if (active) return;
          onPick(s);
        },
      },
      label,
      badge !== undefined ? h("span", { class: "mem-scope-count" }, String(badge)) : null,
    );
  };

  chips.push(mkChip({ type: "user", id: "me", name: "个人记忆" }, "个人记忆", totalOf(scopesData.user?.counts)));
  for (const ch of scopesData.channels ?? []) {
    chips.push(mkChip({ type: "channel", id: ch.id, name: ch.name, isOwner: ch.isOwner }, `#${ch.name}`, totalOf(ch.counts)));
  }
  for (const b of scopesData.bots ?? []) {
    chips.push(
      mkChip(
        { type: "bot", id: b.id, name: b.name, shared: b.shared, isOwner: b.isOwner },
        `${b.name}${b.shared ? " · 共享" : ""}`,
        totalOf(b.counts),
      ),
    );
  }
  if (chips.length <= 1) return null;
  return h("div", { class: "mem-scope-bar", role: "tablist", "aria-label": "记忆作用域切换" }, ...chips);
}

function renderWorkbench(panel, scope, scopesData, state, reload, run, shortcut, edits) {
  const ep = scopeApi(scope);
  const activeMode = !ep.supportsProfile
    ? "items"
    : viewState.mode ?? (state.profile?.content ? "profile" : "items");

  const scopeBar = renderScopeBar(scope, scopesData, (next) => {
    closeProfileSelection();
    viewState.scope = next;
    viewState.mode = null;
    listState.filter = "";
    listState.kind = "all";
    listState.shown = PAGE;
    edits.clear();
    void reload();
  });

  const modeTabs = ep.supportsProfile
    ? h(
        "div",
        { class: "mem-view-tabs", role: "tablist" },
        h(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": String(activeMode === "profile"),
            class: `mem-view-tab ${activeMode === "profile" ? "active" : ""}`,
            onclick: () => {
              closeProfileSelection();
              viewState.mode = "profile";
              renderWorkbench(panel, scope, scopesData, state, reload, run, shortcut, edits);
            },
          },
          "综合画像（MEMORY.md）",
          state.profile?.rev ? h("span", { class: "mem-tab-pill" }, `v${state.profile.rev}`) : null,
        ),
        h(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": String(activeMode === "items"),
            class: `mem-view-tab ${activeMode === "items" ? "active" : ""}`,
            onclick: () => {
              closeProfileSelection();
              viewState.mode = "items";
              renderWorkbench(panel, scope, scopesData, state, reload, run, shortcut, edits);
            },
          },
          `事实台账（${state.items.length}）`,
        ),
      )
    : null;

  const scroller = panel.closest(".settings-body");
  const scrollTop = scroller?.scrollTop ?? 0;

  if (activeMode === "profile") {
    fill(
      panel,
      scope.type === "user" ? shortcut : null,
      scopeBar,
      modeTabs,
      renderProfileView({
        scope,
        profile: state.profile,
        unsynthesizedCount: state.unsynthesizedCount,
        itemCount: state.items.length,
        ep,
        reload,
        lazySection,
      }),
      logSection(scope, reload),
      scope.type === "user" && state.rawMem ? summariesSection(state.rawMem) : null,
    );
    if (scroller) scroller.scrollTop = scrollTop;
    return;
  }

  // ---------- 事实台账视图 ----------
  const newItem = h("input", { class: "input", maxlength: state.limits.item, style: { flex: "1", minWidth: "0" }, placeholder: scope.type === "channel" ? `向 #${scope.name} 添加一条群组记忆` : scope.type === "bot" ? `向 ${scope.name} 添加一条专属记忆` : "手动加一条记忆" });
  const newKind = h(
    "select",
    { class: "mem-kind-select", "aria-label": "记忆类型" },
    h("option", { value: "fact" }, "事实"),
    h("option", { value: "preference" }, "偏好"),
    h("option", { value: "constraint" }, "禁区"),
  );
  const addBtn = h("button", { class: "btn" }, "添加");
  const addRow = h("div", { class: "row memory-add", "data-form": "" }, newKind, newItem, addBtn);
  newItem.dataset.nodirty = "";
  newItem.setAttribute("aria-label", "添加记忆");
  newItem.value = panel.querySelector(".memory-add input")?.value ?? "";
  newItem.oninput = () => {
    addBtn.disabled = !newItem.value.trim();
    if (addBtn.disabled) markClean(addRow);
    else markDirty(addRow);
  };
  newItem.oninput();
  addBtn.onclick = run(addBtn, async () => {
    if (!newItem.value.trim()) return false;
    newItem.readOnly = true;
    try {
      await api(ep.addItem(), { method: "POST", body: { text: newItem.value, kind: newKind.value } });
      newItem.value = "";
      newKind.value = "fact";
      markClean(addRow);
    } finally {
      newItem.readOnly = false;
    }
  });
  newItem.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) addBtn.click();
  };

  const items = [...state.items].sort((a, b) => Math.max(b.updatedAt, b.lastUsedAt ?? 0) - Math.max(a.updatedAt, a.lastUsedAt ?? 0));
  const patchItem = (it, body) => api(ep.patchItem(it.id), { method: "PATCH", body });

  const itemMeta = (it) => {
    const from =
      it.origin === "manual" || it.source === "user"
        ? "手动添加"
        : it.source === "asked"
          ? "明确要求记的"
          : it.source === "auto"
            ? "自动整理的"
            : "AI 记的";
    return [
      it.tier === "core" ? (it.locked ? "已置顶" : "核心") : "",
      from,
      relTime(it.updatedAt),
      it.observedAt ? `发生于 ${dayText(it.observedAt)}` : "",
      it.validUntil ? `至 ${dayText(it.validUntil)} 过期` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };

  const itemRow = (it) => {
    const kind = it.kind ?? "fact";
    const kindBadge = kind !== "fact" ? h("span", { class: `mem-badge kind-${kind}` }, KIND_LABELS[kind]) : null;
    const evCount = it.evidence?.length || (it.sourceConv ? 1 : 0);
    const evBtn = h(
      "button",
      {
        type: "button",
        class: `btn small mem-ev-btn ${evCount ? "has-ev" : ""}`,
        title: "查看记忆来源与修改演化史",
        onclick: () => openEvidenceDrawer(scope, it.id),
      },
      evCount ? `溯源 (${evCount})` : "溯源",
    );
    const edit = h("button", { class: "memory-text", "data-memory": it.id, "aria-label": "编辑：" + it.text }, kindBadge, it.text);
    const body = h("div", { class: "grow", "data-form": "" }, edit, h("div", { class: "s" }, itemMeta(it)));
    const canEdit = !(scope.type === "bot" && scope.shared && !scope.isOwner);
    const more = canEdit
      ? h("button", { class: "icon-btn", "aria-label": "更多操作", onclick: () => showMenu(more, [
          { label: it.tier === "core" ? "取消置顶" : "置顶为核心", onclick: run(more, () => patchItem(it, { tier: it.tier === "core" ? "active" : "core" })) },
          {
            label: "切换语义类型",
            children: [
              { label: "事实（默认）", onclick: run(more, () => patchItem(it, { kind: "fact" })) },
              { label: "偏好", onclick: run(more, () => patchItem(it, { kind: "preference" })) },
              { label: "禁区（不再提及）", onclick: run(more, () => patchItem(it, { kind: "constraint" })) },
            ],
          },
          { label: "查看来源追溯", onclick: () => openEvidenceDrawer(scope, it.id) },
          "sep",
          { label: "归档", onclick: run(more, () => patchItem(it, { tier: "archive" })) },
          { label: "删除", danger: true, onclick: run(more, () => api(ep.deleteItem(it.id, false), { method: "DELETE" })) },
        ]) }, icon("more"))
      : null;

    const showEditor = (focus) => {
      if (!canEdit) return;
      if (more) more.hidden = true;
      const input = h("textarea", { class: "input", rows: 2, maxlength: state.limits.item });
      input.setAttribute("aria-label", "编辑记忆");
      input.value = edits.get(it.id) ?? it.text;
      input.dataset.nodirty = "";
      const ok = h("button", { class: "btn small primary" }, "保存");
      input.oninput = () => {
        edits.set(it.id, input.value);
        ok.disabled = !input.value.trim() || input.value === it.text;
        if (input.value === it.text) markClean(body);
        else markDirty(body);
      };
      input.oninput();
      const cancel = h("button", { class: "btn small", onclick: () => {
        edits.delete(it.id);
        renderList();
        listBox.querySelector('[data-memory="' + CSS.escape(it.id) + '"]')?.focus({ preventScroll: true });
      } }, "取消");
      ok.onclick = run(ok, async () => {
        input.readOnly = cancel.disabled = true;
        try {
          await patchItem(it, { text: input.value });
          edits.delete(it.id);
          markClean(body);
        } finally {
          input.readOnly = cancel.disabled = false;
        }
      });
      fill(body, input, h("div", { class: "row" }, ok, cancel));
      if (focus) input.focus();
    };
    edit.onclick = () => showEditor(true);
    if (edits.has(it.id)) showEditor(false);
    return h("div", { class: "list-item memory-item" }, body, evBtn, more);
  };

  const listBox = h("div");
  const filter = h("input", { class: "input", style: { flex: "1", minWidth: "0" }, placeholder: "筛选记住的事" });
  filter.value = listState.filter;
  const kindFilter = h(
    "div",
    { class: "mem-kind-filter" },
    ...[["all", "全部"], ["fact", "事实"], ["preference", "偏好"], ["constraint", "禁区"]].map(([k, label]) =>
      h(
        "button",
        {
          type: "button",
          class: `mem-filter-pill ${listState.kind === k ? "active" : ""}`,
          onclick: () => {
            listState.kind = k;
            listState.shown = PAGE;
            for (const b of kindFilter.children) b.classList.toggle("active", b.dataset.k === k);
            renderList();
          },
          "data-k": k,
        },
        label,
      ),
    ),
  );

  const renderList = () => {
    const q = filter.value.trim().toLowerCase();
    const hit = items.filter((it) => {
      if (listState.kind !== "all" && (it.kind ?? "fact") !== listState.kind) return false;
      return !q || it.text.toLowerCase().includes(q);
    });
    const visible = hit.slice(0, listState.shown);
    const pinned = items.filter(it => edits.has(it.id) && !visible.includes(it));
    fill(
      listBox,
      pinned.map(itemRow),
      hit.length ? visible.map(itemRow) : h("div", { class: "muted" }, q || listState.kind !== "all" ? "没有匹配的条目。" : "还没有记忆条目。聊天时说「记住……」，或者在上面手动添加。"),
      hit.length > listState.shown ? h("button", { class: "btn small", onclick: () => ((listState.shown += PAGE), renderList()) }, `再显示一些（还有 ${hit.length - listState.shown} 条）`) : null,
    );
  };
  filter.oninput = () => {
    listState.filter = filter.value;
    listState.shown = PAGE;
    renderList();
  };
  renderList();

  const canClear = ep.clearAll && (scope.type === "user" || (scope.type === "channel" && scope.isOwner));
  const clearBtn = canClear
    ? h("button", { class: "btn danger" }, scope.type === "channel" ? "清空本群组记忆" : "清空全部个人记忆")
    : null;
  if (clearBtn) {
    clearBtn.onclick = run(clearBtn, async () => {
      const sure = await confirmDialog({
        title: scope.type === "channel" ? `清空 #${scope.name} 的群组记忆？` : "清空全部个人记忆？",
        message: scope.type === "channel"
          ? "将删除该群组全部记忆条目、改动记录与综合文档（不影响群组消息和个人记忆），不能恢复。"
          : "「关于我」、所有个人全局记忆（包括归档和回收站）、综合画像、改动记录和摘要都会彻底删除，不能恢复（各 Bot 与群组记忆不受影响）。",
        confirmText: "清空",
        danger: true,
      });
      if (!sure) return false;
      await api(ep.clearAll(), { method: "DELETE" });
      toast("已清空");
    });
  }

  const coldStart =
    ep.supportsProfile && !state.profile?.content && items.length > 0
      ? renderColdStartBanner({
          scope,
          itemCount: items.length,
          synthesizeUrl: ep.synthesize(),
          reload,
          onGenerated: () => {
            viewState.mode = "profile";
          },
        })
      : null;

  fill(
    panel,
    scope.type === "user" ? shortcut : null,
    scopeBar,
    modeTabs,
    coldStart,
    h(
      "div",
      { class: "section" },
      h("h4", {}, `${scope.type === "channel" ? `#${scope.name} 群组记忆` : scope.type === "bot" ? `${scope.name} 专属记忆` : "记住的事"}（${items.length}）`),
      h("div", { class: "muted" }, "点击条目可编辑，点「溯源」可查看原始对话上下文与演化历史。置顶和禁区条目受保护，不会被自动整理改写。"),
      addRow,
      items.length > 0 ? h("div", { class: "row" }, filter, kindFilter) : null,
      listBox,
    ),
    otherItemsSection(scope, "归档", "archive", state.counts?.archive ?? 0, "过时或被替代的记忆。不常驻系统提示，AI 需要回顾旧事时可按需检索。", reload, run),
    otherItemsSection(scope, "回收站", "trash", state.counts?.trash ?? 0, "删掉的条目保留 30 天，期间随时可恢复。", reload, run),
    logSection(scope, reload),
    scope.type === "user" && state.rawMem ? summariesSection(state.rawMem) : null,
    clearBtn
      ? h(
          "div",
          { class: "section" },
          scope.type === "user"
            ? h("div", { class: "muted" }, "注意：和多用户一样，这不是操作系统级安全隔离 —— 具有本地文件读取权限的引擎可读取本机数据库文件。")
            : null,
          h("div", { class: "row" }, clearBtn),
        )
      : null,
  );
  if (scroller) scroller.scrollTop = scrollTop;
}

// ---------- 记忆偏好与自动整理 ----------

async function renderPreferences(panel, mem, reload, run) {
  const enabled = h("input", { type: "checkbox", checked: mem.enabled });
  enabled.onchange = async () => {
    enabled.disabled = true;
    try {
      await api("/api/account/memory", { method: "PUT", body: { enabled: enabled.checked } });
      mem.enabled = enabled.checked;
      refreshActions();
      toast(enabled.checked ? "记忆已开启" : "记忆已关闭，已有的内容保留");
    } catch (err) {
      enabled.checked = !enabled.checked;
      toast(err.message);
    } finally {
      enabled.disabled = false;
    }
  };

  /** 一个开关：改了立刻存 */
  const toggle = (key, label, on, off) => {
    const box = h("input", { type: "checkbox", checked: mem[key] });
    box.onchange = async () => {
      box.disabled = true;
      try {
        await api("/api/account/memory", { method: "PUT", body: { [key]: box.checked } });
        toast(box.checked ? on : off);
      } catch (err) {
        box.checked = !box.checked;
        toast(err.message);
      } finally {
        box.disabled = false;
      }
    };
    return h("label", { class: "check" }, box, label);
  };
  const history = await api("/api/account/history").catch(() => null);
  const clearHistory = h("button", { class: "btn small" }, "清空聊天记录索引");
  clearHistory.onclick = run(clearHistory, async () => {
    const sure = await confirmDialog({
      title: "清空聊天记录索引？",
      message: "侧栏的「搜索」和 agent 都将搜不到以前聊天的内容（按标题还能搜到；对话本身不删，侧栏里照样能打开）。从聊天写出来的对话摘要和月度摘要也一起清掉。之后的聊天还会继续记进来。",
      confirmText: "清空",
      danger: true,
    });
    if (!sure) return false;
    await api("/api/account/history", { method: "DELETE" });
    toast("已清空");
  });

  const about = h("textarea", { rows: 5, maxlength: mem.limits.about, placeholder: "比如：我叫小明，在深圳做后端开发，家里有台 QNAP NAS。回答尽量简短，代码用 TypeScript。" });
  about.value = mem.about;
  const saveAbout = saveButton(async () => {
    await api("/api/account/memory", { method: "PUT", body: { about: about.value } });
    toast("已保存，之后的对话会用上");
  }, "保存自我介绍");

  const { box: curate, refreshActions } = curateSection(mem, reload);
  const draft = panel.querySelector('[data-section="about"][data-dirty]');
  fill(
    panel,
    h(
      "div",
      { class: "section" },
      h("h4", {}, "使用记忆", h("span", { class: "grow" }), h("label", { class: "check" }, enabled, "开启")),
      h(
        "div",
        { class: "muted" },
        "双层记忆架构：底层原子事实库记录精确来源与演化历史，后台周期综合生成结构化「长期综合画像（MEMORY.md）」。各 AI 引擎与多渠道共用同一份个人记忆；Bot 与群组记忆按作用域严格隔离。",
      ),
      h(
        "div",
        { class: "muted" },
        "用在哪些对话：你在 Web 上的个人对话，以及绑定的飞书/微信私聊。多人共享 Bot、隔离群组与飞书群聊严禁注入个人私有记忆。",
      ),
    ),
    h(
      "div",
      { class: "section", "data-section": "automatic" },
      h("h4", {}, "自动整理与聊天历史"),
      h("p", { class: "settings-note" }, "开关和整理选项立即生效。自我介绍需单独保存。"),
      curate,
      toggle("chatHistory", "参考以前的聊天", "已开启：agent 能搜你以前的聊天了", "已关闭：agent 不再搜以前的聊天"),
      h(
        "div",
        { class: "muted" },
        `agent 遇到「上次说的那个……」时，可以搜你以前的聊天（只有你自己的对话，被删掉的对话不算）。侧栏的「搜索」也用这份聊天记录索引，不开记忆也会记。${history ? `现在收录了 ${history.conversations} 段对话、${history.count} 句话。` : ""}`,
      ),
      h("div", { class: "row" }, clearHistory),
    ),
    draft || h("div", { class: "section", "data-section": "about", "data-form": "" }, h("h4", {}, "关于我"), field("写给 agent 看的自我介绍：你是谁、在做什么、希望它怎么回答（始终置顶，不被 AI 覆盖）", about, `每次对话都会带上，最多 ${mem.limits.about} 字`), h("div", { class: "row" }, saveAbout)),
  );
}

/** 记忆页里的「整理记忆」：什么时候整理、用哪个 agent 的哪个模型、现在整理、上次的结果 */
function curateSection(mem, reload) {
  const c = { ...mem.curate };
  const box = h("div");
  let refreshActions;
  const save = async (patch) => {
    try {
      await api("/api/account/memory", { method: "PUT", body: { curate: patch } });
      Object.assign(c, patch);
      if (patch.agent === "auto") {
        c.model = "";
        c.consolidateModel = "";
      }
      render();
      toast("已保存");
    } catch (err) {
      toast(err.message);
      render();
    }
  };
  const select = (value, options, onchange) =>
    h("select", { onchange: (e) => onchange(e.target.value) }, options.map(([v, label]) => h("option", { value: v, selected: String(v) === String(value) }, label)));

  const render = () => {
    const when = select(
      c.when,
      [
        ["daily", "每天汇总一次（推荐）"],
        ["idle", "每段对话聊完后就整理"],
        ["manual", "仅手动整理"],
        ["off", "不整理"],
      ],
      (v) => save({ when: v }),
    );
    const scope = select(
      c.scope,
      [
        ["all", "全部对话"],
        ["experts", "只整理选中专家的对话"],
      ],
      (v) => save({ scope: v, experts: c.experts ?? [] }).then(reload),
    );
    const expertPicks =
      c.scope === "experts"
        ? h(
            "div",
            { class: "check-list" },
            expertChoices().map((e) => {
              const box = h("input", { type: "checkbox", checked: (c.experts ?? []).includes(e.id) });
              box.onchange = () => {
                const next = box.checked ? [...new Set([...(c.experts ?? []), e.id])] : (c.experts ?? []).filter((x) => x !== e.id);
                void save({ experts: next }).then(reload);
              };
              return h("label", { class: "check-item" }, box, h("span", {}, `${e.icon ? `${e.icon} ` : ""}${e.name}`));
            }),
          )
        : null;
    const timing =
      c.when === "idle"
        ? field("停下来多久算聊完", select(c.idleMinutes, [10, 30, 60, 120, 240].map((m) => [m, m < 60 ? `${m} 分钟` : `${m / 60} 小时`]), (v) => save({ idleMinutes: Number(v) })))
        : c.when === "daily"
          ? field(
              "几点整理（服务器所在时区）",
              select(c.dailyHour, Array.from({ length: 24 }, (_, i) => [i, `${i} 点`]), (v) => save({ dailyHour: Number(v) })),
              "这个点之后第一次检查时整理；服务器那会儿没开机的话，开机后补上",
            )
          : null;
    const agent = select(
      c.agent,
      [
        ["auto", "自动：有 Claude 就用 Claude，否则 Codex"],
        ["claude", "Claude Code"],
        ["codex", "Codex"],
        ["workbuddy", "WorkBuddy"],
        ["pi", "Pi"],
        ["dsh", "dsh"],
        ["omp", "OMP"],
      ],
      (v) => save({ agent: v, model: "", consolidateModel: "" }),
    );
    const model =
      c.agent === "auto"
        ? null
        : (() => {
            const sel = h("select", { onchange: (e) => save({ model: e.target.value }) }, h("option", { value: "" }, c.agent === "claude" ? "默认：Haiku（最省）" : c.agent === "workbuddy" ? "默认模型" : c.agent === "pi" ? "默认模型（思考程度 minimal）" : c.agent === "dsh" || c.agent === "omp" ? "默认模型（思考程度 off）" : "默认模型，思考程度 low（最省）"));
            if (c.model) sel.append(h("option", { value: c.model, selected: true }, c.model));
            agentCatalog(c.agent)
              .then((models) => {
                for (const m of models) {
                  if (m.id === "default" || m.id === c.model) continue;
                  sel.append(h("option", { value: m.id }, m.label || m.id));
                }
              })
              .catch(() => sel.append(h("option", { value: "", disabled: true }, "（这个 agent 没启用，读不到模型列表）")));
            return field("模型", sel, "整理只是读一遍对话、改几条记忆，用便宜的模型就够了；贵的模型会多占订阅额度");
          })();

    const nowBtn = h("button", { class: "btn small" }, "现在整理");
    nowBtn.onclick = async () => {
      nowBtn.setAttribute("aria-busy", "true");
      nowBtn.disabled = true;
      nowBtn.textContent = "整理中…";
      try {
        const r = await api("/api/account/memory/curate", { method: "POST" });
        toast(
          r.error
            ? `整理失败：${r.error}`
            : r.conversations
              ? `整理了 ${r.conversations} 段对话：新增 ${r.added.length}、更新 ${r.updated.length}、移走 ${r.removed}`
              : "没有需要整理的对话（正在回复的那段先不整理）",
        );
        await reload();
      } catch (err) {
        toast(err.message);
      } finally {
        nowBtn.removeAttribute("aria-busy");
        refreshActions();
        nowBtn.textContent = "现在整理";
      }
    };
    const last = mem.lastCuration;
    const retryText = mem.curateRetry ? `失败的对话都留着，${new Date(mem.curateRetry.nextAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 之后自动再试。` : "失败的对话都留着，下次再试。";
    const lastText = last
      ? last.error
        ? `上次整理（${relTime(last.at)}）${last.conversations ? `成功 ${last.conversations} 段，其余` : ""}没成功：${last.error}。${retryText}`
        : `上次整理：${relTime(last.at)}，${last.conversations} 段对话${last.by ? `，用 ${last.by}` : ""}，新增 ${last.added.length}、更新 ${last.updated.length}、移走 ${last.removed}${last.summaries ? `、写了 ${last.summaries} 份摘要` : ""}`
      : "还没整理过";

    const consolidateWhen = select(
      c.consolidateWhen || "weekly",
      [
        ["weekly", "每周一次（推荐）"],
        ["monthly", "每月一次"],
        ["manual", "只在我点「现在整顿」时"],
        ["off", "不整顿"],
      ],
      (v) => save({ consolidateWhen: v }),
    );
    const consolidateModel =
      c.agent === "auto" || (c.consolidateWhen || "weekly") === "off"
        ? null
        : (() => {
            const sel = h("select", { onchange: (e) => save({ consolidateModel: e.target.value }) }, h("option", { value: "" }, "沿用上面的整理模型"));
            if (c.consolidateModel) sel.append(h("option", { value: c.consolidateModel, selected: true }, c.consolidateModel));
            agentCatalog(c.agent)
              .then((models) => {
                for (const m of models) {
                  if (m.id === "default" || m.id === c.consolidateModel) continue;
                  sel.append(h("option", { value: m.id }, m.label || m.id));
                }
              })
              .catch(() => sel.append(h("option", { value: "", disabled: true }, "（这个 agent 没启用，读不到模型列表）")));
            return field("整顿与画像综合用模型", sel, "整顿和综合画像频率低，需要跨条目发现重复、演化与矛盾，可以单独选更强一点的模型");
          })();
    const consolidateBtn = h("button", { class: "btn small" }, "现在整顿");
    refreshActions = () => {
      nowBtn.disabled = c.when === "off" || !mem.enabled || nowBtn.hasAttribute("aria-busy");
      consolidateBtn.disabled = !mem.enabled || consolidateBtn.hasAttribute("aria-busy");
    };
    refreshActions();
    consolidateBtn.onclick = async () => {
      consolidateBtn.setAttribute("aria-busy", "true");
      consolidateBtn.disabled = true;
      consolidateBtn.textContent = "整顿中…";
      try {
        const r = await api("/api/account/memory/consolidate", { method: "POST" });
        const changes = (r.merged ?? 0) + (r.updated ?? 0) + (r.archived ?? 0) + (r.removed ?? 0);
        toast(
          r.error
            ? `整顿失败：${r.error}`
            : r.skipped
              ? r.skipped
              : changes
                ? `整顿完成（${r.before} → ${r.after} 条）：合并 ${r.merged} 组、更新 ${r.updated}、归档 ${r.archived}、移除 ${r.removed}`
                : `整顿完成：现有 ${r.before} 条记忆已经很干净，没有需要调整的`,
        );
        await reload();
      } catch (err) {
        toast(err.message);
      } finally {
        consolidateBtn.removeAttribute("aria-busy");
        refreshActions();
        consolidateBtn.textContent = "现在整顿";
      }
    };
    const lastCons = mem.lastConsolidation;
    const lastConsText = lastCons
      ? lastCons.error
        ? `上次整顿（${relTime(lastCons.at)}）没成功：${lastCons.error}`
        : `上次整顿：${relTime(lastCons.at)}${lastCons.by ? `，用 ${lastCons.by}` : ""}，${lastCons.before} → ${lastCons.after} 条（合并 ${lastCons.merged}、更新 ${lastCons.updated}、归档 ${lastCons.archived}、移除 ${lastCons.removed}）`
      : "还没整顿过";

    fill(
      box,
      field("整理记忆", when),
      h(
        "div",
        { class: "muted" },
        {
          daily: "攒一天再整理：每次整理都要把你现有的记忆整份带上，合起来一次最省额度，几段对话放在一起看也更容易合并重复。整理完成后也会自动综合更新长期画像。",
          idle: "每段对话停下来就整理一次，改了什么会在那条对话里告诉你。最及时，但聊得多时调用次数也多。",
          manual: "聊过的内容会攒着，你点「现在整理」时一次整理完。",
          off: "不整理，聊过的内容也不攒着。聊天里 agent 照样可以自己用 remember 记东西。",
        }[c.when],
      ),
      timing,
      c.when === "off" ? null : field("整理哪些对话", h("div", {}, scope, expertPicks), "按对话用的专家算；不在范围里的对话直接跳过，之后改回来也不会补整理"),
      c.when === "off" ? null : field("用哪个 agent", agent),
      c.when === "off" ? null : model,
      h("div", { class: "row", style: { alignItems: "center", gap: "10px" } }, nowBtn, h("span", { class: "muted" }, `${mem.pending ? `有 ${mem.pending} 段对话等着整理。` : ""}${lastText}`)),
      h("div", { class: "muted" }, "整理时会对照现有记忆补充、更新、归档过时的条目，顺带给每段对话写摘要。你加的、你让记的、置顶的和禁区条目不会被改写。"),
      field("定期整顿存量记忆", consolidateWhen),
      h(
        "div",
        { class: "muted" },
        "定期通读已有记忆，把同主题的碎片合并精简（保留多源证据链）、归档过时事项、清理重复或误记条目。"
          + (c.when === "manual" || c.when === "off" ? "（当前自动整理未开启，仅在点「现在整顿」时运行）" : ""),
      ),
      consolidateModel,
      h("div", { class: "row", style: { alignItems: "center", gap: "10px" } }, consolidateBtn, h("span", { class: "muted" }, lastConsText)),
    );
  };
  render();
  return { box, refreshActions: () => refreshActions() };
}
