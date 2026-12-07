import { h, fill, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { createMemoSearch, recentFiles, trashDir } from "./memo-find.js";

const parent = path => path.split("/").slice(0, -1).join("/");
const name = path => path.split("/").pop();

export function createMemoList({ endpoint, shelfKey, canWrite, currentFile, onOpen, onMenu, onFolderMenu, onNewFolder, onEnableIndex }) {
  const query = h("input", { type: "search", class: "input", placeholder: "搜索笔记", "aria-label": "搜索笔记", maxlength: 512 });
  const cancel = h("button", { type: "button", hidden: true, "aria-label": "取消搜索", onclick: stopSearch }, "取消");
  const searchBar = h("div", { class: "memo-search-bar" }, h("label", {}, icon("search"), query), cancel);
  const viewTabs = h("div", { class: "memo-view-tabs", role: "group", "aria-label": "浏览方式" });
  const section = h("div", { class: "memo-list-heading" });
  const crumbs = h("div", { class: "memo-crumbs", hidden: true });
  const entries = h("div", { class: "memo-entries" });
  const tree = h("nav", { class: "memo-tree", id: "memo-tree", "aria-label": "笔记列表" }, crumbs, entries);
  const positions = new Map();
  let mode = "recent"; // "recent" | "folder" | "tags" | "tasks"
  let folder = null, activeTag = "", showDoneTasks = false, sortBy = "name";
  let search, directoryLoad, origin, restoreTop = 0;
  const location = () => mode === "folder" ? "folder:" + (folder || "") : mode + ":" + activeTag;

  function startSearch() {
    if (search) return;
    restoreTop = tree.scrollTop;
    search = createMemoSearch({ endpoint, key: shelfKey(), query, onOpen: pick, onEnableIndex });
    viewTabs.hidden = section.hidden = crumbs.hidden = entries.hidden = true;
    cancel.hidden = false;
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
    cancel.hidden = true;
    render(restoreTop);
    section.querySelector("button")?.focus({ preventScroll: true });
  }
  query.addEventListener("focus", startSearch);
  query.addEventListener("input", startSearch);
  function exitSearch(e) {
    if (e.key === "Escape" && search && !e.isComposing) { e.preventDefault(); stopSearch(); }
  }
  searchBar.addEventListener("keydown", exitSearch);
  tree.addEventListener("keydown", exitSearch);

  function pick(hit, button = document.activeElement) {
    origin = button;
    return onOpen(hit, button);
  }
  function focusOrigin() {
    const target = origin?.isConnected && tree.contains(origin) && origin.getClientRects().length ? origin :
      (search ? tree.querySelector(".memo-found") : entries.querySelector(".memo-row.selected")) || section.querySelector("button");
    target?.focus({ preventScroll: true });
  }
  function highlight() {
    for (const row of entries.querySelectorAll(".memo-row[data-path]")) {
      const active = !row.dataset.directory && row.dataset.path === currentFile();
      row.classList.toggle("selected", active);
      if (active) row.setAttribute("aria-current", "page");
      else row.removeAttribute("aria-current");
    }
  }
  function fileRow(path, directory, context, metaText = "") {
    const title = name(path);
    const label = directory ? title : title.replace(/\.(md|markdown)$/i, "");
    const sub = [context ? (parent(path) || "根目录") : "", metaText].filter(Boolean).join(" · ");
    const btn = h("button", {
      type: "button", class: "memo-row", title: path,
      "data-path": path, "data-directory": directory ? "1" : null,
      onclick: e => directory ? navigate(path) : pick({ path }, e.currentTarget),
    },
    icon(directory ? "folder" : "file"),
    h("span", { class: "memo-row-text" }, h("span", {}, label), sub ? h("small", {}, sub) : null));
    const more = directory
      ? (canWrite() && onFolderMenu ? h("button", {
        type: "button", class: "icon-btn memo-row-more",
        "aria-label": title + "文件夹的更多操作", onclick: e => onFolderMenu(e.currentTarget, path),
      }, icon("more")) : null)
      : h("button", {
        type: "button", class: "icon-btn memo-row-more",
        "aria-label": title + "的更多操作", onclick: e => onMenu(e.currentTarget, path),
      }, icon("more"));
    return h("div", { class: "memo-list-row" }, btn, more);
  }

  function renderTabs() {
    const tabs = [
      ["recent", "最近"],
      ["folder", "文件夹"],
      ["tags", "标签"],
      ["tasks", "待办"],
    ];
    fill(viewTabs, tabs.map(([id, label]) => h("button", {
      type: "button",
      class: "memo-tab" + (mode === id ? " active" : ""),
      "aria-pressed": String(mode === id),
      onclick: () => {
        if (id === "folder") navigate("");
        else if (id === "recent") { mode = "recent"; folder = null; render(0); }
        else { mode = id; activeTag = ""; render(0); }
      },
    }, label)));
  }

  function navigate(to) {
    positions.set(location(), tree.scrollTop);
    if (to === null) {
      mode = "recent";
      folder = null;
    } else {
      mode = "folder";
      folder = to;
    }
    render(positions.get(location()) || 0);
    section.querySelector("button")?.focus({ preventScroll: true });
  }

  function renderBreadcrumbs(dir) {
    if (!dir) { crumbs.hidden = true; fill(crumbs); return; }
    crumbs.hidden = false;
    const parts = dir.split("/");
    const items = [h("button", { type: "button", class: "memo-crumb", onclick: () => navigate("") }, "根目录")];
    parts.forEach((part, idx) => {
      const sub = parts.slice(0, idx + 1).join("/");
      items.push(h("span", { class: "memo-crumb-sep", "aria-hidden": "true" }, "/"));
      items.push(h("button", {
        type: "button",
        class: "memo-crumb" + (idx === parts.length - 1 ? " current" : ""),
        onclick: () => navigate(sub),
      }, part));
    });
    fill(crumbs, items);
  }

  function renderTags(request) {
    crumbs.hidden = true;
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
          fill(entries, data.hits.map(hit => fileRow(hit.path, false, true, hit.mtime ? relTime(hit.mtime) : "")));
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
    crumbs.hidden = true;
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

  function render(top = tree.scrollTop) {
    directoryLoad?.abort();
    renderTabs();
    const request = directoryLoad = new AbortController();
    if (mode === "tags") { renderTags(request); return; }
    if (mode === "tasks") { renderTasks(request); return; }

    const recent = mode === "recent" ? recentFiles(shelfKey()) : [];
    const inFolder = mode === "folder";
    const back = h("button", {
      type: "button", class: "icon-btn", "aria-label": "上一级",
      onclick: () => navigate(folder ? parent(folder) : null),
    }, icon("back"));
    const sortBtn = inFolder ? h("button", {
      type: "button", class: "memo-folder-link", title: "切换排序方式",
      onclick: () => { sortBy = sortBy === "name" ? "mtime" : "name"; render(0); },
    }, sortBy === "name" ? "按名称" : "按时间") : null;
    fill(section, inFolder ? back : null,
      h("h2", {}, inFolder ? name(folder) || "文件夹" : recent.length ? "最近笔记" : "文件"),
      sortBtn,
      inFolder ? (canWrite() && h("button", {
        type: "button", class: "icon-btn", title: "新建文件夹",
        "aria-label": "新建文件夹", onclick: onNewFolder,
      }, icon("folderPlus"))) : null);

    if (recent.length) {
      crumbs.hidden = true;
      const names = new Set(), duplicates = new Set();
      for (const path of recent) {
        if (names.has(name(path))) duplicates.add(name(path));
        names.add(name(path));
      }
      fill(entries, recent.map(path => fileRow(path, false, duplicates.has(name(path)))));
      highlight();
      tree.scrollTop = top;
      return;
    }
    const dir = folder || "";
    renderBreadcrumbs(inFolder ? dir : "");
    fill(entries);
    const collected = [];
    const drawEntries = (nextCursor) => {
      const sorted = [...collected].sort((a, b) => {
        if (a.directory !== b.directory) return Number(b.directory) - Number(a.directory);
        if (sortBy === "mtime") return (b.mtime ?? 0) - (a.mtime ?? 0) || a.name.localeCompare(b.name, "zh-CN", { numeric: true });
        return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
      });
      fill(entries,
        sorted.map(item => {
          const itemPath = dir ? dir + "/" + item.name : item.name;
          return fileRow(itemPath, item.directory, false, !item.directory && item.mtime ? relTime(item.mtime) : "");
        }),
        nextCursor ? h("button", { class: "btn", onclick: e => { e.currentTarget.remove(); void load(nextCursor); } }, "加载更多") : null,
        !sorted.length && !nextCursor ? h("p", { class: "memo-list-info" }, "暂无文件") : null,
      );
      highlight();
    };
    const load = async (cursor = "") => {
      const loading = h("div", { class: "memo-list-info", role: "status" }, "正在读取…");
      entries.append(loading);
      try {
        const page = await api(endpoint("tree", dir, cursor), { signal: request.signal });
        if (request.signal.aborted) return;
        loading.remove();
        for (const item of page.entries) {
          const path = dir ? dir + "/" + item.name : item.name;
          if (path !== trashDir) collected.push(item);
        }
        drawEntries(page.next);
        if (!cursor && !search) tree.scrollTop = top;
      } catch (err) {
        if (request.signal.aborted) return;
        fill(loading, err.message, h("button", { class: "btn", onclick: () => { loading.remove(); void load(cursor); } }, "重试"));
      }
    };
    void load();
  }
  function destroy() {
    directoryLoad?.abort();
    search?.destroy();
    search?.root.remove();
    search = null;
    query.value = "";
    cancel.hidden = true;
    viewTabs.hidden = section.hidden = entries.hidden = false;
    crumbs.hidden = true;
    positions.clear();
    mode = "recent";
    folder = origin = null;
    activeTag = "";
  }
  return {
    tree, viewTabs, section, searchBar, query, focusOrigin, highlight, destroy,
    refresh: () => { if (search) search.refresh(true); else render(); },
    refreshFavorites: () => search?.refresh(),
    navigate,
    directory: () => search || mode !== "folder" ? "" : folder || "",
    reset: () => { destroy(); render(0); },
  };
}
