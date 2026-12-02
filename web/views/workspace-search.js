import { fill, h, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";

export function createRepoSearch(url, openHit) {
  const input = h("input", {
    id: "ws-repo-query", type: "search", name: "q", required: true, maxlength: 256,
    autocomplete: "off", autocorrect: "off", autocapitalize: "none", spellcheck: "false", enterkeyhint: "search",
  });
  const mode = h("select", { name: "mode", "aria-label": "搜索范围" },
    h("option", { value: "content" }, "文件内容"), h("option", { value: "path" }, "文件路径"));
  const status = h("div", { class: "ws-search-status", role: "status" });
  const results = h("div", { class: "ws-list ws-search-results" });
  let active;
  const clear = () => {
    active?.abort();
    active = null;
    status.textContent = "";
    results.replaceChildren();
  };
  input.addEventListener("input", clear);
  mode.addEventListener("change", clear);

  function renderHits(hits) {
    const rows = [];
    let group;
    for (const hit of hits) {
      if (hit.line && group !== hit.path) {
        group = hit.path;
        rows.push(h("div", { class: "ws-search-path", title: hit.path }, hit.path));
      }
      const children = hit.line ? [
        h("span", { class: "ws-search-line" }, hit.line),
        h("code", {}, hit.before, h("mark", {}, hit.match), hit.after),
      ] : [icon("file"), h("span", {}, hit.path)];
      rows.push(h("button", {
        type: "button", class: "ws-search-hit", onclick: () => openHit(hit),
        title: hit.line ? hit.path + ":" + hit.line : hit.path,
      }, children));
    }
    fill(results, rows);
  }

  const form = h("form", {
    action: url, method: "get", "aria-labelledby": "ws-search-label",
    onsubmit: async event => {
      event.preventDefault();
      clear();
      if (!input.value.trim()) return input.focus();
      const controller = active = new AbortController();
      status.textContent = "正在搜索…";
      try {
        const params = new URLSearchParams({ q: input.value, mode: mode.value });
        const data = await api(url + "?" + params, { signal: controller.signal });
        if (active !== controller) return;
        const unit = mode.value === "path" ? "个文件" : "行匹配";
        const summary = data.hits.length ? data.hits.length + " " + unit : "没有找到匹配";
        status.textContent = [summary, data.truncated && "仅显示部分结果，请缩小搜索范围", data.largeFiles > 0 && "已跳过超过 1 MB 的文件"].filter(Boolean).join(" · ");
        renderHits(data.hits);
      } catch (err) {
        if (active === controller) status.textContent = err.message;
      }
    },
  }, h("label", { id: "ws-search-label", for: input.id }, "搜索当前仓库"),
  h("div", { class: "ws-search-controls" }, input, mode, h("button", { class: "btn", type: "submit" }, "搜索")));
  const element = h("div", { class: "ws-search" }, h("search", {}, form), status, results);
  return { element, focus: () => input.focus(), destroy: clear };
}
