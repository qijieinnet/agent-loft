import { agentIcon, fill, h, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { contentHash, isAdmin, S, ui } from "../state.js";
import { activeStageServer, HOME, renderStageServerButton, renderStageServerTabs } from "../lib/shell.js";
import { closeMenu, confirmDialog } from "../lib/overlay.js";
import { closeSide, renderSidebar } from "../views/sidebar.js";
import { syncDesktopMenu } from "../views/topbar.js";
import { WS } from "../lib/ws.js";
import { hasDirty, markDirty } from "./common.js";
import { currentAgentId } from "../views/slash.js";
import { engineIds, engineLabels, pagesFor, resolvePage, searchDirectory, sections } from "./tabs.js";

const settingsRoute = /^#(?:assistants|settings)(?:\/(.*))?$/;

// 旧入口仍可直接进入专家设置。
export function openAssistants() {
  return openSettings(undefined, "assistants");
}

export async function openSettings(requested, area = "settings") {
  closeMenu();
  closeSide();
  if (!requested && area === "assistants") requested = localStorage.getItem("aim.assistantTab") || "experts";
  if (ui.settings) return ui.settings.selectTab(requested);
  const pages = pagesFor(isAdmin());
  const mainPages = pages.filter(item => !item.parent);
  const mobile = matchMedia("(max-width: 768px)");
  const usable = () => engineIds.filter(id => S.agents.some(a => a.id === id && a.enabled && a.allowed !== false));
  const remembered = group => localStorage.getItem("aim.settingsGroup." + group);
  const trail = [];
  const previousFocus = document.activeElement;
  const previousHash = contentHash();
  const previousScroll = ui.messages?.scrollTop;
  const framed = window.parent !== window;
  const shelf = new Map();
  let active, page, pendingConfig, confirming, closing;
  let pushedEntry = false;
  let leftStageWhileOpen = false;
  let closeTimer = 0;
  let currentRoute, activeEngine;
  let lastField;
  let lastUrl = location.href;
  let returnHash = previousHash;
  const isDirty = () => Boolean((page && hasDirty(page)) || document.querySelector(".settings-editor[data-edited], .settings-editor [data-dirty]"));
  async function leaveOk() {
    if (page?.querySelector("[data-saving]")) return false;
    if (!isDirty()) return true;
    if (confirming) return false;
    confirming = true;
    try {
      return await confirmDialog({ title: "有修改还没保存", message: "离开后将丢弃当前表单的修改。", confirmText: "不保存", danger: true });
    } finally { confirming = false; }
  }
  function beforeUnload(event) {
    if (isDirty()) { event.preventDefault(); event.returnValue = true; }
  }

  const panel = h("div", { class: "settings-body" });
  const search = h("input", { type: "search", autocomplete: "off", enterkeyhint: "go", "aria-label": "搜索设置和工具", placeholder: "搜索设置和工具", oninput: drawNav });
  const status = h("span", { class: "settings-sr", role: "status" });
  const list = h("div", { class: "settings-links" });
  const nav = h("nav", { class: "settings-nav", "aria-label": "设置目录" }, h("label", { class: "settings-search" }, icon("search"), search), status, list);
  const back = h("button", { class: "icon-btn settings-back", "aria-label": "返回原页面", onclick: () => goBack() }, icon("back"));
  const menu = h("button", { class: "icon-btn settings-find", "aria-label": "设置目录", "aria-expanded": "false",
    onclick: () => showDirectory(!directoryOpen()) }, icon("menu"));
  const serverTabsHost = h("span", { class: "settings-server-tabs" });
  const serverBtnHost = h("span", { class: "settings-server-btn-host" });
  const settingsActions = h("div", { class: "settings-actions", role: "group", "aria-label": "设置操作" }, serverBtnHost, menu);
  const syncServerTabs = () => {
    fill(serverTabsHost, renderStageServerTabs("settings"));
    fill(serverBtnHost, renderStageServerButton("settings"));
  };
  const onStageActive = () => {
    syncServerTabs();
    if (activeStageServer() !== HOME) leftStageWhileOpen = true;
  };
  syncServerTabs();
  const pane = h("main", { class: "settings-view", "aria-label": "设置" },
    h("header", { class: "settings-header" }, back, h("h1", {}, "设置"), h("span", { class: "grow" }), serverTabsHost, settingsActions),
    h("div", { class: "settings" }, nav, panel));
  const directoryOpen = () => mobile.matches && pane.classList.contains("searching");
  function showDirectory(on, find = false) {
    if (!on && !active && mobile.matches) return close();
    pane.classList.toggle("searching", on);
    menu.setAttribute("aria-expanded", String(on));
    if (!find && search.value) { search.value = ""; drawNav(); }
    if (find) search.focus();
    else if (on) {
      const selected = list.querySelector("[aria-current]");
      selected?.focus({ preventScroll: true });
      selected?.scrollIntoView({ block: "nearest" });
    }
    else if (nav.contains(document.activeElement) && mobile.matches) menu.focus();
  }
  function viewportChanged() {
    if (!active) void select("account");
    else showDirectory(false);
  }
  mobile.addEventListener("change", viewportChanged);
  nav.onkeydown = event => {
    if (event.isComposing) return;
    const hits = [...list.querySelectorAll("button")];
    const index = hits.indexOf(event.target);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (search.value) {
        search.value = "";
        drawNav();
        search.focus();
      } else showDirectory(false);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = index + (event.key === "ArrowDown" ? 1 : -1);
      if (next < 0) search.focus();
      else hits[next]?.focus();
    } else if (event.key === "Enter" && event.target === search) {
      event.preventDefault();
      hits[0]?.click();
    }
  };
  function drawNav() {
    const query = search.value.trim();
    const hits = query ? searchDirectory(pages, query, usable()) : mainPages.map(page => ({ page, label: page.label }));
    let group;
    const current = active?.parent || active?.id;
    const nodes = [];
    for (const { page: item, section, label } of hits) {
      if (!query && item.group !== group) nodes.push(h("h2", { class: "settings-group" }, item.group));
      group = item.group;
      const parent = mainPages.find(p => p.id === item.parent);
      const path = [group, parent?.label, label !== item.label && (item.tab || item.label), item.scope].filter(Boolean);
      nodes.push(h("button", { class: "settings-nav-link", "data-page": item.id, "aria-current": item.id === current && !query ? "page" : null,
        onclick: () => select(section ? item.id + "/" + section : item.id) }, icon(item.icon),
        h("span", {}, label, query ? h("small", {}, path.join(" › ")) : null)));
    }
    fill(list, ...nodes, hits.length ? null : h("p", { class: "muted" }, "没有匹配项，试试其他关键词。"));
    status.textContent = query ? "找到 " + hits.length + " 项" : "";
    if (query) nav.scrollTop = 0;
  }

  function pageHeader(item, engine) {
    const root = item.parent || item.id;
    const title = mainPages.find(p => p.id === root).label;
    const available = usable();
    const choices = item.id === "defaults" ? available : engineIds;
    // 专家列表还没有选中引擎，不能在这里显示指向任意默认引擎的标签。
    const tabs = pages.filter(p => (p.parent || p.id) === root && p.tab && (!p.engine || engine) &&
      (p.id !== "defaults" || available.includes(engine)));
    const picker = engine && h("select", { "aria-label": "选择引擎", onchange: e => {
      const next = e.target.value;
      e.target.value = engine; // 确认放弃草稿之后才切换
      void select(item.id + "/" + next, "tab");
    } }, choices.map(id => h("option", { value: id, selected: id === engine }, engineLabels[id])));
    return h("div", { class: "settings-heading" },
      item.engine && h("button", { class: "settings-crumb", onclick: () => trail.at(-1)?.route === "experts" ? goBack() : select("experts") }, icon("back"), title),
      h("div", { class: "settings-title-row" },
        h("h2", { class: "settings-page-title", tabindex: "-1", "aria-label": engine ? engineLabels[engine] : null },
          engine ? [agentIcon(engine), choices.length > 1 ? picker : engineLabels[engine]] : title),
        item.scope && h("span", { class: "settings-scope" }, item.scope)),
      tabs.length > 1 && h("nav", { class: "settings-tabs", "aria-label": title + "选项" },
        tabs.map(tab => h("button", { "aria-pressed": String(item.id === tab.id),
          onclick: () => select(tab.id + (engine ? "/" + engine : ""), "tab") }, tab.tab))));
  }
  function reveal(key) {
    const target = key && page.querySelector('[data-section="' + key + '"]');
    if (!target) return false;
    for (let el = target; el; el = el.parentElement) if (el.tagName === "DETAILS") el.open = true;
    if (!target.matches("input,select,button,textarea")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
    return true;
  }
  function route(id, section) {
    returnHash = contentHash();
    history.replaceState({ ...history.state, settingsReturnHash: returnHash }, "", "#settings/" + [id, section].filter(Boolean).join("/"));
    lastUrl = location.href;
  }
  // 只为跨页操作记来源。切换对象内的标签不叠加返回层级。
  function goBack(preferredLink) {
    if (directoryOpen() && active) { showDirectory(false); return; }
    const source = trail.at(-1);
    return source ? select(source.route, "back", preferredLink) : close();
  }
  function follow(route) {
    return select(route, "follow");
  }
  async function select(name, mode = "root", preferredLink) {
    const [id, anchor] = (resolvePage(name || localStorage.getItem("aim.settingsTab"), isAdmin(), remembered) || "account").split("/");
    let item = pages.find(p => p.id === id) || mainPages[0];
    let section = sections[item.id]?.find(([key]) => key === anchor)?.[0];
    let engine;
    if (item.engine) {
      const choices = item.id === "defaults" ? usable() : engineIds;
      engine = section?.split("-")[0] || (item.id === "commands" ? currentAgentId() : choices[0]);
      if (!section && !choices.includes(engine)) engine = choices[0];
      if (!engine || !choices.includes(engine)) {
        item = pages.find(p => p.id === "experts");
        engine = section = undefined;
      } else section ||= engine;
    }
    const next = [item.id, section].filter(Boolean).join("/");
    if ((mode === "tab" || mode === "follow") && next === trail.at(-1)?.route) return goBack();
    if (item === active && page && engine === activeEngine && mode !== "retry" &&
        (!section || section === engine || page.querySelector('[data-section="' + section + '"]'))) {
      if (mode === "root") trail.length = 0;
      if (mode === "tab" && next === currentRoute) return;
      showDirectory(false);
      currentRoute = next;
      route(item.id, section);
      if (!reveal(section) && mode === "root") {
        panel.scrollTop = 0;
        panel.querySelector(".settings-page-title")?.focus({ preventScroll: true });
      }
      return;
    }
    if (!(await leaveOk()) || !pane.isConnected) {
      if (mobile.matches) {
        pane.classList.remove("searching");
        menu.setAttribute("aria-expanded", "false");
      }
      if (lastField?.isConnected) lastField.focus({ preventScroll: true });
      return;
    }
    const source = mode === "back" ? trail.pop() : null;
    if (mode === "root") trail.length = 0;
    if (mode === "follow" && currentRoute) {
      const previous = trail.findIndex(p => p.route === next);
      if (previous !== -1) trail.length = previous;
      else {
        const focus = page?.contains(document.activeElement) ? document.activeElement : null;
        trail.push({ route: currentRoute, scroll: panel.scrollTop, focus: focus?.getAttribute("aria-label") || focus?.textContent });
      }
    }
    if (currentRoute) shelf.set(currentRoute, panel.scrollTop);
    document.dispatchEvent(new Event("aim:settings-change"));
    active = item;
    activeEngine = engine;
    currentRoute = next;
    showDirectory(false);
    route(item.id, section);
    localStorage.setItem("aim.settingsTab", engine ? item.id + "/" + engine : item.id);
    localStorage.setItem("aim.settingsGroup." + item.group, item.parent || item.id);
    drawNav();
    if (!mobile.matches) list.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
    const heading = pageHeader(item, engine);
    const content = h("div", { class: "settings-page", "aria-busy": "true" }, h("span", { class: "spinner", role: "status", "aria-label": "加载设置" }));
    page = content;
    fill(panel, heading, content);
    heading.querySelector("h2").focus({ preventScroll: true });
    panel.scrollTop = 0;
    try {
      if (item.config) pendingConfig ??= api("/api/config").catch(err => { pendingConfig = null; throw err; });
      const [module, cfg] = await Promise.all([item.load(), item.config ? pendingConfig : null]);
      if (!content.isConnected) return;
      fill(content);
      if (item.config) await module[item.method](cfg, content, section);
      else await module[item.method](content, section, preferredLink);
      if (!content.isConnected) return;
      if (source) {
        panel.scrollTop = source.scroll;
        const target = source.focus && [...content.querySelectorAll("button")].find(el =>
          (el.getAttribute("aria-label") || el.textContent) === source.focus);
        target?.focus({ preventScroll: true });
      } else if (!section || section === engine || !reveal(section)) panel.scrollTop = shelf.get(next) || 0;
    } catch (err) {
      if (content.isConnected) fill(content, h("p", { class: "error-text", role: "alert" }, err.message),
        h("button", { class: "btn", onclick: () => select(next, "retry") }, "重试"));
    } finally { content.removeAttribute("aria-busy"); }
  }

  function cleanHistoryState() {
    const next = { ...history.state };
    delete next.settingsEntry;
    delete next.settingsReturnHash;
    return next;
  }

  function finish() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
    const done = closing;
    closing = null;
    document.dispatchEvent(new Event("aim:settings-change"));
    window.removeEventListener("beforeunload", beforeUnload);
    window.removeEventListener("popstate", onBack);
    document.removeEventListener("aim:shell-active", onStageActive);
    document.removeEventListener("aim:servers", syncServerTabs);
    mobile.removeEventListener("change", viewportChanged);
    pane.remove();
    ui.settings = null;
    syncDesktopMenu();
    renderSidebar();
    WS.presence();
    if (previousHash === returnHash && ui.messages) ui.messages.scrollTop = previousScroll;
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    done?.(true);
    return true;
  }
  async function onBack() {
    if (!closing && settingsRoute.test(location.hash)) return;
    if (!closing) {
      const overlay = [...document.querySelectorAll("body > .overlay:not(.leaving)")].at(-1);
      if (overlay || (directoryOpen() && active) || trail.length || isDirty() || page?.querySelector("[data-saving]")) {
        // 浏览器已回到来源页；先恢复当前地址，再处理最上层的编辑/确认。
        history.pushState({ ...history.state, settingsEntry: true, settingsReturnHash: returnHash }, "", lastUrl);
        if (overlay) {
          if (!overlay.classList.contains("dialog-overlay")) overlay.dispatchEvent(new Event("settings-back"));
        } else if (directoryOpen() || trail.length) await goBack();
        else await close();
        return;
      }
    }
    history.replaceState(cleanHistoryState(), "", returnHash || location.pathname + location.search);
    finish();
  }
  async function close() {
    if (closing || !(await leaveOk()) || !pane.isConnected) return false;
    returnHash = contentHash();
    // 在被嵌 iframe 内、未 push 过历史条目、或打开设置期间曾切到其他服务器舞台（iframe 导航会进入共享历史栈）时，
    // 直接 replaceState 并关闭，避免 history.back() 误弹远端 iframe 历史或永远等不到 popstate 导致锁死。
    if (framed || !pushedEntry || leftStageWhileOpen || !history.state?.settingsEntry || history.length <= 1) {
      history.replaceState(cleanHistoryState(), "", returnHash || location.pathname + location.search);
      return finish();
    }
    return new Promise(resolve => {
      closing = resolve;
      closeTimer = setTimeout(() => {
        if (!pane.isConnected || !closing) return;
        history.replaceState(cleanHistoryState(), "", returnHash || location.pathname + location.search);
        finish();
      }, 150);
      history.back();
    });
  }
  function refreshHeader() {
    panel.querySelector(".settings-heading")?.replaceWith(pageHeader(active, activeEngine));
    drawNav();
  }
  ui.settings = { refreshHeader, area: "settings", close, selectTab: select, follow, goBack, source: () => trail.at(-1)?.route, isDirty };
  ui.layout.append(pane);
  if (framed) {
    history.replaceState({ ...history.state, settingsEntry: true, settingsReturnHash: previousHash }, "", settingsRoute.test(location.hash) ? location.hash : "#settings");
  } else if (!history.state?.settingsEntry) {
    const base = cleanHistoryState();
    history.replaceState(base, "", previousHash || location.pathname + location.search);
    history.pushState({ ...base, settingsEntry: true, settingsReturnHash: previousHash }, "", "#settings");
    pushedEntry = true;
  }
  window.addEventListener("beforeunload", beforeUnload);
  window.addEventListener("popstate", onBack);
  document.addEventListener("aim:shell-active", onStageActive);
  document.addEventListener("aim:servers", syncServerTabs);
  panel.addEventListener("focusin", e => { if (e.target.matches("input,select,textarea")) lastField = e.target; });
  for (const type of ["input", "change"]) panel.addEventListener(type, e => {
    if (!e.target.closest("[data-nodirty]")) markDirty(e.target.closest("[data-form]"));
  });
  renderSidebar();
  syncDesktopMenu();
  WS.presence();
  // 直达链接和上次访问的页面优先，手机首次进入先显示完整目录。
  const initial = requested || localStorage.getItem("aim.settingsTab");
  if (!initial && mobile.matches) {
    drawNav();
    showDirectory(true);
  } else await select(initial);
}

window.addEventListener("popstate", () => {
  const match = settingsRoute.exec(location.hash);
  if (match && !ui.settings && ui.layout) void openSettings(match[1], location.hash.startsWith("#assistants") ? "assistants" : "settings");
});
