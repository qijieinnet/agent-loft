import { h, fill, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { createMemoSearch, recentFiles, trashDir } from "./memo-find.js";

const parent = path => path.split("/").slice(0, -1).join("/");
const name = path => path.split("/").pop();
const ancestorsOf = path => {
  const parts = String(path || "").split("/").filter(Boolean);
  const out = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
};
const DRAG_MIME = "application/x-agent-loft-memo";
const HOVER_EXPAND_MS = 550;

export function createMemoList({
  endpoint,
  shelfKey,
  canWrite,
  currentFile,
  onOpen,
  onMenu,
  onFolderMenu,
  onNewFolder,
  onMoveItem,
  onEnableIndex,
}) {
  const query = h("input", {
    id: "memo-query", type: "text", role: "searchbox", enterkeyhint: "search", class: "input",
    placeholder: "搜索笔记", "aria-label": "搜索笔记", maxlength: 512,
  });
  const searchToggle = h("button", {
    type: "button", class: "icon-btn memo-search-toggle", title: "搜索笔记", "aria-label": "搜索笔记",
    "aria-expanded": "false", "aria-controls": "memo-query", onclick: openSearch,
  }, icon("search"));
  const cancel = h("button", { type: "button", hidden: true, "aria-label": "取消搜索", onclick: stopSearch }, "取消");
  const searchBar = h("div", { class: "memo-search-bar" }, searchToggle, h("label", {}, icon("search"), query), cancel);
  const viewTabs = h("div", { class: "memo-view-tabs segmented-control", role: "group", "aria-label": "浏览方式" });
  const section = h("div", { class: "memo-list-heading" });
  const rootDrop = h("div", { class: "memo-root-drop", hidden: true }, icon("folder"), h("span", {}, "移至根目录"));
  const entries = h("div", { class: "memo-entries" });
  const tree = h("nav", { class: "memo-tree", id: "memo-tree", "aria-label": "笔记列表" }, rootDrop, entries);

  const positions = new Map();
  const cache = new Map(); // dir -> { entries, next, loading, error }
  const expanded = new Set();

  let mode = "tree"; // "tree" | "recent" | "tags" | "tasks"
  let activeDir = "", activeTag = "", showDoneTasks = false, sortBy = "name";
  let search, listLoad, origin, restoreTop = 0, treeGen = 0;
  let dragItem = null, dropTargetDir = null, hoverExpandTimer = null, hoverExpandDir = null;
  let loadedExpandedKey = "";

  const location = () => mode + ":" + activeTag;

  // ---------- 展开状态持久化 ----------

  function expandedStorageKey() {
    const key = shelfKey();
    return key ? key + ".treeExpanded" : "";
  }

  function loadExpandedState() {
    const k = expandedStorageKey();
    if (!k || k === loadedExpandedKey) return;
    loadedExpandedKey = k;
    expanded.clear();
    try {
      const saved = JSON.parse(localStorage.getItem(k));
      if (Array.isArray(saved)) {
        for (const dir of saved) if (typeof dir === "string" && dir) expanded.add(dir);
      }
    } catch { /* ignore */ }
  }

  function saveExpandedState() {
    const k = expandedStorageKey();
    if (!k) return;
    try { localStorage.setItem(k, JSON.stringify([...expanded].slice(0, 300))); }
    catch { /* ignore */ }
  }

  // ---------- 搜索 ----------

  function setSearching(active) {
    searchBar.classList.toggle("is-searching", active);
    searchToggle.setAttribute("aria-expanded", String(active));
    cancel.hidden = !active;
  }

  function openSearch() {
    startSearch();
    query.focus({ preventScroll: true });
  }

  function startSearch() {
    if (search) return;
    restoreTop = tree.scrollTop;
    search = createMemoSearch({ endpoint, key: shelfKey(), query, onOpen: pick, onEnableIndex });
    viewTabs.hidden = section.hidden = entries.hidden = true;
    rootDrop.hidden = true;
    setSearching(true);
    tree.append(search.root);
    tree.scrollTop = 0;
  }

  function stopSearch() {
    if (!search) return;
    search.destroy();
    search.root.remove();
    search = null;
    query.value = "";
    viewTabs.hidden = section.hidden = entries.hidden = false;
    setSearching(false);
    render(restoreTop);
    const target = searchToggle.getClientRects().length ? searchToggle : section.querySelector("button");
    target?.focus({ preventScroll: true });
  }

  query.addEventListener("focus", startSearch);
  query.addEventListener("input", startSearch);
  function exitSearch(e) {
    if (e.key === "Escape" && search && !e.isComposing) { e.preventDefault(); stopSearch(); }
  }
  searchBar.addEventListener("keydown", exitSearch);
  tree.addEventListener("keydown", exitSearch);

  // ---------- 选中与高亮 ----------

  function pick(hit, button = document.activeElement) {
    origin = button;
    if (hit?.path) activeDir = parent(hit.path);
    return onOpen(hit, button);
  }

  function focusOrigin() {
    const target = origin?.isConnected && tree.contains(origin) && origin.getClientRects().length ? origin :
      (search ? tree.querySelector(".memo-found") : entries.querySelector(".memo-row.selected")) || section.querySelector("button");
    target?.focus({ preventScroll: true });
  }

  function highlight() {
    const current = currentFile();
    for (const row of entries.querySelectorAll(".memo-row[data-path]")) {
      const active = !row.dataset.directory && row.dataset.path === current;
      row.classList.toggle("selected", active);
      if (active) row.setAttribute("aria-current", "page");
      else row.removeAttribute("aria-current");
    }
  }

  // ---------- 拖拽移动（Obsidian 风格文件树） ----------

  function canDropTo(src, targetDir) {
    if (!src || !canWrite() || !onMoveItem) return false;
    if (typeof targetDir !== "string") return false;
    if (parent(src.path) === targetDir) return false;
    if (src.directory && (targetDir === src.path || targetDir.startsWith(src.path + "/"))) return false;
    return true;
  }

  function clearHoverExpand() {
    if (hoverExpandTimer) clearTimeout(hoverExpandTimer);
    hoverExpandTimer = null;
    hoverExpandDir = null;
  }

  function clearDropHighlight() {
    clearHoverExpand();
    dropTargetDir = null;
    rootDrop.classList.remove("drop-target");
    entries.classList.remove("drop-root");
    for (const el of entries.querySelectorAll(".drop-target")) el.classList.remove("drop-target");
  }

  function patchBranchDom(dir) {
    const branch = entries.querySelector(`.memo-tree-branch[data-branch="${CSS.escape(dir)}"]`);
    if (!branch) return false;
    const isOpen = expanded.has(dir);
    const depth = Number(branch.dataset.depth || 0);
    const btn = branch.querySelector(`:scope > .memo-tree-item > .memo-tree-row`);
    if (btn) {
      btn.setAttribute("aria-expanded", String(isOpen));
      btn.querySelector(".memo-tree-chevron")?.classList.toggle("open", isOpen);
      const icons = btn.querySelectorAll(":scope > span");
      if (icons[1]) icons[1].replaceWith(icon(isOpen ? "folderOpen" : "folder"));
    }
    let kids = branch.querySelector(":scope > .memo-tree-children");
    if (isOpen) {
      if (!kids) {
        kids = h("div", { class: "memo-tree-children", role: "group" });
        branch.append(kids);
      }
      fill(kids, buildTreeNodes(dir, depth + 1));
      highlight();
    } else {
      kids?.remove();
    }
    return true;
  }

  function setDropHighlight(targetDir) {
    if (dropTargetDir === targetDir) return;
    clearDropHighlight();
    dropTargetDir = targetDir;
    if (targetDir === "") {
      rootDrop.classList.add("drop-target");
      entries.classList.add("drop-root");
      return;
    }
    const branch = entries.querySelector(`.memo-tree-branch[data-branch="${CSS.escape(targetDir)}"]`);
    if (branch) branch.classList.add("drop-target");
    if (!expanded.has(targetDir)) {
      hoverExpandDir = targetDir;
      hoverExpandTimer = setTimeout(() => {
        if (!dragItem || hoverExpandDir !== targetDir) return;
        expanded.add(targetDir);
        saveExpandedState();
        if (!patchBranchDom(targetDir)) drawTree();
        if (!cache.has(targetDir)) void fetchDir(targetDir, "", treeGen);
      }, HOVER_EXPAND_MS);
    }
  }

  const onWindowDragEnd = () => {
    if (dragItem) cleanupDrag();
  };

  function cleanupDrag() {
    clearDropHighlight();
    dragItem = null;
    rootDrop.hidden = true;
    tree.classList.remove("is-dragging");
    window.removeEventListener("dragend", onWindowDragEnd);
    for (const el of entries.querySelectorAll(".dragging")) el.classList.remove("dragging");
  }

  function resolveDropDir(target) {
    if (!(target instanceof Element)) return "";
    if (target.closest(".memo-root-drop")) return "";
    const branch = target.closest(".memo-tree-branch");
    if (branch) return branch.dataset.branch || "";
    return "";
  }

  tree.addEventListener("dragover", e => {
    if (!dragItem || mode !== "tree" || search) return;
    const targetDir = resolveDropDir(e.target);
    if (!canDropTo(dragItem, targetDir)) {
      clearDropHighlight();
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    setDropHighlight(targetDir);
  });

  tree.addEventListener("dragleave", e => {
    if (!dragItem) return;
    if (!e.relatedTarget || !tree.contains(e.relatedTarget)) clearDropHighlight();
  });

  tree.addEventListener("drop", e => {
    if (!dragItem || mode !== "tree" || search) return;
    const targetDir = resolveDropDir(e.target);
    const moving = dragItem;
    const allowed = canDropTo(moving, targetDir);
    cleanupDrag();
    if (!allowed) return;
    e.preventDefault();
    e.stopPropagation();
    void onMoveItem({ from: moving.path, toDir: targetDir, directory: moving.directory });
  });

  tree.addEventListener("dragend", () => {
    if (dragItem) cleanupDrag();
  });

  function bindDrag(rowEl, path, directory) {
    if (!canWrite() || !onMoveItem) return;
    rowEl.draggable = true;
    rowEl.addEventListener("dragstart", e => {
      if (e.target instanceof Element && e.target.closest(".memo-row-more")) {
        e.preventDefault();
        return;
      }
      dragItem = { path, directory };
      tree.classList.add("is-dragging");
      rowEl.classList.add("dragging");
      window.addEventListener("dragend", onWindowDragEnd, { once: true });
      if (parent(path)) rootDrop.hidden = false;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        try {
          e.dataTransfer.setData(DRAG_MIME, JSON.stringify(dragItem));
          e.dataTransfer.setData("text/plain", path);
        } catch { /* ignore */ }
      }
    });
  }

  // ---------- 树数据加载与渲染 ----------

  function sortItems(items) {
    return [...items].sort((a, b) => {
      if (a.directory !== b.directory) return Number(b.directory) - Number(a.directory);
      if (sortBy === "mtime") return (b.mtime ?? 0) - (a.mtime ?? 0) || a.name.localeCompare(b.name, "zh-CN", { numeric: true });
      return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
    });
  }

  async function fetchDir(dir, cursor = "", gen = treeGen) {
    const existing = cache.get(dir);
    const node = existing && cursor
      ? { ...existing, loading: true, error: "" }
      : { entries: existing?.entries ?? [], next: "", loading: true, error: "" };
    const repaintDir = () => {
      if (mode !== "tree" || search) return;
      if (dragItem && dir && patchBranchDom(dir)) return;
      drawTree();
    };
    cache.set(dir, node);
    repaintDir();
    try {
      const page = await api(endpoint("tree", dir, cursor), { signal: listLoad?.signal });
      if (gen !== treeGen || listLoad?.signal.aborted) return;
      const incoming = [];
      for (const item of page.entries) {
        const p = dir ? dir + "/" + item.name : item.name;
        if (p !== trashDir) incoming.push(item);
      }
      const prevList = cursor ? (cache.get(dir)?.entries ?? []) : [];
      const seen = new Set(prevList.map(i => (i.directory ? "d:" : "f:") + i.name));
      const merged = [...prevList];
      for (const item of incoming) {
        const k = (item.directory ? "d:" : "f:") + item.name;
        if (!seen.has(k)) { seen.add(k); merged.push(item); }
      }
      cache.set(dir, { entries: merged, next: page.next || "", loading: false, error: "" });
      repaintDir();
    } catch (err) {
      if (gen !== treeGen || listLoad?.signal.aborted) return;
      if (err.status === 404 && dir) {
        expanded.delete(dir);
        cache.delete(dir);
        saveExpandedState();
      } else {
        cache.set(dir, { entries: node.entries, next: node.next, loading: false, error: err.message });
      }
      repaintDir();
    }
  }

  function toggleFolder(dir) {
    if (expanded.has(dir)) {
      expanded.delete(dir);
      if (activeDir === dir || activeDir.startsWith(dir + "/")) activeDir = parent(dir);
      saveExpandedState();
      drawTree();
    } else {
      expanded.add(dir);
      activeDir = dir;
      saveExpandedState();
      drawTree();
      const cached = cache.get(dir);
      if (!cached || (!cached.loading && cached.error)) {
        void fetchDir(dir, "", treeGen);
      }
    }
  }

  function buildTreeNodes(dir, depth) {
    const node = cache.get(dir);
    if (!node) return [h("div", { class: "memo-list-info memo-tree-msg", role: "status" }, "正在读取…")];
    const items = sortItems(node.entries);
    const out = [];
    for (const item of items) {
      const itemPath = dir ? dir + "/" + item.name : item.name;
      if (item.directory) {
        const isOpen = expanded.has(itemPath);
        const btn = h("button", {
          type: "button",
          class: "memo-row memo-tree-row",
          title: itemPath,
          "data-path": itemPath,
          "data-directory": "1",
          "aria-expanded": String(isOpen),
          onclick: () => toggleFolder(itemPath),
        },
        h("span", { class: "memo-tree-chevron" + (isOpen ? " open" : ""), "aria-hidden": "true" }, icon("caret")),
        icon(isOpen ? "folderOpen" : "folder"),
        h("span", { class: "memo-row-text" }, h("span", {}, item.name)));
        const more = canWrite() && onFolderMenu ? h("button", {
          type: "button",
          class: "icon-btn memo-row-more",
          "aria-label": item.name + "文件夹的更多操作",
          onclick: e => { e.stopPropagation(); onFolderMenu(e.currentTarget, itemPath); },
        }, icon("more")) : null;
        const row = h("div", {
          class: "memo-list-row memo-tree-item is-folder" + (activeDir === itemPath ? " active-dir" : ""),
          "data-dir-row": itemPath,
          oncontextmenu: e => {
            if (!canWrite() || !onFolderMenu) return;
            e.preventDefault();
            onFolderMenu(more || btn, itemPath);
          },
        }, btn, more);
        bindDrag(row, itemPath, true);
        const branch = h("div", {
          class: "memo-tree-branch" + (dropTargetDir === itemPath ? " drop-target" : ""),
          "data-branch": itemPath,
          "data-depth": String(depth),
        }, row);
        if (isOpen) {
          branch.append(h("div", { class: "memo-tree-children", role: "group" }, buildTreeNodes(itemPath, depth + 1)));
        }
        out.push(branch);
      } else {
        const label = item.name.replace(/\.(md|markdown)$/i, "");
        const btn = h("button", {
          type: "button",
          class: "memo-row memo-tree-row",
          title: itemPath,
          "data-path": itemPath,
          onclick: e => pick({ path: itemPath }, e.currentTarget),
        },
        h("span", { class: "memo-tree-spacer", "aria-hidden": "true" }),
        icon("file"),
        h("span", { class: "memo-row-text" }, h("span", {}, label)));
        const more = h("button", {
          type: "button",
          class: "icon-btn memo-row-more",
          "aria-label": item.name + "的更多操作",
          onclick: e => { e.stopPropagation(); onMenu(e.currentTarget, itemPath); },
        }, icon("more"));
        const row = h("div", {
          class: "memo-list-row memo-tree-item is-file",
          oncontextmenu: e => {
            if (!onMenu) return;
            e.preventDefault();
            onMenu(more || btn, itemPath);
          },
        }, btn, more);
        bindDrag(row, itemPath, false);
        out.push(row);
      }
    }
    if (node.loading && !items.length) {
      out.push(h("div", { class: "memo-list-info memo-tree-msg", role: "status" }, "正在读取…"));
    } else if (node.error) {
      out.push(h("div", { class: "memo-list-info memo-tree-msg" },
        node.error + " ",
        h("button", { type: "button", class: "memo-folder-link", onclick: () => void fetchDir(dir, node.next, treeGen) }, "重试")));
    } else if (!items.length && !node.next) {
      out.push(h("p", { class: "memo-list-info memo-tree-msg" }, dir ? "空文件夹" : "暂无文件"));
    }
    if (node.next) {
      out.push(h("button", {
        type: "button",
        class: "btn small memo-tree-more",
        disabled: node.loading,
        onclick: () => void fetchDir(dir, node.next, treeGen),
      }, node.loading ? "加载中…" : "加载更多"));
    }
    return out;
  }

  function treeActions() {
    if (mode !== "tree" || search) return [];
    return [
      { label: "新建文件夹", symbol: "folderPlus", action: canWrite() ? onNewFolder : null },
      { label: sortBy === "name" ? "按修改时间排序" : "按名称排序", symbol: "outline", action: () => {
        sortBy = sortBy === "name" ? "mtime" : "name";
        drawTree();
      } },
      { label: "折叠全部文件夹", symbol: "shrink", action: expanded.size ? () => {
        expanded.clear();
        activeDir = "";
        saveExpandedState();
        drawTree();
      } : null },
    ];
  }

  function drawTree() {
    if (mode !== "tree" || search) return;
    const prevTop = tree.scrollTop;
    fill(section);
    entries.classList.add("is-tree");
    fill(entries, buildTreeNodes("", 0));
    highlight();
    if (dragItem) {
      const el = entries.querySelector(`.memo-tree-row[data-path="${CSS.escape(dragItem.path)}"]`)?.closest(".memo-tree-item");
      if (el) el.classList.add("dragging");
      if (dropTargetDir === "") {
        rootDrop.classList.add("drop-target");
        entries.classList.add("drop-root");
      } else if (dropTargetDir) {
        entries.querySelector(`.memo-tree-branch[data-branch="${CSS.escape(dropTargetDir)}"]`)?.classList.add("drop-target");
      }
    }
    tree.scrollTop = prevTop;
  }

  function renderTreeView(top, reloadDirs = true) {
    loadExpandedState();
    const current = currentFile();
    if (current) {
      let changed = false;
      for (const anc of ancestorsOf(current)) {
        if (!expanded.has(anc)) { expanded.add(anc); changed = true; }
      }
      if (changed) saveExpandedState();
    }
    const gen = ++treeGen;
    const dirsToLoad = ["", ...[...expanded].sort((a, b) => a.length - b.length)];
    drawTree();
    tree.scrollTop = top;
    if (reloadDirs) {
      for (const dir of dirsToLoad) void fetchDir(dir, "", gen);
    } else {
      for (const dir of dirsToLoad) {
        if (!cache.has(dir)) void fetchDir(dir, "", gen);
      }
    }
  }

  // ---------- 扁平列表行（用于最近 / 标签） ----------

  function flatFileRow(path, context, metaText = "") {
    const title = name(path);
    const label = title.replace(/\.(md|markdown)$/i, "");
    const sub = [context ? (parent(path) || "根目录") : "", metaText].filter(Boolean).join(" · ");
    const btn = h("button", {
      type: "button", class: "memo-row", title: path,
      "data-path": path,
      onclick: e => pick({ path }, e.currentTarget),
    },
    icon("file"),
    h("span", { class: "memo-row-text" }, h("span", {}, label), sub ? h("small", {}, sub) : null));
    const more = h("button", {
      type: "button", class: "icon-btn memo-row-more",
      "aria-label": title + "的更多操作", onclick: e => onMenu(e.currentTarget, path),
    }, icon("more"));
    return h("div", { class: "memo-list-row" }, btn, more);
  }

  // ---------- 顶部视图 Tabs ----------

  function renderTabs() {
    const tabs = [
      ["tree", "文件"],
      ["recent", "最近"],
      ["tags", "标签"],
      ["tasks", "待办"],
    ];
    fill(viewTabs, tabs.map(([id, label]) => h("button", {
      type: "button",
      class: "memo-tab" + (mode === id ? " active" : ""),
      "aria-pressed": String(mode === id),
      onclick: () => {
        if (mode === id) return;
        positions.set(location(), tree.scrollTop);
        mode = id;
        if (id !== "tags") activeTag = "";
        render(positions.get(location()) || 0, false);
      },
    }, label)));
  }

  // ---------- 标签 / 待办 / 最近 ----------

  function renderTags(request) {
    entries.classList.remove("is-tree");
    fill(section,
      activeTag ? h("button", { type: "button", class: "icon-btn", "aria-label": "返回标签列表", onclick: () => { activeTag = ""; render(0); } }, icon("back")) : null,
      h("h2", {}, activeTag ? "#" + activeTag : "标签"),
    );
    fill(entries, h("div", { class: "memo-list-info", role: "status" }, "正在读取标签…"));
    void (async () => {
      try {
        if (activeTag) {
          const data = await api(endpoint("tag") + "&tag=" + encodeURIComponent(activeTag), { signal: request.signal });
          if (request.signal.aborted) return;
          if (!data.hits.length) { fill(entries, h("p", { class: "memo-list-info" }, "该标签下暂无笔记")); return; }
          fill(entries, data.hits.map(hit => flatFileRow(hit.path, true, hit.mtime ? relTime(hit.mtime) : "")));
          highlight();
          return;
        }
        const meta = await api(endpoint("meta"), { signal: request.signal });
        if (request.signal.aborted) return;
        if (!meta.ready) {
          fill(entries, h("div", { class: "memo-list-info memo-fields" },
            h("p", {}, meta.indexEnabled ? "全文索引正在建立中，稍后即可查看标签。" : "开启全文索引后可自动提取所有 #标签 与待办。"),
            !meta.indexEnabled && onEnableIndex ? h("button", {
              type: "button", class: "btn small primary",
              onclick: async () => { await onEnableIndex(); render(0); },
            }, "开启全文索引") : null,
          ));
          return;
        }
        if (!meta.tags.length) {
          fill(entries, h("p", { class: "memo-list-info" }, "暂无标签。在笔记中写入 #标签 即可自动归类。"));
          return;
        }
        fill(entries, h("div", { class: "memo-tag-cloud" }, meta.tags.map(t =>
          h("button", {
            type: "button", class: "memo-tag-chip",
            onclick: () => { activeTag = t.tag; render(0); },
          }, `#${t.tag}`, h("span", { class: "memo-tag-count" }, t.count)))));
      } catch (err) {
        if (!request.signal.aborted) fill(entries, h("p", { class: "memo-list-info" }, err.message));
      }
    })();
  }

  function renderTasks(request) {
    entries.classList.remove("is-tree");
    const toggleDone = h("button", {
      type: "button", class: "memo-folder-link",
      onclick: () => { showDoneTasks = !showDoneTasks; render(0); },
    }, showDoneTasks ? "仅看未完成" : "含已完成");
    fill(section, h("h2", {}, "全局待办"), toggleDone);
    fill(entries, h("div", { class: "memo-list-info", role: "status" }, "正在汇总待办…"));
    void (async () => {
      try {
        const data = await api(endpoint("tasks") + "&done=" + (showDoneTasks ? "1" : "0"), { signal: request.signal });
        if (request.signal.aborted) return;
        if (!data.ready) {
          fill(entries, h("div", { class: "memo-list-info memo-fields" },
            h("p", {}, "开启全文索引后可自动汇总全库 - [ ] 待办事项。"),
            onEnableIndex ? h("button", {
              type: "button", class: "btn small primary",
              onclick: async () => { await onEnableIndex(); render(0); },
            }, "开启全文索引") : null,
          ));
          return;
        }
        if (!data.items.length) {
          fill(entries, h("p", { class: "memo-list-info" }, showDoneTasks ? "暂无待办事项" : "所有待办已完成"));
          return;
        }
        fill(entries, data.items.map(item => {
          const noteName = name(item.path).replace(/\.(md|markdown)$/i, "");
          return h("button", {
            type: "button", class: "memo-task-row" + (item.done ? " done" : ""),
            title: `${item.path} (第 ${item.line} 行)`,
            onclick: e => pick({ path: item.path, needle: item.text.slice(0, 32) }, e.currentTarget),
          },
          h("span", { class: "memo-task-box", "aria-hidden": "true" }, item.done ? "☑" : "☐"),
          h("span", { class: "memo-row-text" },
            h("span", {}, item.text),
            h("small", {}, `${noteName} · 第 ${item.line} 行`)));
        }));
      } catch (err) {
        if (!request.signal.aborted) fill(entries, h("p", { class: "memo-list-info" }, err.message));
      }
    })();
  }

  function renderRecent(top) {
    entries.classList.remove("is-tree");
    fill(section, h("h2", {}, "最近笔记"));
    const recent = recentFiles(shelfKey());
    if (!recent.length) {
      fill(entries, h("p", { class: "memo-list-info" }, "暂无最近打开的笔记"));
      return;
    }
    const names = new Set(), duplicates = new Set();
    for (const p of recent) {
      if (names.has(name(p))) duplicates.add(name(p));
      names.add(name(p));
    }
    fill(entries, recent.map(p => flatFileRow(p, duplicates.has(name(p)))));
    highlight();
    tree.scrollTop = top;
  }

  // ---------- 渲染入口与外部 API ----------

  function render(top = tree.scrollTop, reloadDirs = true) {
    listLoad?.abort();
    cleanupDrag();
    renderTabs();
    const request = listLoad = new AbortController();
    if (mode === "tags") { renderTags(request); return; }
    if (mode === "tasks") { renderTasks(request); return; }
    if (mode === "recent") { renderRecent(top); return; }
    renderTreeView(top, reloadDirs);
  }

  function navigate(to) {
    positions.set(location(), tree.scrollTop);
    if (to === null) {
      mode = "recent";
      render(positions.get(location()) || 0);
      return;
    }
    mode = "tree";
    activeDir = to || "";
    if (to) {
      loadExpandedState();
      for (const anc of ancestorsOf(to)) expanded.add(anc);
      expanded.add(to);
      saveExpandedState();
    }
    render(positions.get(location()) || 0, true);
  }

  function reveal(filePath) {
    if (!filePath) return;
    activeDir = parent(filePath);
    loadExpandedState();
    const ancs = ancestorsOf(filePath);
    let added = false;
    for (const anc of ancs) {
      if (!expanded.has(anc)) { expanded.add(anc); added = true; }
    }
    if (added) saveExpandedState();
    if (mode !== "tree" || search) {
      highlight();
      return;
    }
    if (added) {
      drawTree();
      for (const anc of ancs) {
        if (!cache.has(anc)) void fetchDir(anc, "", treeGen);
      }
    } else {
      highlight();
    }
    const row = entries.querySelector(`.memo-row[data-path="${CSS.escape(filePath)}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }

  function relocateExpanded(fromDir, toDir) {
    loadExpandedState();
    const next = new Set();
    const prefix = fromDir + "/";
    for (const dir of expanded) {
      if (dir === fromDir) { if (toDir) next.add(toDir); }
      else if (dir.startsWith(prefix)) { if (toDir) next.add(toDir + dir.slice(fromDir.length)); }
      else next.add(dir);
    }
    if (toDir) {
      for (const anc of ancestorsOf(toDir)) next.add(anc);
    }
    expanded.clear();
    for (const dir of next) expanded.add(dir);
    if (activeDir === fromDir) activeDir = toDir || "";
    else if (activeDir.startsWith(prefix)) activeDir = toDir ? toDir + activeDir.slice(fromDir.length) : "";
    saveExpandedState();
  }

  function expandDir(dir) {
    if (!dir) return;
    loadExpandedState();
    let changed = false;
    for (const anc of ancestorsOf(dir)) {
      if (!expanded.has(anc)) { expanded.add(anc); changed = true; }
    }
    if (!expanded.has(dir)) { expanded.add(dir); changed = true; }
    if (changed) saveExpandedState();
  }

  function destroy() {
    listLoad?.abort();
    cleanupDrag();
    search?.destroy();
    search?.root.remove();
    search = null;
    query.value = "";
    setSearching(false);
    viewTabs.hidden = section.hidden = entries.hidden = false;
    rootDrop.hidden = true;
    positions.clear();
    cache.clear();
    expanded.clear();
    loadedExpandedKey = "";
    treeGen++;
    mode = "tree";
    activeDir = "";
    origin = null;
    activeTag = "";
  }

  return {
    treeActions, tree, viewTabs, section, searchBar, openSearch, focusOrigin, highlight, destroy,
    refresh: () => { if (search) search.refresh(true); else render(tree.scrollTop, true); },
    refreshFavorites: () => {
      if (search) search.refresh();
      else if (mode === "recent") renderRecent(tree.scrollTop);
    },
    navigate,
    reveal,
    expandDir,
    relocateExpanded,
    directory: () => {
      if (search || mode !== "tree") return "";
      if (activeDir) return activeDir;
      const cur = currentFile();
      return cur ? parent(cur) : "";
    },
    reset: () => { destroy(); render(0, true); },
  };
}
