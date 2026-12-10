import { api } from "../lib/api.js";
import { h, fill, icon, toast } from "../lib/dom.js";
import { confirmDialog } from "../lib/overlay.js";
import { memoModal as modal } from "./memo-modal.js";

export const trashDir = ".agent-loft-trash";
const textFile = /\.(md|markdown|txt|json|ya?ml|toml|ini|csv|tsv|log|css|js|ts|xml|html)$/i;

export async function* vaultEntries(endpoint, signal, start = "") {
  const dirs = new Set([start]);
  for (const dir of dirs) {
    const seen = new Set();
    let cursor = "";
    do {
      if (seen.has(cursor)) throw new Error("目录分页重复");
      seen.add(cursor);
      const page = await api(endpoint("tree", dir, cursor), { signal });
      for (const item of page.entries) {
        const path = dir ? dir + "/" + item.name : item.name;
        if (path === trashDir) continue;
        if (item.directory) dirs.add(path);
        yield { path, directory: item.directory, mtime: item.mtime, size: item.size };
      }
      cursor = page.next;
    } while (cursor);
  }
}

export async function* vaultFiles(endpoint, signal, start = "") {
  for await (const { path, directory } of vaultEntries(endpoint, signal, start)) {
    if (!directory && (start === trashDir || textFile.test(path) || /\.(png|jpe?g|gif|webp)$/i.test(path))) yield path;
  }
}

const sourceIdByKey = new Map();
const syncTimers = new Map();

function load(key) {
  try {
    const values = JSON.parse(localStorage.getItem(key));
    return Array.isArray(values) ? values.filter(v => typeof v === "string") : [];
  } catch { return []; }
}

function save(key, values) {
  try { localStorage.setItem(key, JSON.stringify(values)); } catch { /* Optional preference. */ }
}

function schedulePrefPush(baseKey) {
  const sourceId = sourceIdByKey.get(baseKey);
  if (!sourceId) return;
  clearTimeout(syncTimers.get(baseKey));
  syncTimers.set(baseKey, setTimeout(() => {
    syncTimers.delete(baseKey);
    void api("/api/memos/prefs?" + new URLSearchParams({ source: sourceId }), {
      method: "PUT",
      body: { stars: load(baseKey + ".stars"), recent: load(baseKey + ".recent") },
    }).catch(() => {});
  }, 600));
}

export async function syncPreferences(baseKey, sourceId) {
  if (!sourceId) return;
  sourceIdByKey.set(baseKey, sourceId);
  try {
    const remote = await api("/api/memos/prefs?" + new URLSearchParams({ source: sourceId }));
    const mergeUnique = (a, b, max) => [...new Set([...a, ...b])].slice(0, max);
    const localStars = load(baseKey + ".stars");
    const localRecent = load(baseKey + ".recent");
    const stars = mergeUnique(remote.stars ?? [], localStars, 200);
    const recent = mergeUnique(localRecent, remote.recent ?? [], 30);
    save(baseKey + ".stars", stars);
    save(baseKey + ".recent", recent);
    if (stars.length !== (remote.stars?.length ?? 0) || recent.length !== (remote.recent?.length ?? 0)) {
      schedulePrefPush(baseKey);
    }
  } catch { /* Offline or unavailable; localStorage remains active. */ }
}

export function recentFiles(key) { return load(key + ".recent"); }
export function rememberFile(key, file) {
  save(key + ".recent", [file, ...recentFiles(key).filter(v => v !== file)].slice(0, 30));
  schedulePrefPush(key);
}
export function isFavorite(key, path) { return load(key + ".stars").includes(path); }
export function toggleFavorite(key, path) {
  const stars = load(key + ".stars");
  const add = !stars.includes(path);
  save(key + ".stars", add ? [...stars, path] : stars.filter(v => v !== path));
  schedulePrefPush(key);
  return add;
}
export function relocatePreference(key, from, to) {
  for (const suffix of [".recent", ".stars"]) save(key + suffix, load(key + suffix).flatMap(v => v !== from ? [v] : to ? [to] : []));
  schedulePrefPush(key);
}
export function relocateFolderPreference(key, fromDir, toDir) {
  const prefix = fromDir + "/";
  for (const suffix of [".recent", ".stars"]) {
    save(key + suffix, load(key + suffix).flatMap(v => {
      if (!v.startsWith(prefix)) return [v];
      return toDir ? [toDir + v.slice(fromDir.length)] : [];
    }));
  }
  schedulePrefPush(key);
}

export function createMemoSearch({ endpoint, key, query, onOpen, trash = false, onPurge, onEmptyTrash, onEnableIndex }) {
  const lifetime = new AbortController();
  const list = h("div", { class: "memo-results" });
  const status = h("small", { role: "status" });
  const section = h("strong", { class: "memo-search-heading" }, "收藏");
  const searchBody = h("button", { type: "button", class: "btn memo-search-body", onclick: () => void findInBody(false) }, "搜索正文");
  const enableIndexBtn = h("button", {
    type: "button", class: "btn small", hidden: true,
    onclick: async () => {
      if (!onEnableIndex) return;
      enableIndexBtn.disabled = true;
      try {
        await onEnableIndex();
        enableIndexBtn.hidden = true;
        toast("已开启全文索引，正在后台建立索引…");
      } catch (err) {
        toast(err.message);
      } finally {
        enableIndexBtn.disabled = false;
      }
    },
  }, "开启全文索引");
  const loadMoreBtn = h("button", { type: "button", class: "btn small", hidden: true, onclick: () => void findInBody(true) }, "加载更多");
  const emptyTrashBtn = trash && onEmptyTrash ? h("button", {
    type: "button", class: "btn small danger", hidden: true,
    onclick: async () => {
      const ok = await confirmDialog({
        title: "清空回收站？",
        message: "回收站中的所有文件将被永久删除，无法恢复。",
        confirmText: "清空回收站",
        danger: true,
      });
      if (!ok) return;
      await onEmptyTrash();
      files = [];
      draw();
    },
  }, "清空回收站") : null;
  const root = h("div", { class: "memo-search-results memo-fields" }, section, emptyTrashBtn, searchBody, list, loadMoreBtn, enableIndexBtn, status);
  let directoryRequest, bodyRequest, files = [], hits = [], active = 0, complete = false, error = "", bodyStatus = "";
  let bodyOffset = 0, bodyHasMore = false, autoTimer = null;
  const displayPath = path => trash ? path.split("/").slice(2).join("/") : path;

  function draw() {
    const term = query.value.trim().toLowerCase();
    const stars = trash ? [] : load(key + ".stars");
    const names = term || trash ? files.filter(p => displayPath(p).toLowerCase().includes(term)) : stars;
    const rows = bodyRequest ? hits : names.map(path => ({ path }));
    const shown = rows.slice(0, 100);
    active = Math.max(0, Math.min(active, shown.length - 1));
    section.hidden = !!term || trash || !stars.length;
    searchBody.hidden = trash || !term || !!bodyRequest;
    loadMoreBtn.hidden = !bodyRequest || !bodyHasMore;
    if (emptyTrashBtn) emptyTrashBtn.hidden = !files.length;
    fill(list, shown.map((hit, index) => {
      const display = displayPath(hit.path);
      const title = display.split("/").pop();
      const folder = display.substring(0, display.lastIndexOf("/"));
      const content = [h("strong", {}, title), folder && h("small", {}, folder), hit.snippet && h("span", {}, hit.snippet)];
      const name = trash ? h("div", { class: "memo-found" }, content) :
        h("button", { type: "button", class: "memo-found", onclick: event => onOpen(hit, event.currentTarget) }, content);
      const favorite = stars.includes(hit.path);
      const actions = trash ? [
        h("button", { type: "button", class: "btn", onclick: event => onOpen(hit, event.currentTarget) }, "恢复"),
        onPurge ? h("button", {
          type: "button", class: "btn small danger",
          onclick: async () => {
            const ok = await confirmDialog({
              title: "永久删除？",
              message: `将永久删除「${display}」，此操作无法恢复。`,
              confirmText: "永久删除",
              danger: true,
            });
            if (!ok) return;
            await onPurge(hit);
            files = files.filter(p => p !== hit.path);
            draw();
          },
        }, "永久删除") : null,
      ] : [
        h("button", {
          type: "button", class: "icon-btn", "aria-label": (favorite ? "取消收藏 " : "收藏 ") + display,
          "aria-pressed": String(favorite), onclick: () => { toggleFavorite(key, hit.path); draw(); query.focus(); },
        }, icon("bookmark")),
      ];
      return h("div", { class: "memo-result" + (index === active ? " active" : "") }, name, ...actions);
    }));
    if (bodyRequest) status.textContent = bodyStatus;
    else if (error) status.textContent = error;
    else if (rows.length > shown.length) status.textContent = "显示前 100 项，请缩小搜索范围";
    else if (rows.length) status.textContent = "";
    else if (!term && !trash) status.textContent = "输入文件名或路径搜索";
    else if (!complete) status.textContent = "正在读取目录…";
    else status.textContent = trash && !term ? "回收站为空" : "没有匹配的文件";
  }

  async function loadNames() {
    if (directoryRequest) return;
    const request = directoryRequest = new AbortController();
    try {
      for await (const path of vaultFiles(endpoint, request.signal, trash ? trashDir : "")) {
        if (request.signal.aborted) return;
        files.push(path);
        if (files.length % 40 === 0 && !bodyRequest) draw();
      }
    } catch (err) {
      if (request.signal.aborted) return;
      if (!trash || err.status !== 404) error = err.message;
    }
    if (!request.signal.aborted) { complete = true; draw(); }
  }

  async function findInBody(append = false, silentOnlyIndexed = false) {
    const term = query.value.trim();
    if (!term || trash) return;
    if (!append) {
      bodyRequest?.abort();
      hits = [];
      bodyOffset = 0;
      bodyHasMore = false;
      active = 0;
    }
    const request = bodyRequest = new AbortController();
    enableIndexBtn.hidden = true;
    bodyStatus = append ? "正在加载更多…" : "正在搜索正文…";
    if (!silentOnlyIndexed) query.focus();
    draw();
    try {
      const searchUrl = endpoint("search") + "&q=" + encodeURIComponent(term) + "&limit=20&offset=" + bodyOffset;
      const indexed = await api(searchUrl, { signal: request.signal });
      if (request.signal.aborted) return;
      if (indexed.ready) {
        const mapped = indexed.hits.map(hit => {
          const lower = (hit.snippet || "").toLowerCase();
          const needle = [term, ...term.split(/\s+/)].find(word => word && lower.includes(word.toLowerCase())) || term;
          return { ...hit, needle };
        });
        hits = append ? [...hits, ...mapped] : mapped;
        bodyOffset += mapped.length;
        bodyHasMore = !!indexed.hasMore;
        bodyStatus = hits.length
          ? `全文索引 · ${hits.length} 项结果${bodyHasMore ? "（可加载更多）" : ""}`
          : "没有匹配的正文";
      } else if (silentOnlyIndexed) {
        bodyRequest = null;
        if (indexed.indexEnabled === false && onEnableIndex) enableIndexBtn.hidden = false;
        draw();
        return;
      } else {
        if (indexed.indexEnabled === false && onEnableIndex) enableIndexBtn.hidden = false;
        let skipped = 0;
        for await (const path of vaultFiles(endpoint, request.signal)) {
          if (!textFile.test(path)) continue;
          let data;
          try { data = await api(endpoint("file", path).replace("collab=1", "collab=0"), { signal: request.signal }); }
          catch (err) { if (request.signal.aborted || [401, 403].includes(err.status)) throw err; skipped++; continue; }
          if (request.signal.aborted) return;
          const offset = data.text.toLowerCase().indexOf(term.toLowerCase());
          if (offset >= 0) {
            hits.push({ path, needle: term, snippet: data.text.slice(Math.max(0, offset - 32), offset + 80) });
            draw();
          }
        }
        if (request.signal.aborted) return;
        bodyStatus = hits.length + " 篇命中" + (skipped ? "，" + skipped + " 个文件未能读取" : "");
      }
    } catch (err) {
      if (request.signal.aborted) return;
      if (silentOnlyIndexed) { bodyRequest = null; draw(); return; }
      bodyStatus = err.message;
    }
    draw();
  }

  function searchNames() {
    clearTimeout(autoTimer);
    bodyRequest?.abort();
    bodyRequest = null;
    bodyOffset = 0;
    bodyHasMore = false;
    enableIndexBtn.hidden = true;
    active = 0;
    const term = query.value.trim();
    if (trash || term) void loadNames();
    draw();
    if (!trash && term.length >= 2) {
      autoTimer = setTimeout(() => {
        if (query.value.trim() === term && !bodyRequest) {
          // Only auto-switch to body search when filename matches are empty, so filename navigation stays snappy.
          const nameHits = files.filter(p => displayPath(p).toLowerCase().includes(term.toLowerCase()));
          if (!nameHits.length) void findInBody(false, true);
        }
      }, 360);
    }
  }
  query.addEventListener("input", searchNames, { signal: lifetime.signal });
  query.addEventListener("keydown", e => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      active += e.key === "ArrowDown" ? 1 : -1;
      draw();
      list.children[active]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const row = list.children[active];
      if (row && trash) row.querySelector("button").focus();
      else if (row) row.querySelector("button").click();
      else if (!trash && !bodyRequest) void findInBody(false);
    }
  }, { signal: lifetime.signal });

  searchNames();
  return {
    root,
    refresh(reload = false) {
      if (!reload) { draw(); return; }
      directoryRequest?.abort();
      directoryRequest = null;
      complete = false;
      error = "";
      files = [];
      if (bodyRequest) void findInBody(false);
      else searchNames();
    },
    destroy() { clearTimeout(autoTimer); lifetime.abort(); directoryRequest?.abort(); bodyRequest?.abort(); },
  };
}

export function findMemo(endpoint, key, initial = "", trash = false, trashActions = {}) {
  return new Promise(resolve => {
    const query = h("input", {
      class: "input", type: "search", value: initial, maxlength: 512,
      placeholder: "输入文件名或路径", "aria-label": "搜索关键词",
    });
    const search = createMemoSearch({ endpoint, key, query, onOpen: finish, trash, ...trashActions });
    const body = h("div", { class: "modal-body memo-fields" }, query, search.root);
    const close = modal({ title: trash ? "回收站" : "搜索笔记", body, beforeClose: () => finish(null) });
    function finish(result) {
      search.destroy();
      close();
      resolve(result);
    }
    query.focus();
  });
}
