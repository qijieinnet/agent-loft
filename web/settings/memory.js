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

// ---------- 记忆工作台（极简原生设置风格：多视角 + 综合画像 / 事实台账 + 溯源与划词纠偏） ----------

const PAGE = 50;
const listState = { filter: "", kind: "all", shown: PAGE };
const viewState = {
  scope: { type: "user", id: "me", name: "个人" },
  mode: null, // null 按是否已有画像自动决定；用户切换后记住 "profile" | "items"
};

const KIND_LABELS = { fact: "事实", preference: "偏好", constraint: "禁区" };
const ACTORS = { user: "你", agent: "AI", auto: "自动", system: "系统" };

function dayText(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function nativeSwitch(checked, onchange, ariaLabel) {
  const input = h("input", { type: "checkbox", checked, "aria-label": ariaLabel });
  input.onchange = onchange;
  return { input, el: h("label", { class: "switch" }, input, h("span", { class: "slider" })) };
}

function segmented(options, value, onChange, cls = "") {
  return h(
    "div",
    { class: `segmented-control${cls ? ` ${cls}` : ""}`, role: "tablist" },
    ...options.map((opt) => {
      const active = String(opt.value) === String(value);
      return h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": String(active),
          class: active ? "active" : "",
          onclick: () => {
            if (!active) onChange(opt.value);
          },
        },
        opt.label,
        opt.badge ?? null,
      );
    }),
  );
}

/** 展开着的折叠区：刷新后保留 */
const openSections = new Set();

function lazyDisclosure(key, title, count, load, sectionId) {
  const body = h("div", { class: "mem-disclosure-body" });
  const details = h(
    "details",
    { class: "mem-disclosure", "data-section": sectionId || key, open: openSections.has(key) },
    h(
      "summary",
      { class: "mem-disclosure-sum" },
      h("span", { class: "mem-disclosure-title" }, title),
      count !== null && count !== undefined ? h("span", { class: "mem-pill" }, String(count)) : null,
      h("span", { class: "grow" }),
      icon("down"),
    ),
    body,
  );
  let loaded = false;
  details.ontoggle = () => {
    if (details.open) openSections.add(key);
    else openSections.delete(key);
    if (!details.open || loaded) return;
    loaded = true;
    void load(body);
  };
  if (details.open) {
    loaded = true;
    void load(body);
  }
  return details;
}

/** 根据作用域生成 REST 接口 */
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

/** 归档 / 回收站折叠项 */
function otherItemsDisclosure(scope, title, view, count, reload, run) {
  const ep = scopeApi(scope);
  return lazyDisclosure(`${scope.type}:${scope.id}:${view}`, title, count, async (body) => {
    fill(body, h("div", { class: "mem-empty-inline" }, h("span", { class: "spinner" })));
    let items;
    try {
      items = ep.extractList(await api(ep.listView(view)));
    } catch (err) {
      fill(body, h("div", { class: "error-text" }, err.message));
      return;
    }
    if (!items.length) {
      fill(body, h("div", { class: "mem-empty-inline" }, "暂无内容"));
      return;
    }
    const row = (it) => {
      const restore = h("button", { type: "button", class: "btn small" }, "恢复");
      const evBtn = h(
        "button",
        { type: "button", class: "icon-btn mem-row-icon", title: "来源追溯", "aria-label": "来源追溯", onclick: () => openEvidenceDrawer(scope, it.id) },
        icon("eye"),
      );
      const actions = [evBtn, restore];
      if (view === "archive") {
        restore.onclick = run(restore, () => api(ep.patchItem(it.id), { method: "PATCH", body: { tier: "active" } }));
        const del = h("button", { type: "button", class: "icon-btn mem-row-icon danger", title: "删除", "aria-label": "删除" }, icon("trash"));
        del.onclick = run(del, () => api(ep.deleteItem(it.id, false), { method: "DELETE" }));
        actions.push(del);
      } else {
        restore.onclick = run(restore, () => api(ep.restoreItem(it.id), { method: "POST" }));
        if (ep.canPurge) {
          const purge = h("button", { type: "button", class: "btn small danger" }, "彻底删除");
          purge.onclick = run(purge, async () => {
            const sure = await confirmDialog({ title: "彻底删除？", message: "将连同改动记录一并清除，无法恢复。", confirmText: "彻底删除", danger: true });
            if (!sure) return false;
            await api(ep.deleteItem(it.id, true), { method: "DELETE" });
          });
          actions.push(purge);
        }
      }
      const when = view === "trash" ? `删于 ${relTime(it.deletedAt)}` : relTime(it.updatedAt);
      return h(
        "div",
        { class: "mem-row" },
        h("div", { class: "mem-row-main" }, h("div", { class: "mem-row-text-static" }, it.text), h("div", { class: "mem-row-meta" }, when)),
        h("div", { class: "mem-row-actions" }, ...actions),
      );
    };
    fill(body, h("div", { class: "mem-list" }, ...items.slice(0, 200).map(row)));
  }, scope.type === "user" ? view : undefined);
}

function describeChange(e) {
  const text = e.newText ?? e.oldText ?? "";
  const note = e.note ? ` · ${e.note}` : "";
  if (e.action === "about") return "更新「关于我」";
  if (e.action === "add") return `新增：${text}${note}`;
  if (e.action === "update") return `更新：${text}${note}`;
  if (e.action === "delete") return `删除：${text}${note}`;
  if (e.action === "restore") return `恢复：${text}${note}`;
  const tiers = { core: "核心", active: "活跃", archive: "归档" };
  return `${tiers[e.oldTier] ?? e.oldTier} → ${tiers[e.newTier] ?? e.newTier}${note}`;
}

/** 改动记录折叠项 */
function logDisclosure(scope, reload) {
  const ep = scopeApi(scope);
  return lazyDisclosure(`${scope.type}:${scope.id}:log`, "改动记录", null, async (body) => {
    const list = h("div", { class: "mem-list" });
    let before;
    const more = h("button", { type: "button", class: "btn small mem-load-more" }, "加载更早");
    const row = (e) => {
      const undo = h("button", { type: "button", class: "btn small" }, "撤销");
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
        { class: "mem-row" },
        h(
          "div",
          { class: "mem-row-main" },
          h("div", { class: "mem-row-text-static" }, describeChange(e)),
          h("div", { class: "mem-row-meta" }, `${ACTORS[e.actor] ?? e.actor} · ${relTime(e.at)}${e.undoneAt ? " · 已撤销" : ""}`),
        ),
        e.undoneAt ? null : h("div", { class: "mem-row-actions" }, undo),
      );
    };
    const page = async () => {
      try {
        const { log } = await api(ep.log(before));
        if (!before && log.length === 0) {
          fill(body, h("div", { class: "mem-empty-inline" }, "暂无改动记录"));
          return;
        }
        for (const e of log) list.append(row(e));
        before = log.at(-1)?.id;
        more.hidden = log.length < 30;
      } catch (err) {
        toast(err.message);
      }
    };
    more.onclick = page;
    fill(body, list, more);
    await page();
  });
}

/** 对话与月度摘要折叠项 */
function summariesDisclosure(mem) {
  const total = (mem.summaries?.conv ?? 0) + (mem.summaries?.month ?? 0);
  return lazyDisclosure("summaries", "对话摘要", total, async (body) => {
    const list = h("div", { class: "mem-list" });
    let offset = 0;
    const more = h("button", { type: "button", class: "btn small mem-load-more" }, "加载更早");
    const row = (s) => {
      const del = h("button", { type: "button", class: "icon-btn mem-row-icon danger", title: "删除", "aria-label": "删除" }, icon("trash"));
      const item = h(
        "div",
        { class: "mem-row" },
        h(
          "div",
          { class: "mem-row-main" },
          h("div", { class: "mem-summary-head" }, s.kind === "month" ? h("span", { class: "mem-pill" }, s.scope) : null, h("strong", {}, s.title)),
          h("div", { class: "mem-row-text-static" }, s.text),
          h("div", { class: "mem-row-meta" }, `${dayText(s.toTs)}${s.project ? ` · ${s.project}` : ""}`),
        ),
        h("div", { class: "mem-row-actions" }, del),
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
        if (offset === 0 && summaries.length === 0) {
          fill(body, h("div", { class: "mem-empty-inline" }, "暂无摘要"));
          return;
        }
        for (const s of summaries) list.append(row(s));
        offset += 30;
        more.hidden = summaries.length < 30;
      } catch (err) {
        toast(err.message);
      }
    };
    more.onclick = page;
    fill(body, list, more);
    await page();
  });
}

// ---------- 导入导出 Tab ----------

function dataSection(mem, reload) {
  const file = h("input", { type: "file", accept: "application/json,.json", style: { display: "none" } });
  const importBtn = h("button", { type: "button", class: "btn small primary" }, "选择 JSON 导入");
  importBtn.onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files?.[0];
    file.value = "";
    if (!f) return;
    importBtn.disabled = true;
    try {
      const r = await api("/api/account/memory/import", { method: "POST", body: JSON.parse(await f.text()) });
      toast(`已导入 ${r.added} 条记忆${r.summaries ? `、${r.summaries} 份摘要` : ""}${r.skipped ? `（跳过 ${r.skipped} 条重复）` : ""}`);
      await reload();
    } catch (err) {
      toast(err instanceof SyntaxError ? "文件不是合法 JSON" : err.message);
    } finally {
      importBtn.disabled = false;
    }
  };
  const stats = mem.searchStats;
  return h(
    "div",
    { class: "mem-data-wrap", "data-section": "data" },
    h(
      "div",
      { class: "mem-data-grid" },
      h(
        "div",
        { class: "section mem-data-card" },
        h("div", { class: "mem-data-head" }, icon("clipboard"), h("h4", {}, "导出备份")),
        h(
          "div",
          { class: "row" },
          h("a", { class: "btn small memory-link", href: "/api/account/memory/export", download: "" }, "记忆 (.json)"),
          h("a", { class: "btn small memory-link", href: "/api/account/history/export", download: "" }, "聊天记录 (.jsonl)"),
        ),
      ),
      h(
        "div",
        { class: "section mem-data-card" },
        h("div", { class: "mem-data-head" }, icon("inbox"), h("h4", {}, "导入记忆")),
        h("div", { class: "row" }, importBtn, h("span", { class: "mem-row-meta" }, "自动去重合并"), file),
      ),
    ),
    stats?.searches
      ? h(
          "div",
          { class: "mem-metric-strip" },
          h("span", {}, `近 30 天历史检索 ${stats.searches} 次`),
          h("span", { class: "mem-row-meta" }, `命中率 ${Math.round(((stats.searches - stats.empty) / stats.searches) * 100)}%`),
        )
      : null,
  );
}

// ---------- 入口 Tab ----------

export async function memoryTab(panel) {
  const syncDot = h("i", { class: "mem-dot" });
  const syncText = h("span", {}, "同步");
  const syncChip = h(
    "button",
    {
      type: "button",
      class: "mem-sync-chip",
      title: "跨实例记忆同步",
      onclick: () => ui.settings.follow("memory-sync"),
    },
    syncDot,
    syncText,
  );
  void api("/api/account/memory/sync").then(
    (state) => {
      syncDot.className = `mem-dot ${state.error ? "bad" : state.mode === "off" ? "" : "ok"}`;
      const label = state.error
        ? "同步异常"
        : state.conflicts?.length
          ? `${state.conflicts.length} 个冲突`
          : { off: "同步未开", client: "同步中", relay: "中转中" }[state.mode] ?? "同步";
      syncText.textContent = label;
    },
    () => {
      syncText.textContent = "同步";
    },
  );
  const edits = new Map();
  await loadWorkbench(panel, false, syncChip, edits);
}

export const memoryDataTab = (panel) => loadMemory(panel, false, (el, mem, reload) => fill(el, dataSection(mem, reload)));
export const memoryPrefsTab = (panel) => loadMemory(panel, false, renderPreferences);

async function loadMemory(panel, refresh, render) {
  const box = h("div", { class: "section" }, h("span", { class: "spinner" }));
  if (!refresh) fill(panel, box);
  let mem;
  try {
    mem = await api("/api/account/memory");
  } catch (err) {
    if (refresh) toast(err.message);
    else fill(box, loadError(err, () => loadMemory(panel, false, render)));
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
async function loadWorkbench(panel, refresh, syncChip, edits) {
  const box = h("div", { class: "section" }, h("span", { class: "spinner" }));
  if (!refresh) fill(panel, box);

  const scopesData = await api("/api/account/memory/scopes").catch(() => null);
  if (viewState.scope.type === "channel" && scopesData && !scopesData.channels?.some((c) => c.id === viewState.scope.id)) {
    viewState.scope = { type: "user", id: "me", name: "个人" };
  }
  if (viewState.scope.type === "bot" && scopesData && !scopesData.bots?.some((b) => b.id === viewState.scope.id)) {
    viewState.scope = { type: "user", id: "me", name: "个人" };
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
    else fill(box, loadError(err, () => loadWorkbench(panel, false, syncChip, edits)));
    return;
  }

  const reload = () => loadWorkbench(panel, true, syncChip, edits);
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

  renderWorkbench(panel, scope, scopesData, state, reload, run, syncChip, edits);
}

function renderScopeStrip(scope, scopesData, onPick) {
  if (!scopesData) return null;
  const chips = [];
  const totalOf = (c) => (c?.core ?? 0) + (c?.active ?? 0);

  const mkChip = (s, glyph, label, count) => {
    const active = scope.type === s.type && (s.type === "user" || scope.id === s.id);
    return h(
      "button",
      {
        type: "button",
        class: `mem-scope-chip${active ? " active" : ""}`,
        onclick: () => {
          if (!active) onPick(s);
        },
      },
      glyph ? icon(glyph) : null,
      h("span", { class: "mem-scope-label" }, label),
      h("span", { class: "mem-scope-count" }, String(count)),
    );
  };

  chips.push(mkChip({ type: "user", id: "me", name: "个人" }, "notebook", "个人", totalOf(scopesData.user?.counts)));
  for (const ch of scopesData.channels ?? []) {
    chips.push(mkChip({ type: "channel", id: ch.id, name: ch.name, isOwner: ch.isOwner }, "chat", `#${ch.name}`, totalOf(ch.counts)));
  }
  for (const b of scopesData.bots ?? []) {
    chips.push(
      mkChip(
        { type: "bot", id: b.id, name: b.name, shared: b.shared, isOwner: b.isOwner },
        "spark",
        b.name,
        totalOf(b.counts),
      ),
    );
  }
  if (chips.length <= 1) return null;
  return h("div", { class: "mem-scope-bar", role: "tablist", "aria-label": "作用域" }, ...chips);
}

function renderWorkbench(panel, scope, scopesData, state, reload, run, syncChip, edits) {
  const ep = scopeApi(scope);
  const activeMode = !ep.supportsProfile
    ? "items"
    : viewState.mode ?? (state.profile?.content ? "profile" : "items");

  const scopeStrip = renderScopeStrip(scope, scopesData, (next) => {
    closeProfileSelection();
    viewState.scope = next;
    viewState.mode = null;
    listState.filter = "";
    listState.kind = "all";
    listState.shown = PAGE;
    edits.clear();
    void reload();
  });

  const modeSeg = ep.supportsProfile
    ? segmented(
        [
          {
            value: "profile",
            label: "综合画像",
            badge: state.unsynthesizedCount > 0
              ? h("i", { class: "mem-dot pending", title: `${state.unsynthesizedCount} 条待合入` })
              : state.profile?.rev
                ? h("span", { class: "mem-seg-num" }, `v${state.profile.rev}`)
                : null,
          },
          {
            value: "items",
            label: "事实台账",
            badge: h("span", { class: "mem-seg-num" }, String(state.items.length)),
          },
        ],
        activeMode,
        (next) => {
          closeProfileSelection();
          viewState.mode = next;
          renderWorkbench(panel, scope, scopesData, state, reload, run, syncChip, edits);
        },
        "mem-mode-seg",
      )
    : null;

  const topBar = h(
    "div",
    { class: "mem-top-bar" },
    modeSeg || h("div", { class: "mem-scope-heading" }, icon("spark"), h("strong", {}, scope.name), h("span", { class: "mem-pill" }, `${state.items.length}`)),
    h("span", { class: "grow" }),
    scope.type === "user" ? syncChip : null,
  );

  const scroller = panel.closest(".settings-body");
  const scrollTop = scroller?.scrollTop ?? 0;

  if (activeMode === "profile") {
    const revWrap = (key, title, load) => lazyDisclosure(key, title, null, load);
    const extras = [
      logDisclosure(scope, reload),
      scope.type === "user" && state.rawMem ? summariesDisclosure(state.rawMem) : null,
    ].filter(Boolean);

    fill(
      panel,
      scopeStrip,
      topBar,
      renderProfileView({
        scope,
        profile: state.profile,
        unsynthesizedCount: state.unsynthesizedCount,
        itemCount: state.items.length,
        ep,
        reload,
        lazySection: revWrap,
      }),
      extras.length ? h("div", { class: "mem-disclosure-group" }, ...extras) : null,
    );
    if (scroller) scroller.scrollTop = scrollTop;
    return;
  }

  // ---------- 事实台账视图 ----------
  let addKind = "fact";
  const newItem = h("input", {
    class: "mem-composer-input",
    maxlength: state.limits.item,
    placeholder: scope.type === "channel" ? `添加 #${scope.name} 记忆，回车保存…` : scope.type === "bot" ? `添加 ${scope.name} 记忆，回车保存…` : "添加一条记忆，回车保存…",
  });
  newItem.dataset.nodirty = "";
  newItem.setAttribute("aria-label", "添加记忆");
  newItem.value = panel.querySelector(".mem-composer-input")?.value ?? "";

  const addBtn = h("button", { type: "button", class: "btn small primary" }, "添加");
  const kindPick = h("div", { class: "segmented-control mem-kind-seg", role: "radiogroup", "aria-label": "类型" });
  const paintKindPick = () => {
    fill(
      kindPick,
      ...["fact", "preference", "constraint"].map((k) =>
        h(
          "button",
          {
            type: "button",
            role: "radio",
            "aria-checked": String(addKind === k),
            class: `${addKind === k ? "active" : ""}${k === "constraint" ? " is-constraint" : ""}`,
            onclick: () => {
              addKind = k;
              paintKindPick();
              newItem.focus();
            },
          },
          KIND_LABELS[k],
        ),
      ),
    );
  };
  paintKindPick();

  const canAdd = !(scope.type === "bot" && scope.shared && !scope.isOwner);
  const composer = canAdd
    ? h("div", { class: "mem-composer", "data-form": "" }, newItem, h("div", { class: "mem-composer-right" }, kindPick, addBtn))
    : null;

  if (composer) {
    newItem.oninput = () => {
      addBtn.disabled = !newItem.value.trim();
      if (addBtn.disabled) markClean(composer);
      else markDirty(composer);
    };
    newItem.oninput();
    addBtn.onclick = run(addBtn, async () => {
      if (!newItem.value.trim()) return false;
      newItem.readOnly = true;
      try {
        await api(ep.addItem(), { method: "POST", body: { text: newItem.value, kind: addKind } });
        newItem.value = "";
        addKind = "fact";
        paintKindPick();
        markClean(composer);
      } finally {
        newItem.readOnly = false;
      }
    });
    newItem.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) addBtn.click();
    };
  }

  const items = [...state.items].sort((a, b) => Math.max(b.updatedAt, b.lastUsedAt ?? 0) - Math.max(a.updatedAt, a.lastUsedAt ?? 0));
  const patchItem = (it, body) => api(ep.patchItem(it.id), { method: "PATCH", body });

  const itemMeta = (it) => {
    const from =
      it.origin === "manual" || it.source === "user"
        ? "手动"
        : it.source === "asked"
          ? "指定"
          : it.source === "auto"
            ? "自动整理"
            : "AI";
    return [
      it.tier === "core" ? (it.locked ? "置顶" : "核心") : "",
      from,
      relTime(it.updatedAt),
      it.observedAt ? `发生 ${dayText(it.observedAt)}` : "",
      it.validUntil ? `至 ${dayText(it.validUntil)}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };

  const canEdit = !(scope.type === "bot" && scope.shared && !scope.isOwner);

  const itemRow = (it) => {
    const kind = it.kind ?? "fact";
    const kindTag = kind !== "fact" ? h("span", { class: `mem-kind-tag kind-${kind}` }, KIND_LABELS[kind]) : null;
    const evCount = it.evidence?.length || (it.sourceConv ? 1 : 0);
    const evBtn = h(
      "button",
      {
        type: "button",
        class: `icon-btn mem-row-icon mem-ev-icon${evCount ? " has-ev" : ""}`,
        title: evCount ? `查看 ${evCount} 处对话来源` : "查看来源与演化",
        "aria-label": "来源追溯",
        onclick: () => openEvidenceDrawer(scope, it.id),
      },
      icon("eye"),
      evCount ? h("span", { class: "mem-ev-num" }, String(evCount)) : null,
    );

    const editBtn = h(
      "button",
      { type: "button", class: "mem-row-text", "data-memory": it.id, "aria-label": "编辑：" + it.text },
      kindTag,
      it.text,
    );
    const main = h("div", { class: "mem-row-main", "data-form": "" }, editBtn, h("div", { class: "mem-row-meta" }, itemMeta(it)));
    const more = canEdit
      ? h(
          "button",
          {
            type: "button",
            class: "icon-btn mem-row-icon",
            "aria-label": "更多操作",
            onclick: () =>
              showMenu(more, [
                { label: it.tier === "core" ? "取消置顶" : "置顶为核心", onclick: run(more, () => patchItem(it, { tier: it.tier === "core" ? "active" : "core" })) },
                {
                  label: "语义类型",
                  children: [
                    { label: "事实", onclick: run(more, () => patchItem(it, { kind: "fact" })) },
                    { label: "偏好", onclick: run(more, () => patchItem(it, { kind: "preference" })) },
                    { label: "禁区（不再提及）", onclick: run(more, () => patchItem(it, { kind: "constraint" })) },
                  ],
                },
                { label: "来源追溯", onclick: () => openEvidenceDrawer(scope, it.id) },
                "sep",
                { label: "归档", onclick: run(more, () => patchItem(it, { tier: "archive" })) },
                { label: "删除", danger: true, onclick: run(more, () => api(ep.deleteItem(it.id, false), { method: "DELETE" })) },
              ]),
          },
          icon("more"),
        )
      : null;

    const actions = h("div", { class: "mem-row-actions" }, evBtn, more);

    const showEditor = (focus) => {
      if (!canEdit) return;
      actions.hidden = true;
      const input = h("textarea", { class: "input", rows: 2, maxlength: state.limits.item });
      input.setAttribute("aria-label", "编辑记忆");
      input.value = edits.get(it.id) ?? it.text;
      input.dataset.nodirty = "";
      const ok = h("button", { type: "button", class: "btn small primary" }, "保存");
      input.oninput = () => {
        edits.set(it.id, input.value);
        ok.disabled = !input.value.trim() || input.value === it.text;
        if (input.value === it.text) markClean(main);
        else markDirty(main);
      };
      input.oninput();
      const cancel = h(
        "button",
        {
          type: "button",
          class: "btn small",
          onclick: () => {
            edits.delete(it.id);
            renderList();
            listBox.querySelector('[data-memory="' + CSS.escape(it.id) + '"]')?.focus({ preventScroll: true });
          },
        },
        "取消",
      );
      ok.onclick = run(ok, async () => {
        input.readOnly = cancel.disabled = true;
        try {
          await patchItem(it, { text: input.value });
          edits.delete(it.id);
          markClean(main);
        } finally {
          input.readOnly = cancel.disabled = false;
        }
      });
      input.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.isComposing && !ok.disabled) {
          e.preventDefault();
          ok.click();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel.click();
        }
      };
      fill(main, input, h("div", { class: "row" }, ok, cancel));
      if (focus) input.focus();
    };
    editBtn.onclick = () => showEditor(true);
    if (edits.has(it.id)) showEditor(false);
    return h("div", { class: `mem-row${it.tier === "core" ? " is-core" : ""}` }, main, actions);
  };

  const kindCounts = { all: items.length, fact: 0, preference: 0, constraint: 0 };
  for (const it of items) {
    const k = it.kind ?? "fact";
    if (k in kindCounts) kindCounts[k]++;
  }

  const filterInput = h("input", { class: "input", placeholder: "搜索记忆…" });
  filterInput.value = listState.filter;
  const searchWrap = h("div", { class: "mem-search" }, icon("search"), filterInput);

  const filterSeg = segmented(
    [
      { value: "all", label: "全部" },
      { value: "fact", label: "事实", badge: kindCounts.fact ? h("span", { class: "mem-seg-num" }, String(kindCounts.fact)) : null },
      { value: "preference", label: "偏好", badge: kindCounts.preference ? h("span", { class: "mem-seg-num" }, String(kindCounts.preference)) : null },
      { value: "constraint", label: "禁区", badge: kindCounts.constraint ? h("span", { class: "mem-seg-num" }, String(kindCounts.constraint)) : null },
    ],
    listState.kind,
    (k) => {
      listState.kind = k;
      listState.shown = PAGE;
      renderWorkbench(panel, scope, scopesData, state, reload, run, syncChip, edits);
    },
    "mem-filter-seg",
  );

  const listBox = h("div", { class: "mem-list-host" });
  const renderList = () => {
    const q = filterInput.value.trim().toLowerCase();
    const hit = items.filter((it) => {
      if (listState.kind !== "all" && (it.kind ?? "fact") !== listState.kind) return false;
      return !q || it.text.toLowerCase().includes(q);
    });
    const visible = hit.slice(0, listState.shown);
    const pinned = items.filter((it) => edits.has(it.id) && !visible.includes(it));
    const rows = [...pinned, ...visible].map(itemRow);
    fill(
      listBox,
      rows.length
        ? h("div", { class: "mem-list" }, ...rows)
        : h("div", { class: "mem-empty-inline" }, q || listState.kind !== "all" ? "无匹配记忆" : "暂无记忆条目"),
      hit.length > listState.shown
        ? h(
            "button",
            { type: "button", class: "btn small mem-load-more", onclick: () => ((listState.shown += PAGE), renderList()) },
            `展开更多（剩余 ${hit.length - listState.shown} 条）`,
          )
        : null,
    );
  };
  filterInput.oninput = () => {
    listState.filter = filterInput.value;
    listState.shown = PAGE;
    renderList();
  };
  renderList();

  const canClear = ep.clearAll && (scope.type === "user" || (scope.type === "channel" && scope.isOwner));
  const clearBtn = canClear
    ? h("button", { type: "button", class: "btn small danger" }, scope.type === "channel" ? "清空群组记忆" : "清空全部个人记忆")
    : null;
  if (clearBtn) {
    clearBtn.onclick = run(clearBtn, async () => {
      const sure = await confirmDialog({
        title: scope.type === "channel" ? `清空 #${scope.name} 的群组记忆？` : "清空全部个人记忆？",
        message:
          scope.type === "channel"
            ? "将删除该群组全部记忆条目、改动记录与综合文档，无法恢复。"
            : "「关于我」、全部个人记忆、综合画像、改动记录与摘要将被彻底删除（不影响 Bot 与群组记忆）。",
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

  const disclosures = [
    otherItemsDisclosure(scope, "归档", "archive", state.counts?.archive ?? 0, reload, run),
    otherItemsDisclosure(scope, "回收站", "trash", state.counts?.trash ?? 0, reload, run),
    logDisclosure(scope, reload),
    scope.type === "user" && state.rawMem ? summariesDisclosure(state.rawMem) : null,
  ].filter(Boolean);

  fill(
    panel,
    scopeStrip,
    topBar,
    coldStart,
    h(
      "div",
      { class: "section mem-ledger-section" },
      composer,
      items.length > 0 ? h("div", { class: "mem-filter-bar" }, searchWrap, filterSeg) : null,
      listBox,
    ),
    h("div", { class: "mem-disclosure-group" }, ...disclosures),
    clearBtn ? h("div", { class: "mem-danger-foot" }, clearBtn) : null,
  );
  if (scroller) scroller.scrollTop = scrollTop;
}

// ---------- 记忆偏好 Tab（以原生开关、分段控制和可视边界矩阵代替大段说明文字） ----------

async function renderPreferences(panel, mem, reload, run) {
  const statusTag = h("span", { class: `status-tag ${mem.enabled ? "ok" : ""}` }, mem.enabled ? "已开启" : "已关闭");
  const enabledSw = nativeSwitch(
    mem.enabled,
    async () => {
      enabledSw.input.disabled = true;
      try {
        await api("/api/account/memory", { method: "PUT", body: { enabled: enabledSw.input.checked } });
        mem.enabled = enabledSw.input.checked;
        statusTag.textContent = mem.enabled ? "已开启" : "已关闭";
        statusTag.className = `status-tag ${mem.enabled ? "ok" : ""}`;
        refreshActions();
        toast(mem.enabled ? "记忆已开启" : "记忆已关闭");
      } catch (err) {
        enabledSw.input.checked = !enabledSw.input.checked;
        toast(err.message);
      } finally {
        enabledSw.input.disabled = false;
      }
    },
    "开启记忆",
  );

  const history = await api("/api/account/history").catch(() => null);
  const chatHistSw = nativeSwitch(
    mem.chatHistory,
    async () => {
      chatHistSw.input.disabled = true;
      try {
        await api("/api/account/memory", { method: "PUT", body: { chatHistory: chatHistSw.input.checked } });
        toast(chatHistSw.input.checked ? "已开启历史聊天检索" : "已关闭历史聊天检索");
      } catch (err) {
        chatHistSw.input.checked = !chatHistSw.input.checked;
        toast(err.message);
      } finally {
        chatHistSw.input.disabled = false;
      }
    },
    "参考历史聊天",
  );

  const clearHistory = h("button", { type: "button", class: "btn small" }, "清空索引");
  clearHistory.onclick = run(clearHistory, async () => {
    const sure = await confirmDialog({
      title: "清空聊天记录索引？",
      message: "仅清空历史检索索引与对话摘要，原对话列表保持不变。",
      confirmText: "清空",
      danger: true,
    });
    if (!sure) return false;
    await api("/api/account/history", { method: "DELETE" });
    toast("已清空索引");
  });

  const about = h("textarea", {
    rows: 4,
    maxlength: mem.limits.about,
    placeholder: "例：深圳后端工程师，常用 TypeScript / SQLite，偏好简洁直接的回答。",
  });
  about.value = mem.about;
  const charCounter = h("span", { class: "mem-row-meta" }, `${about.value.length} / ${mem.limits.about}`);
  about.addEventListener("input", () => {
    charCounter.textContent = `${about.value.length} / ${mem.limits.about}`;
  });
  const saveAbout = saveButton(async () => {
    await api("/api/account/memory", { method: "PUT", body: { about: about.value } });
    toast("已保存「关于我」");
  }, "保存");

  const { box: curate, refreshActions } = curateSection(mem, reload);
  const draft = panel.querySelector('[data-section="about"][data-dirty]');

  fill(
    panel,
    h(
      "div",
      { class: "section" },
      h("div", { class: "mem-pref-head" }, h("h4", {}, "记忆功能", statusTag), enabledSw.el),
      h(
        "div",
        { class: "mem-boundary-grid" },
        h(
          "div",
          { class: "mem-boundary-box" },
          h("div", { class: "mem-boundary-label ok" }, icon("check"), "自动注入"),
          h("div", { class: "mem-boundary-pills" }, h("span", { class: "mem-pill" }, "Web 私聊"), h("span", { class: "mem-pill" }, "飞书私聊"), h("span", { class: "mem-pill" }, "微信私聊")),
        ),
        h(
          "div",
          { class: "mem-boundary-box" },
          h("div", { class: "mem-boundary-label" }, icon("shield"), "严格隔离"),
          h("div", { class: "mem-boundary-pills" }, h("span", { class: "mem-pill" }, "共享 Bot"), h("span", { class: "mem-pill" }, "隔离群组"), h("span", { class: "mem-pill" }, "飞书群聊")),
        ),
      ),
    ),
    draft ||
      h(
        "div",
        { class: "section", "data-section": "about", "data-form": "" },
        h("div", { class: "mem-pref-head" }, h("h4", {}, "关于我", h("span", { class: "mem-pill" }, "始终置顶")), charCounter),
        h("div", { class: "field" }, about),
        h("div", { class: "mem-pref-foot" }, saveAbout),
      ),
    h(
      "div",
      { class: "section mem-auto-section", "data-section": "automatic" },
      curate,
      h("div", { class: "mem-pref-divider" }),
      h(
        "div",
        { class: "mem-pref-row" },
        h(
          "div",
          { class: "mem-pref-row-title" },
          h("strong", {}, "历史聊天索引"),
          history ? h("span", { class: "mem-pill" }, `${history.conversations} 段对话 · ${history.count} 条`) : null,
        ),
        h("div", { class: "mem-pref-row-right" }, clearHistory, chatHistSw.el),
      ),
    ),
  );
}

/** 自动整理 + 定期整顿管道设置 */
function curateSection(mem, reload) {
  const c = { ...mem.curate };
  const box = h("div", { class: "mem-curate-wrap" });
  let refreshActions = () => {};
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
    h(
      "select",
      { onchange: (e) => onchange(e.target.value) },
      options.map(([v, label]) => h("option", { value: v, selected: String(v) === String(value) }, label)),
    );

  const render = () => {
    const whenSeg = segmented(
      [
        { value: "daily", label: "每日汇总" },
        { value: "idle", label: "闲置触发" },
        { value: "manual", label: "仅手动" },
        { value: "off", label: "关闭" },
      ],
      c.when,
      (v) => void save({ when: v }),
    );

    const timing =
      c.when === "idle"
        ? field(
            "闲置时长",
            select(
              c.idleMinutes,
              [10, 30, 60, 120, 240].map((m) => [m, m < 60 ? `${m} 分钟` : `${m / 60} 小时`]),
              (v) => void save({ idleMinutes: Number(v) }),
            ),
          )
        : c.when === "daily"
          ? field(
              "每日触发时间",
              select(
                c.dailyHour,
                Array.from({ length: 24 }, (_, i) => [i, `${String(i).padStart(2, "0")}:00`]),
                (v) => void save({ dailyHour: Number(v) }),
              ),
            )
          : null;

    const scopeSel = select(
      c.scope,
      [
        ["all", "全部对话"],
        ["experts", "指定专家"],
      ],
      (v) => void save({ scope: v, experts: c.experts ?? [] }).then(reload),
    );
    const expertPicks =
      c.when !== "off" && c.scope === "experts"
        ? h(
            "div",
            { class: "mem-expert-chips" },
            expertChoices().map((e) => {
              const on = (c.experts ?? []).includes(e.id);
              return h(
                "button",
                {
                  type: "button",
                  class: `mem-scope-chip${on ? " active" : ""}`,
                  onclick: () => {
                    const next = on ? (c.experts ?? []).filter((x) => x !== e.id) : [...new Set([...(c.experts ?? []), e.id])];
                    void save({ experts: next }).then(reload);
                  },
                },
                `${e.icon ? `${e.icon} ` : ""}${e.name}`,
              );
            }),
          )
        : null;

    const agentSel = select(
      c.agent,
      [
        ["auto", "自动选择"],
        ["claude", "Claude Code"],
        ["codex", "Codex"],
        ["workbuddy", "WorkBuddy"],
        ["pi", "Pi"],
        ["dsh", "dsh"],
        ["omp", "OMP"],
      ],
      (v) => void save({ agent: v, model: "", consolidateModel: "" }),
    );

    const modelField =
      c.when === "off" || c.agent === "auto"
        ? null
        : (() => {
            const sel = h("select", { onchange: (e) => void save({ model: e.target.value }) }, h("option", { value: "" }, c.agent === "claude" ? "默认（Haiku）" : "默认轻量模型"));
            if (c.model) sel.append(h("option", { value: c.model, selected: true }, c.model));
            agentCatalog(c.agent)
              .then((models) => {
                for (const m of models) {
                  if (m.id === "default" || m.id === c.model) continue;
                  sel.append(h("option", { value: m.id }, m.label || m.id));
                }
              })
              .catch(() => sel.append(h("option", { value: "", disabled: true }, "引擎未启用")));
            return field("整理模型", sel);
          })();

    const nowBtn = h(
      "button",
      { type: "button", class: "btn small" },
      "立即整理",
      mem.pending ? h("span", { class: "mem-pill" }, String(mem.pending)) : null,
    );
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
              ? `已整理 ${r.conversations} 段对话（+${r.added.length} / ~${r.updated.length} / -${r.removed}）`
              : "暂无待整理对话",
        );
        await reload();
      } catch (err) {
        toast(err.message);
      } finally {
        nowBtn.removeAttribute("aria-busy");
        refreshActions();
        fill(nowBtn, "立即整理", mem.pending ? h("span", { class: "mem-pill" }, String(mem.pending)) : null);
      }
    };

    const last = mem.lastCuration;
    const lastChip = last
      ? last.error
        ? h("span", { class: "status-tag bad", title: last.error }, `失败 · ${relTime(last.at)}`)
        : h("span", { class: "mem-row-meta" }, `${relTime(last.at)} · ${last.conversations} 段对话 (+${last.added.length} / ~${last.updated.length})`)
      : h("span", { class: "mem-row-meta" }, "尚未运行");

    const consSeg = segmented(
      [
        { value: "weekly", label: "每周" },
        { value: "monthly", label: "每月" },
        { value: "manual", label: "仅手动" },
        { value: "off", label: "关闭" },
      ],
      c.consolidateWhen || "weekly",
      (v) => void save({ consolidateWhen: v }),
    );

    const consModelField =
      c.agent === "auto" || (c.consolidateWhen || "weekly") === "off"
        ? null
        : (() => {
            const sel = h("select", { onchange: (e) => void save({ consolidateModel: e.target.value }) }, h("option", { value: "" }, "沿用整理模型"));
            if (c.consolidateModel) sel.append(h("option", { value: c.consolidateModel, selected: true }, c.consolidateModel));
            agentCatalog(c.agent)
              .then((models) => {
                for (const m of models) {
                  if (m.id === "default" || m.id === c.consolidateModel) continue;
                  sel.append(h("option", { value: m.id }, m.label || m.id));
                }
              })
              .catch(() => sel.append(h("option", { value: "", disabled: true }, "引擎未启用")));
            return field("整顿与画像模型", sel);
          })();

    const consBtn = h("button", { type: "button", class: "btn small" }, "立即整顿");
    refreshActions = () => {
      nowBtn.disabled = c.when === "off" || !mem.enabled || nowBtn.hasAttribute("aria-busy");
      consBtn.disabled = !mem.enabled || consBtn.hasAttribute("aria-busy");
    };
    refreshActions();
    consBtn.onclick = async () => {
      consBtn.setAttribute("aria-busy", "true");
      consBtn.disabled = true;
      consBtn.textContent = "整顿中…";
      try {
        const r = await api("/api/account/memory/consolidate", { method: "POST" });
        const changes = (r.merged ?? 0) + (r.updated ?? 0) + (r.archived ?? 0) + (r.removed ?? 0);
        toast(
          r.error
            ? `整顿失败：${r.error}`
            : r.skipped
              ? r.skipped
              : changes
                ? `整顿完成：${r.before} → ${r.after} 条`
                : `记忆已很整洁（${r.before} 条）`,
        );
        await reload();
      } catch (err) {
        toast(err.message);
      } finally {
        consBtn.removeAttribute("aria-busy");
        refreshActions();
        consBtn.textContent = "立即整顿";
      }
    };

    const lastCons = mem.lastConsolidation;
    const lastConsChip = lastCons
      ? lastCons.error
        ? h("span", { class: "status-tag bad", title: lastCons.error }, `失败 · ${relTime(lastCons.at)}`)
        : h("span", { class: "mem-row-meta" }, `${relTime(lastCons.at)} · ${lastCons.before} → ${lastCons.after} 条`)
      : h("span", { class: "mem-row-meta" }, "尚未运行");

    const gridFields = [timing, c.when !== "off" ? field("对话范围", scopeSel) : null, c.when !== "off" ? field("执行引擎", agentSel) : null, modelField].filter(Boolean);

    fill(
      box,
      h("div", { class: "mem-pref-head" }, h("h4", {}, "自动整理"), whenSeg),
      gridFields.length ? h("div", { class: "mem-pref-grid" }, ...gridFields) : null,
      expertPicks,
      h("div", { class: "mem-action-strip" }, nowBtn, lastChip),
      h("div", { class: "mem-pref-divider" }),
      h("div", { class: "mem-pref-head" }, h("h4", {}, "定期整顿与画像"), consSeg),
      consModelField ? h("div", { class: "mem-pref-grid" }, consModelField) : null,
      h("div", { class: "mem-action-strip" }, consBtn, lastConsChip),
    );
  };
  render();
  return { box, refreshActions: () => refreshActions() };
}
