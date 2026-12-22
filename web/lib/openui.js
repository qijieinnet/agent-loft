// OpenUI Lang 浏览器端流式 + 交互式 DOM 渲染器（Phase 1 + Phase 2）。
//
// - 按需懒加载 web/vendor-built/openui.js（打包自 src/core/openui-library.ts + @openuidev/lang-core/runtime）；
// - 支持流式增量解析（in-place 更新，不销毁重画）、$variable 响应式双向绑定、表单校验与中文 IME 组合保护；
// - 支持 @Set / @Reset / @OpenUrl（仅放行 http/https）/ @ToAssistant（通过冒泡事件回传给当前会话或群组）；
// - Chart 组件直接复用 web/lib/diagrams.js 的 ECharts 管线（深浅色联动、缩放预览、数据表格）。
import DOMPurify from "../vendor/purify.js";
import { marked } from "../vendor/marked.js";
import { createChartElement, unmountDiagrams } from "./diagrams.js";
import { h, toast } from "./dom.js";
import { openImageViewer } from "./image-viewer.js";
import {
  conversationFileUrl,
  formatCell,
  formatOpenUIActionMessage,
  isOpenUILang,
  normalizeChartProps,
  normalizeGalleryProps,
  normalizeImageItem,
  normalizeOptions,
  normalizeTableData,
  sanitizeOpenUrl,
} from "./openui-helpers.js";

export { isOpenUILang, formatOpenUIActionMessage };

const INLINE_SANITIZE = {
  ALLOWED_TAGS: ["a", "b", "strong", "i", "em", "code", "s", "del", "mark", "br", "span", "sub", "sup"],
  ALLOWED_ATTR: ["href", "title"],
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const GALLERY_COLLAPSE_LIMIT = 12;
const SUBMITTED_STORAGE_KEY = "aim.openui.submitted.v1";
const SUBMITTED_STORAGE_LIMIT = 200;

function hashOpenUISource(source) {
  const s = String(source ?? "");
  let h1 = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h1 ^= s.charCodeAt(i);
    h1 = Math.imul(h1, 16777619);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0");
}

function submittedKeyOf(convKey, source) {
  return `${convKey || "global"}:${hashOpenUISource(source)}`;
}

function loadSubmittedStore() {
  try {
    const raw = JSON.parse(localStorage.getItem(SUBMITTED_STORAGE_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function readSubmittedAction(convKey, source) {
  if (!source) return null;
  const store = loadSubmittedStore();
  const hit = store[submittedKeyOf(convKey, source)] ?? (convKey ? store[submittedKeyOf(null, source)] : null);
  return hit && typeof hit === "object" && typeof hit.actionId === "string" ? hit : null;
}

function saveSubmittedAction(convKey, source, record) {
  if (!source || !record?.actionId) return;
  try {
    const store = loadSubmittedStore();
    const key = submittedKeyOf(convKey, source);
    delete store[key];
    store[key] = { actionId: record.actionId, label: record.label || "", at: Date.now() };
    const keys = Object.keys(store);
    if (keys.length > SUBMITTED_STORAGE_LIMIT) {
      for (const oldKey of keys.slice(0, keys.length - SUBMITTED_STORAGE_LIMIT)) delete store[oldKey];
    }
    localStorage.setItem(SUBMITTED_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // 忽略隐私模式或配额错误
  }
}

/** 从紧随当前 AI 回复后的第一条用户消息读取文本，用于在跨设备/刷新历史时还原用户点选的按钮 */
function findFollowingUserText(host) {
  const msgEl = host?.closest?.(".msg-ai, .ch-msg-ai");
  if (!msgEl) return "";
  for (let next = msgEl.nextElementSibling; next; next = next.nextElementSibling) {
    if (next.matches(".msg-ai, .ch-msg-ai")) return "";
    if (next.matches(".msg-user-group, .msg-user, .ch-msg-user")) {
      const body = next.querySelector(".msg-user-text, .ch-user-text, .md") ?? next;
      return (body.textContent ?? "").trim();
    }
  }
  return "";
}

let corePromise = null;
function loadOpenUICore() {
  return (corePromise ??= import("../vendor-built/openui.js").catch((err) => {
    corePromise = null;
    throw err;
  }));
}

function renderInlineMarkdown(text) {
  const span = h("span");
  try {
    const raw = marked.parseInline(String(text ?? ""));
    span.innerHTML = DOMPurify.sanitize(raw, INLINE_SANITIZE);
    for (const a of span.querySelectorAll("a")) {
      const safe = sanitizeOpenUrl(a.getAttribute("href") ?? "");
      if (!safe) {
        a.removeAttribute("href");
      } else {
        a.href = safe;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
    }
  } catch {
    span.textContent = String(text ?? "");
  }
  return span;
}

/**
 * 把 <pre><code class="language-openui"> 替换成可流式增量更新的 OpenUI 容器。
 * 返回挂载后的 host 元素，供 patchMarkdown 在流式输出阶段原地调用 updateOpenUI。
 */
export function mountOpenUI(pre, code, final) {
  const source = code.textContent ?? "";
  const canvas = h("div", { class: "oui-canvas" });
  const statusEl = h("span", { class: "oui-status" });
  const errorEl = h("div", { class: "diagram-error oui-error", hidden: true });
  const footer = h("div", { class: "diagram-actions oui-footer" }, statusEl);
  const host = h("div", { class: "openui-host" }, canvas, errorEl, footer);

  pre.replaceWith(host);
  pre.classList.add("diagram-src");
  pre.hidden = true;
  host.insertBefore(pre, footer);

  const ctrl = {
    host,
    pre,
    code,
    canvas,
    footer,
    statusEl,
    errorEl,
    source,
    final: !!final,
    disposed: false,
    renderedOnce: false,
    hasRoot: false,
    composing: false,
    renderDeferred: false,
    core: null,
    runtime: null,
    unsub: null,
    renderQueued: false,
    controls: new Map(),
    charts: new Map(),
    media: new Map(),
    usedMediaSpecs: null,
    activePreview: null,
    expandedGalleries: new Set(),
    convKey: null,
    localTabs: new Map(),
    localAccordions: new Map(),
    formErrors: new Map(),
    formFields: new Map(),
    activeFormValues: null,
    activeButton: null,
    activeActionId: null,
    activeActionLabel: null,
    submittedAction: null,
    submitting: false,
    pendingButtons: new WeakSet(),
    lastErrors: [],
  };
  host._openui = ctrl;

  setWaitingState(ctrl);
  void initController(ctrl);
  return host;
}

/** 流式输出阶段原地更新源码与完成状态，保留同一个 StreamParser 与 DOM 实例 */
export function updateOpenUI(host, source, final) {
  const ctrl = host?._openui;
  if (!ctrl || ctrl.disposed) return;
  ctrl.source = source ?? "";
  ctrl.code.textContent = ctrl.source;
  ctrl.final = !!final;
  if (ctrl.runtime) {
    renderController(ctrl);
  } else {
    setWaitingState(ctrl);
  }
}

/** 绑定会话 key，供 Image / ImageGallery 通过会话文件接口安全加载本地图片 */
export function setOpenUIConvKey(host, convKey) {
  const ctrl = host?._openui;
  if (!ctrl || ctrl.disposed) return;
  const next = convKey || null;
  if (ctrl.convKey === next) return;
  ctrl.convKey = next;
  if (!ctrl.submittedAction && ctrl.final && ctrl.source) {
    ctrl.submittedAction = readSubmittedAction(ctrl.convKey, ctrl.source);
  }
  if (ctrl.activePreview) {
    host._closePreview?.();
    ctrl.activePreview = null;
  }
  ctrl.media.clear();
  if (ctrl.runtime) scheduleRender(ctrl);
}

/** 卸载元素树下的所有 OpenUI 运行时、监听与嵌套图表 */
export function unmountOpenUI(root) {
  if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
  const hosts = [...(root.matches?.(".openui-host") ? [root] : []), ...root.querySelectorAll(".openui-host")];
  for (const host of hosts) {
    const ctrl = host._openui;
    if (!ctrl || ctrl.disposed) continue;
    ctrl.disposed = true;
    host._closePreview?.();
    ctrl.activePreview = null;
    ctrl.unsub?.();
    ctrl.runtime?.unmount();
    for (const entry of ctrl.charts.values()) unmountDiagrams(entry.box);
    ctrl.charts.clear();
    ctrl.media.clear();
    ctrl.expandedGalleries.clear();
    ctrl.controls.clear();
    ctrl.formFields.clear();
    ctrl.formErrors.clear();
  }
}

function setWaitingState(ctrl) {
  ctrl.statusEl.textContent = ctrl.final ? "界面加载中…" : "界面生成中…";
  ctrl.statusEl.hidden = false;
  ctrl.footer.hidden = false;
  if (!ctrl.canvas.childNodes.length) {
    ctrl.canvas.replaceChildren(h("div", { class: "diagram-wait oui-wait" }, ctrl.statusEl.textContent));
  }
}

async function initController(ctrl) {
  try {
    const core = await loadOpenUICore();
    if (ctrl.disposed) return;
    ctrl.core = core;
    ctrl.runtime = core.createRendererRuntime({
      library: core.openuiLibrary,
      callbacks: () => ({
        onAction: (event) => void handleRuntimeAction(ctrl, event),
        onError: (errors) => {
          ctrl.lastErrors = Array.isArray(errors) ? errors : [];
          if (ctrl.renderedOnce) syncErrorBanner(ctrl);
        },
      }),
    });
    ctrl.unsub = ctrl.runtime.subscribe(() => scheduleRender(ctrl));
    renderController(ctrl, true);
  } catch (err) {
    if (ctrl.disposed) return;
    ctrl.statusEl.hidden = true;
    ctrl.footer.hidden = true;
    ctrl.canvas.replaceChildren();
    ctrl.errorEl.textContent = `OpenUI 运行时加载失败：${err?.message ?? err}`;
    ctrl.errorEl.hidden = false;
    ctrl.pre.hidden = false;
  }
}

function scheduleRender(ctrl) {
  if (ctrl.disposed || ctrl.renderQueued) return;
  if (ctrl.composing) {
    ctrl.renderDeferred = true;
    return;
  }
  ctrl.renderQueued = true;
  queueMicrotask(() => {
    ctrl.renderQueued = false;
    if (ctrl.disposed || !ctrl.runtime) return;
    if (ctrl.composing) {
      ctrl.renderDeferred = true;
      return;
    }
    renderController(ctrl);
  });
}

function renderController(ctrl, firstMount = false) {
  if (ctrl.composing && !firstMount) {
    ctrl.renderDeferred = true;
    return;
  }
  ctrl.renderDeferred = false;
  const isStreaming = !ctrl.final;
  let { view, tree } = ctrl.runtime.render(ctrl.source, isStreaming);
  const snapBefore = view.store.getSnapshot();
  if (firstMount) ctrl.runtime.mount();
  else ctrl.runtime.commit();
  if (view.store.getSnapshot() !== snapBefore) {
    ({ view, tree } = ctrl.runtime.render(ctrl.source, isStreaming));
  }

  // 记录当前焦点控件，重绘后无感还原焦点和光标位置
  const active = document.activeElement;
  const activeKey = active && ctrl.canvas.contains(active) ? active.dataset?.ouiCtrlKey : null;
  const selStart = active && "selectionStart" in active ? active.selectionStart : null;
  const selEnd = active && "selectionEnd" in active ? active.selectionEnd : null;

  if (!ctrl.submittedAction && ctrl.final && ctrl.source) {
    ctrl.submittedAction = readSubmittedAction(ctrl.convKey, ctrl.source);
  }

  ctrl.formFields.clear();
  const usedChartKeys = new Set();
  const usedMediaSpecs = new Map();
  const actionCandidates = [];
  ctrl.usedMediaSpecs = usedMediaSpecs;
  ctrl.actionCandidates = actionCandidates;
  ctrl.hasRoot = !!tree.root;

  if (tree.root) {
    let rendered = renderNode(ctrl, view, tree.root, "root", null, usedChartKeys, null);
    // 跨设备或清理过 localStorage 时：根据紧随其后的用户消息自动匹配本卡片里点过的 @ToAssistant 按钮
    if (!ctrl.submittedAction && ctrl.final && actionCandidates.length) {
      const nextUser = findFollowingUserText(ctrl.host);
      if (nextUser) {
        const matched = actionCandidates.find((c) => c.prompt && (nextUser === c.prompt || nextUser.startsWith(`${c.prompt}\n`)));
        if (matched) {
          ctrl.submittedAction = { actionId: matched.actionId, label: matched.label };
          saveSubmittedAction(ctrl.convKey, ctrl.source, ctrl.submittedAction);
          ctrl.formFields.clear();
          rendered = renderNode(ctrl, view, tree.root, "root", null, usedChartKeys, null);
        }
      }
    }
    if (rendered) ctrl.canvas.replaceChildren(rendered);
    else ctrl.canvas.replaceChildren();
  } else if (isStreaming) {
    ctrl.canvas.replaceChildren(h("div", { class: "diagram-wait oui-wait" }, "界面生成中…"));
  } else {
    ctrl.canvas.replaceChildren();
  }
  ctrl.usedMediaSpecs = null;
  ctrl.actionCandidates = null;
  ctrl.renderedOnce = true;

  // 清理本轮不再出现的 ECharts 实例与媒体缓存
  for (const [key, entry] of ctrl.charts) {
    if (!usedChartKeys.has(key)) {
      unmountDiagrams(entry.box);
      ctrl.charts.delete(key);
    }
  }
  for (const key of ctrl.media.keys()) {
    if (!usedMediaSpecs.has(key)) ctrl.media.delete(key);
  }
  if (ctrl.activePreview && usedMediaSpecs.get(ctrl.activePreview.mediaKey) !== ctrl.activePreview.specKey) {
    ctrl.host._closePreview?.();
    ctrl.activePreview = null;
  }

  if (activeKey) {
    const nextFocus = ctrl.controls.get(activeKey);
    if (nextFocus?.isConnected && document.activeElement !== nextFocus) {
      nextFocus.focus({ preventScroll: true });
      if (selStart != null && selEnd != null && typeof nextFocus.setSelectionRange === "function") {
        try {
          nextFocus.setSelectionRange(selStart, selEnd);
        } catch {
          // number / date 等 input 不支持 setSelectionRange
        }
      }
    }
  }

  ctrl.host.classList.toggle("is-streaming", isStreaming);
  ctrl.statusEl.textContent = isStreaming ? "界面生成中…" : "";
  ctrl.statusEl.hidden = !isStreaming;
  ctrl.footer.hidden = !isStreaming;
  syncErrorBanner(ctrl);
}

function syncErrorBanner(ctrl) {
  if (!ctrl.final) {
    ctrl.errorEl.hidden = true;
    return;
  }
  if (!ctrl.hasRoot) {
    const first = ctrl.lastErrors[0]?.message;
    ctrl.errorEl.textContent = first ? `OpenUI 解析失败（已显示源码）：${first}` : "OpenUI 内容解析失败，已显示源码";
    ctrl.errorEl.hidden = false;
    ctrl.pre.hidden = false;
    ctrl.host.classList.add("broken");
  } else {
    ctrl.errorEl.hidden = true;
    ctrl.host.classList.remove("broken");
  }
}

// ---------- Action 执行（Phase 2：@ToAssistant / @OpenUrl / Form 提交） ----------

async function handleRuntimeAction(ctrl, event) {
  if (!event) return;
  if (event.type === "open_url") {
    const safeUrl = sanitizeOpenUrl(event.params?.url);
    if (!safeUrl) {
      toast("已拦截不安全的链接地址");
      return;
    }
    window.open(safeUrl, "_blank", "noopener,noreferrer");
    return;
  }

  if (event.type === "continue_conversation") {
    const formValues = ctrl.activeFormValues;
    ctrl.activeFormValues = null;
    const btn = ctrl.activeButton;
    const actionId = ctrl.activeActionId;
    const actionLabel = ctrl.activeActionLabel || event.humanFriendlyMessage || "";
    ctrl.activeButton = null;
    ctrl.activeActionId = null;
    ctrl.activeActionLabel = null;
    if (ctrl.submitting || ctrl.submittedAction) return;
    if (btn && ctrl.pendingButtons.has(btn)) return;

    const message = formatOpenUIActionMessage(event, formValues);
    const detail = { message, event, promise: null };
    const customEvent = new CustomEvent("aloft:openui-action", { bubbles: true, cancelable: true, detail });
    const unhandled = ctrl.host.dispatchEvent(customEvent);

    if (unhandled && !detail.promise) {
      try {
        await navigator.clipboard.writeText(message);
        toast("当前视图不支持直接发送，已复制操作内容");
      } catch {
        toast("当前视图不支持直接发送");
      }
      return;
    }

    ctrl.submitting = true;
    if (btn) {
      ctrl.pendingButtons.add(btn);
      btn.disabled = true;
      btn.classList.add("is-busy");
    }
    scheduleRender(ctrl);
    try {
      await detail.promise;
      ctrl.submittedAction = { actionId: actionId || `action:${actionLabel}`, label: actionLabel, message };
      saveSubmittedAction(ctrl.convKey, ctrl.source, ctrl.submittedAction);
    } catch (err) {
      if (err?.message) toast(err.message);
    } finally {
      ctrl.submitting = false;
      if (btn) {
        ctrl.pendingButtons.delete(btn);
        btn.classList.remove("is-busy");
      }
      scheduleRender(ctrl);
    }
  }
}

// ---------- 表单上下文与字段校验 ----------

function validateFormScope(ctrl, formCtx) {
  if (!formCtx) return { valid: true, values: null };
  const fields = ctrl.formFields.get(formCtx.name);
  if (!fields) return { valid: true, values: {} };
  const errors = {};
  const values = {};
  let valid = true;
  let firstInvalidTab = null;
  for (const [name, reg] of fields) {
    const val = reg.getValue();
    values[name] = val;
    const err = validateValue(val, reg);
    if (err) {
      errors[name] = err;
      valid = false;
      if (!firstInvalidTab && reg.tabCtx) firstInvalidTab = reg.tabCtx;
    }
  }
  ctrl.formErrors.set(formCtx.name, errors);
  if (!valid) {
    // 校验失败的字段在隐藏页签里时，自动切回该页签让用户直接看到错误提示
    if (firstInvalidTab) firstInvalidTab.activate();
    scheduleRender(ctrl);
  }
  return { valid, values };
}

function isValidIsoDate(s) {
  if (typeof s !== "string" || !ISO_DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function validateValue(val, reg) {
  const empty = val === undefined || val === null || (typeof val === "string" && !val.trim());
  if (reg.required && empty) return `请填写「${reg.label || reg.name}」`;
  if (!empty && reg.inputType === "email" && typeof val === "string" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim())) {
    return "请输入有效的邮箱地址";
  }
  if (!empty && reg.inputType === "url" && typeof val === "string" && !sanitizeOpenUrl(val)) {
    return "请输入以 http:// 或 https:// 开头的链接";
  }
  if (!empty && reg.inputType === "date" && !isValidIsoDate(String(val))) {
    return "请选择有效日期（YYYY-MM-DD）";
  }
  if (!empty && reg.inputType === "number" && !Number.isFinite(Number(val))) {
    return "请输入有效数字";
  }
  return null;
}

function clearFieldError(ctrl, formCtx, name) {
  if (!formCtx) return;
  const errs = ctrl.formErrors.get(formCtx.name);
  if (errs?.[name]) {
    delete errs[name];
    scheduleRender(ctrl);
  }
}

function registerFormField(ctrl, formCtx, field) {
  if (!formCtx || !field.name) return;
  let map = ctrl.formFields.get(formCtx.name);
  if (!map) {
    map = new Map();
    ctrl.formFields.set(formCtx.name, map);
  }
  map.set(field.name, field);
}

function getFieldError(ctrl, formCtx, name) {
  if (!formCtx || !name) return null;
  return ctrl.formErrors.get(formCtx.name)?.[name] ?? null;
}

function resolveField(ctrl, view, formCtx, name, bindingValue, componentType, fallbackValue, coerce) {
  const formName = formCtx?.name;
  const stateField = ctrl.core.resolveStateField(
    name,
    bindingValue,
    view.store,
    view.evaluationContext,
    (n) => view.getFieldValue(formName, n),
    (n, val) => view.setFieldValue(formName, componentType, n, val),
  );
  const raw = stateField.value !== undefined && stateField.value !== null ? stateField.value : fallbackValue;
  const current = coerce ? coerce(raw) : raw;
  if (!stateField.isReactive && stateField.value === undefined && fallbackValue !== undefined) {
    view.applyDefault({
      formName,
      componentType,
      name,
      existingValue: view.getFieldValue(formName, name),
      defaultValue: current,
    });
  }
  const read = () => {
    const latest = ctrl.core.resolveStateField(
      name,
      bindingValue,
      view.store,
      view.evaluationContext,
      (n) => view.getFieldValue(formName, n),
      (n, val) => view.setFieldValue(formName, componentType, n, val),
    ).value;
    const val = latest !== undefined && latest !== null ? latest : fallbackValue;
    return coerce ? coerce(val) : val;
  };
  return { ...stateField, value: current, read };
}

function getControl(ctrl, key, create) {
  let el = ctrl.controls.get(key);
  if (!el) {
    el = create();
    el.dataset.ouiCtrlKey = key;
    ctrl.controls.set(key, el);
  }
  return el;
}

function bindImeHandlers(ctrl, el, onCommit) {
  el.oncompositionstart = () => {
    el._composing = true;
    ctrl.composing = true;
  };
  el.oncompositionend = () => {
    el._composing = false;
    ctrl.composing = false;
    onCommit();
    if (ctrl.renderDeferred) scheduleRender(ctrl);
  };
}

// ---------- AST 节点递归渲染 ----------

function renderChildren(ctrl, view, items, basePath, formCtx, usedChartKeys, tabCtx) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const child = items[i];
    if (child == null) continue;
    if (ctrl.core.isElementNode(child)) {
      const el = renderNode(ctrl, view, child, `${basePath}.${i}`, formCtx, usedChartKeys, tabCtx);
      if (el) out.push(el);
    } else if (typeof child === "string" || typeof child === "number") {
      out.push(h("div", { class: "oui-node oui-text" }, renderInlineMarkdown(String(child))));
    }
  }
  return out;
}

function renderNode(ctrl, view, node, path, formCtx, usedChartKeys, tabCtx) {
  if (!node || !ctrl.core.isElementNode(node)) return null;
  const p = node.props ?? {};
  // 包含渲染路径，避免同一语句被重复引用时缓存键冲突
  const nodeKey = `${path}:${node.statementId || node.componentId || ""}:${node.typeName}`;

  switch (node.typeName) {
    case "Stack": {
      const dir = p.direction === "row" ? "row" : "column";
      const gap = p.gap === "sm" || p.gap === "lg" ? p.gap : "md";
      const align = ["start", "center", "end", "stretch"].includes(p.align) ? p.align : "stretch";
      return h(
        "div",
        { class: "oui-node oui-stack", "data-dir": dir, "data-gap": gap, "data-align": align },
        renderChildren(ctrl, view, p.children, `${path}.c`, formCtx, usedChartKeys, tabCtx),
      );
    }

    case "Grid": {
      const cols = Math.min(Math.max(Math.round(Number(p.columns) || 2), 1), 4);
      const gap = p.gap === "sm" || p.gap === "lg" ? p.gap : "md";
      return h(
        "div",
        { class: "oui-node oui-grid", "data-gap": gap, style: { "--oui-cols": String(cols) } },
        renderChildren(ctrl, view, p.children, `${path}.c`, formCtx, usedChartKeys, tabCtx),
      );
    }

    case "Card": {
      return h(
        "section",
        { class: "oui-node oui-card" },
        p.title || p.subtitle
          ? h(
              "div",
              { class: "oui-card-head" },
              p.title ? h("div", { class: "oui-card-title" }, String(p.title)) : null,
              p.subtitle ? h("div", { class: "oui-card-sub" }, String(p.subtitle)) : null,
            )
          : null,
        h("div", { class: "oui-card-body" }, renderChildren(ctrl, view, p.children, `${path}.c`, formCtx, usedChartKeys, tabCtx)),
      );
    }

    case "Divider":
      return h("hr", { class: "oui-node oui-divider" });

    case "Header":
      return h(
        "div",
        { class: "oui-node oui-header" },
        h("h4", { class: "oui-title" }, String(p.title ?? "")),
        p.subtitle ? h("p", { class: "oui-subtitle" }, String(p.subtitle)) : null,
      );

    case "Text": {
      const size = ["sm", "md", "lg"].includes(p.size) ? p.size : "md";
      const tone = ["default", "muted", "accent", "success", "warning", "danger"].includes(p.tone) ? p.tone : "default";
      return h("div", { class: "oui-node oui-text", "data-size": size, "data-tone": tone }, renderInlineMarkdown(p.content ?? ""));
    }

    case "Metric": {
      const tone = ["default", "success", "warning", "danger"].includes(p.tone) ? p.tone : "default";
      return h(
        "div",
        { class: "oui-node oui-metric", "data-tone": tone },
        h("div", { class: "oui-metric-label" }, String(p.label ?? "")),
        h("div", { class: "oui-metric-value" }, p.value !== undefined && p.value !== null ? String(p.value) : "—"),
        p.delta ? h("div", { class: "oui-metric-delta" }, String(p.delta)) : null,
      );
    }

    case "Badge": {
      const tone = ["default", "info", "success", "warning", "danger"].includes(p.tone) ? p.tone : "default";
      return h("span", { class: "oui-node oui-badge", "data-tone": tone }, String(p.label ?? ""));
    }

    case "Callout": {
      const tone = ["info", "success", "warning", "danger"].includes(p.tone) ? p.tone : "info";
      return h(
        "div",
        { class: "oui-node oui-callout", "data-tone": tone },
        h("div", { class: "oui-callout-title" }, String(p.title ?? "")),
        p.body ? h("div", { class: "oui-callout-body" }, renderInlineMarkdown(p.body)) : null,
      );
    }

    case "Progress": {
      const max = Number(p.max) > 0 ? Number(p.max) : 100;
      const val = Number.isFinite(Number(p.value)) ? Number(p.value) : 0;
      const pct = Math.min(Math.max((val / max) * 100, 0), 100);
      const tone = ["default", "success", "warning", "danger"].includes(p.tone) ? p.tone : "default";
      return h(
        "div",
        { class: "oui-node oui-progress", "data-tone": tone },
        h(
          "div",
          { class: "oui-progress-head" },
          h("span", { class: "oui-progress-label" }, String(p.label ?? "")),
          h("span", { class: "oui-progress-val" }, `${Math.round(pct)}%`),
        ),
        h("div", { class: "oui-progress-track" }, h("div", { class: "oui-progress-bar", style: { width: `${pct}%` } })),
      );
    }

    case "KeyValue": {
      const items = Array.isArray(p.items) ? p.items : [];
      return h(
        "dl",
        { class: "oui-node oui-kv" },
        items.map((it) =>
          h(
            "div",
            { class: "oui-kv-row" },
            h("dt", { class: "oui-kv-key" }, String(it?.label ?? "")),
            h("dd", { class: "oui-kv-val" }, formatCell(it?.value)),
          ),
        ),
      );
    }

    case "Table": {
      const { cols, rows } = normalizeTableData(p.columns, p.rows);
      return h(
        "div",
        { class: "oui-node oui-table-wrap" },
        p.caption ? h("div", { class: "oui-table-caption" }, String(p.caption)) : null,
        h(
          "table",
          { class: "oui-table" },
          h(
            "thead",
            {},
            h("tr", {}, cols.map((col) => h("th", { style: { textAlign: col.align } }, col.label))),
          ),
          h(
            "tbody",
            {},
            rows.map((r) => h("tr", {}, r.map((cell, idx) => h("td", { style: { textAlign: cols[idx]?.align || "left" } }, cell)))),
          ),
        ),
      );
    }

    case "Chart": {
      if (view.isStreaming) {
        return h("div", { class: "oui-node diagram pending in-openui" }, h("div", { class: "diagram-wait" }, "图表生成中…"));
      }
      const chartSpec = normalizeChartProps(p);
      const chartKey = `chart:${nodeKey}`;
      const specKey = JSON.stringify(chartSpec);
      usedChartKeys.add(chartKey);
      const cached = ctrl.charts.get(chartKey);
      if (cached && cached.specKey === specKey) {
        return cached.box;
      }
      if (cached) unmountDiagrams(cached.box);
      const box = createChartElement(chartSpec);
      box.classList.add("oui-node");
      ctrl.charts.set(chartKey, { specKey, box });
      return box;
    }

    case "Image": {
      if (view.isStreaming) {
        return h("div", { class: "oui-node oui-media-wait", role: "status" }, "图片加载中…");
      }
      const item = normalizeImageItem({ src: p.src, preview: p.preview, caption: p.caption });
      if (!item) {
        return h("div", { class: "oui-node oui-media-error", role: "status" }, "图片需要使用已下载的本地绝对路径");
      }
      if (!ctrl.convKey) {
        return h("div", { class: "oui-node oui-media-empty", role: "status" }, "当前视图不支持加载本地图片");
      }
      const mediaKey = `image:${nodeKey}`;
      const previewSpecKey = JSON.stringify({ convKey: ctrl.convKey, item });
      const specKey = previewSpecKey;
      ctrl.usedMediaSpecs?.set(mediaKey, previewSpecKey);
      const cached = ctrl.media.get(mediaKey);
      if (cached && cached.specKey === specKey) return cached.box;

      const thumbUrl = conversationFileUrl(ctrl.convKey, item.src);
      const previewUrl = conversationFileUrl(ctrl.convKey, item.preview);
      const title = item.caption || item.src.split(/[\\/]/).pop() || "图片";
      const viewerItem = {
        src: previewUrl,
        fallback: thumbUrl,
        download: conversationFileUrl(ctrl.convKey, item.preview, true),
        fallbackDownload: conversationFileUrl(ctrl.convKey, item.src, true),
        title,
        detail: "",
      };
      const img = h("img", { src: thumbUrl, alt: title, loading: "lazy", decoding: "async", draggable: "false" });
      const btn = h(
        "button",
        {
          type: "button",
          class: "oui-image-btn",
          "aria-label": `查看 ${title}`,
          onclick: () => {
            ctrl.activePreview = { mediaKey, specKey: previewSpecKey };
            openImageViewer(ctrl.host, viewerItem.src, viewerItem.title, btn, {
              kind: "照片",
              gallery: [viewerItem],
              start: 0,
            });
          },
        },
        img,
      );
      img.onerror = () => {
        if (previewUrl !== thumbUrl && img.getAttribute("src") !== previewUrl) img.src = previewUrl;
        else {
          btn.classList.add("is-broken");
          img.replaceWith(h("span", { class: "oui-gallery-broken" }, "图片无法加载"));
        }
      };
      const box = h(
        "figure",
        { class: "oui-node oui-image" },
        btn,
        item.caption ? h("figcaption", { class: "oui-image-caption" }, item.caption) : null,
      );
      ctrl.media.set(mediaKey, { specKey, box });
      return box;
    }

    case "ImageGallery": {
      if (view.isStreaming) {
        return h("div", { class: "oui-node oui-media-wait", role: "status" }, "图片加载中…");
      }
      const parsed = normalizeGalleryProps(p);
      if (parsed.error === "limit") {
        return h("div", { class: "oui-node oui-media-error", role: "status" }, "图片列表每次最多展示 200 张");
      }
      if (parsed.error === "path") {
        return h("div", { class: "oui-node oui-media-error", role: "status" }, "图片需要使用已下载的本地绝对路径");
      }
      const { items, title, columns, total } = parsed;
      if (!items.length) {
        return h("div", { class: "oui-node oui-media-empty", role: "status" }, title ? `${title} · 没有图片` : "没有图片");
      }
      if (!ctrl.convKey) {
        return h("div", { class: "oui-node oui-media-empty", role: "status" }, "当前视图不支持加载本地图片");
      }

      const mediaKey = `gallery:${nodeKey}`;
      const expanded = ctrl.expandedGalleries.has(mediaKey);
      const previewSpecKey = JSON.stringify({ convKey: ctrl.convKey, items });
      const specKey = JSON.stringify({ convKey: ctrl.convKey, expanded, title, columns, total, items });
      ctrl.usedMediaSpecs?.set(mediaKey, previewSpecKey);
      const cached = ctrl.media.get(mediaKey);
      if (cached && cached.specKey === specKey) return cached.box;

      const viewerGallery = items.map((item, i) => {
        const thumbUrl = conversationFileUrl(ctrl.convKey, item.src);
        const previewUrl = conversationFileUrl(ctrl.convKey, item.preview);
        return {
          src: previewUrl,
          fallback: thumbUrl,
          download: conversationFileUrl(ctrl.convKey, item.preview, true),
          fallbackDownload: conversationFileUrl(ctrl.convKey, item.src, true),
          title: item.title || `图片 ${i + 1}`,
          detail: [item.date, item.caption].filter(Boolean).join(" · "),
        };
      });

      const collapsed = !expanded && items.length > GALLERY_COLLAPSE_LIMIT;
      const visibleCount = collapsed ? GALLERY_COLLAPSE_LIMIT : items.length;
      const remaining = items.length - visibleCount;

      const tiles = [];
      for (let i = 0; i < visibleCount; i++) {
        const item = items[i];
        const vItem = viewerGallery[i];
        const thumbUrl = vItem.fallback;
        const previewUrl = vItem.src;
        const label = item.title || item.caption;
        const img = h("img", { src: thumbUrl, alt: vItem.title, loading: "lazy", decoding: "async", draggable: "false" });
        const isOverflowTile = collapsed && i === visibleCount - 1 && remaining > 0;
        const tile = h(
          "button",
          {
            type: "button",
            class: `oui-gallery-tile${isOverflowTile ? " has-more" : ""}`,
            "aria-label": isOverflowTile
              ? `查看 ${vItem.title}，还有 ${remaining} 张图片`
              : `查看 ${vItem.title}（第 ${i + 1} / ${items.length} 张）`,
            onclick: () => {
              ctrl.activePreview = { mediaKey, specKey: previewSpecKey };
              openImageViewer(ctrl.host, vItem.src, vItem.title, tile, {
                kind: "照片",
                gallery: viewerGallery,
                start: i,
              });
            },
          },
          img,
          label && !isOverflowTile ? h("span", { class: "oui-gallery-caption" }, label) : null,
          isOverflowTile ? h("span", { class: "oui-gallery-more", "aria-hidden": "true" }, `+${remaining}`) : null,
        );
        img.onerror = () => {
          if (previewUrl !== thumbUrl && img.getAttribute("src") !== previewUrl) img.src = previewUrl;
          else {
            tile.classList.add("is-broken");
            img.replaceWith(h("span", { class: "oui-gallery-broken" }, "图片无法加载"));
          }
        };
        tiles.push(tile);
      }

      const quantity = total > items.length ? `已载入 ${items.length} / 共 ${total} 张` : `${items.length} 张图片`;
      const showHead = Boolean(title) || total > items.length || items.length > 1;
      const toggleBtn = items.length > GALLERY_COLLAPSE_LIMIT
        ? h(
            "button",
            {
              type: "button",
              class: "oui-gallery-toggle",
              onclick: () => {
                if (expanded) ctrl.expandedGalleries.delete(mediaKey);
                else ctrl.expandedGalleries.add(mediaKey);
                scheduleRender(ctrl);
              },
            },
            expanded ? "收起图片" : `展开全部 ${items.length} 张`,
          )
        : null;

      const grid = h(
        "div",
        {
          class: "oui-gallery-grid",
          "data-single": items.length === 1 ? "true" : "false",
        },
        tiles,
      );
      grid.style.setProperty("--oui-gallery-cols", String(columns));

      const box = h(
        "section",
        { class: "oui-node oui-gallery", "aria-label": title || "图片" },
        showHead
          ? h(
              "div",
              { class: "oui-gallery-head" },
              title ? h("strong", { class: "oui-gallery-title" }, title) : h("span", { class: "oui-gallery-title-spacer" }),
              h("span", { class: "oui-gallery-count" }, quantity),
            )
          : null,
        grid,
        toggleBtn ? h("div", { class: "oui-gallery-foot" }, toggleBtn) : null,
      );
      ctrl.media.set(mediaKey, { specKey, box });
      return box;
    }

    case "Tabs": {
      const rawItems = Array.isArray(p.items) ? p.items.filter((it) => ctrl.core.isElementNode(it)) : [];
      if (!rawItems.length) return null;
      const firstId = String(rawItems[0].props?.id ?? "0");
      const tabKey = `tabs:${nodeKey}`;
      const isReactive = ctrl.core.isReactiveAssign(p.active);
      let activeId;
      let setActiveId;
      if (isReactive) {
        const sf = resolveField(ctrl, view, formCtx, tabKey, p.active, "Tabs", firstId);
        activeId = sf.value ? String(sf.value) : firstId;
        setActiveId = (id) => sf.setValue(id);
      } else {
        if (!ctrl.localTabs.has(tabKey)) {
          ctrl.localTabs.set(tabKey, typeof p.active === "string" && p.active ? p.active : firstId);
        }
        activeId = ctrl.localTabs.get(tabKey);
        setActiveId = (id) => {
          ctrl.localTabs.set(tabKey, id);
          scheduleRender(ctrl);
        };
      }
      const current = rawItems.find((it) => String(it.props?.id ?? "") === activeId) ?? rawItems[0];
      const currentId = String(current.props?.id ?? firstId);
      // 渲染全部页签面板并用 hidden 切换，确保表单分布在多页签时所有字段都会注册、校验并提交
      return h(
        "div",
        { class: "oui-node oui-tabs" },
        h(
          "div",
          { class: "oui-tab-list", role: "tablist" },
          rawItems.map((it, idx) => {
            const id = String(it.props?.id ?? idx);
            const label = String(it.props?.label ?? id);
            const on = id === currentId;
            return h(
              "button",
              {
                type: "button",
                role: "tab",
                class: `oui-tab-btn${on ? " active" : ""}`,
                "aria-selected": String(on),
                onclick: () => setActiveId(id),
              },
              label,
            );
          }),
        ),
        rawItems.map((it, idx) => {
          const id = String(it.props?.id ?? idx);
          const on = id === currentId;
          const childTabCtx = {
            activate: () => {
              tabCtx?.activate();
              setActiveId(id);
            },
          };
          return h(
            "div",
            { class: "oui-tab-panel", role: "tabpanel", hidden: !on },
            renderChildren(ctrl, view, it.props?.children, `${path}.tab.${id}`, formCtx, usedChartKeys, childTabCtx),
          );
        }),
      );
    }

    case "TabItem":
      return h("div", { class: "oui-node" }, renderChildren(ctrl, view, p.children, `${path}.ti`, formCtx, usedChartKeys, tabCtx));

    case "Accordion": {
      const rawItems = Array.isArray(p.items) ? p.items.filter((it) => ctrl.core.isElementNode(it)) : [];
      return h(
        "div",
        { class: "oui-node oui-accordion" },
        rawItems.map((it, idx) => renderNode(ctrl, view, it, `${path}.acc.${idx}`, formCtx, usedChartKeys, tabCtx)),
      );
    }

    case "AccordionItem": {
      const accKey = `acc:${nodeKey}`;
      if (!ctrl.localAccordions.has(accKey)) ctrl.localAccordions.set(accKey, !!p.open);
      const isOpen = ctrl.localAccordions.get(accKey);
      const det = h(
        "details",
        {
          class: "oui-node oui-acc-item",
          open: isOpen,
          ontoggle: (e) => {
            ctrl.localAccordions.set(accKey, e.currentTarget.open);
          },
        },
        h("summary", { class: "oui-acc-summary" }, String(p.title ?? "")),
        h("div", { class: "oui-acc-body" }, renderChildren(ctrl, view, p.children, `${path}.ab`, formCtx, usedChartKeys, tabCtx)),
      );
      return det;
    }

    // ---------- Phase 2：交互表单与动作组件 ----------

    case "Form": {
      const formName = String(p.name || `form_${path}`);
      const formActionId = `form:${formName}:${nodeKey}`;
      const formSubmitLabel = String(p.submitLabel || "提交表单");
      const formLocked = Boolean(ctrl.submittedAction || ctrl.submitting);
      const nextFormCtx = { name: formName, action: p.action, submitLabel: p.submitLabel, locked: formLocked };
      const submitForm = async (submitBtn, actionId = formActionId, label = formSubmitLabel) => {
        if (view.isStreaming || ctrl.submitting || ctrl.submittedAction) return;
        const { valid, values } = validateFormScope(ctrl, nextFormCtx);
        if (!valid) return;
        ctrl.activeFormValues = values;
        ctrl.activeButton = submitBtn ?? null;
        ctrl.activeActionId = actionId;
        ctrl.activeActionLabel = label;
        await view.triggerAction(label, formName, p.action);
      };
      nextFormCtx.submit = submitForm;

      const children = renderChildren(ctrl, view, p.children, `${path}.f`, nextFormCtx, usedChartKeys, tabCtx);
      let submitBtn = null;
      if (p.submitLabel) {
        const isSelected = ctrl.submittedAction?.actionId === formActionId;
        const formStep = Array.isArray(p.action?.steps) ? p.action.steps.find((s) => s.type === "continue_conversation") : null;
        ctrl.actionCandidates?.push({
          actionId: formActionId,
          label: formSubmitLabel,
          prompt: String(formStep?.message ?? formSubmitLabel).trim(),
        });
        submitBtn = h(
          "button",
          {
            type: "submit",
            class: `oui-btn${isSelected ? " is-selected" : ctrl.submittedAction ? " is-locked" : ""}`,
            "data-variant": "primary",
            "aria-pressed": isSelected ? "true" : null,
            disabled: view.isStreaming || formLocked,
          },
          isSelected ? h("span", { class: "oui-btn-check", "aria-hidden": "true" }, "✓") : null,
          formSubmitLabel,
        );
      }
      return h(
        "form",
        {
          class: "oui-node oui-form",
          novalidate: true,
          onsubmit: (e) => {
            e.preventDefault();
            void submitForm(submitBtn ?? e.submitter ?? null);
          },
        },
        children,
        submitBtn ? h("div", { class: "oui-btn-row", "data-align": "end" }, submitBtn) : null,
      );
    }

    case "Input": {
      const name = String(p.name || `input_${path}`);
      const inputType = ["text", "number", "email", "url", "date"].includes(p.type) ? p.type : "text";
      const coerce = inputType === "date" ? (v) => (isValidIsoDate(String(v ?? "")) ? String(v) : "") : (v) => (v == null ? "" : String(v));
      const sf = resolveField(ctrl, view, formCtx, name, p.value, "Input", "", coerce);
      registerFormField(ctrl, formCtx, { name, label: p.label, required: !!p.required, inputType, tabCtx, getValue: () => sf.read() });
      const ctrlKey = `input:${formCtx?.name ?? ""}:${name}:${nodeKey}`;
      const input = getControl(ctrl, ctrlKey, () => h("input", { class: "oui-input" }));
      input.type = inputType;
      input.name = name;
      input.placeholder = String(p.placeholder ?? "");
      input.required = !!p.required;
      input.disabled = view.isStreaming || !!formCtx?.locked;
      const strVal = sf.value;
      if (!input._composing && (document.activeElement !== input || input.value !== strVal)) {
        if (input.value !== strVal) input.value = strVal;
      }
      const commit = () => {
        clearFieldError(ctrl, formCtx, name);
        sf.setValue(input.value);
      };
      bindImeHandlers(ctrl, input, commit);
      input.oninput = (e) => {
        if (e.isComposing || input._composing) return;
        commit();
      };
      const err = getFieldError(ctrl, formCtx, name);
      return h(
        "div",
        { class: `oui-node oui-field${err ? " has-error" : ""}` },
        p.label ? h("label", { class: "oui-label" }, String(p.label), p.required ? h("span", { class: "oui-req" }, "*") : null) : null,
        input,
        err ? h("div", { class: "oui-field-err" }, err) : null,
      );
    }

    case "TextArea": {
      const name = String(p.name || `textarea_${path}`);
      const sf = resolveField(ctrl, view, formCtx, name, p.value, "TextArea", "", (v) => (v == null ? "" : String(v)));
      registerFormField(ctrl, formCtx, { name, label: p.label, required: !!p.required, tabCtx, getValue: () => sf.read() });
      const ctrlKey = `textarea:${formCtx?.name ?? ""}:${name}:${nodeKey}`;
      const ta = getControl(ctrl, ctrlKey, () => h("textarea", { class: "oui-textarea" }));
      ta.name = name;
      ta.rows = Math.min(Math.max(Math.round(Number(p.rows) || 3), 2), 12);
      ta.placeholder = String(p.placeholder ?? "");
      ta.required = !!p.required;
      ta.disabled = view.isStreaming || !!formCtx?.locked;
      const strVal = sf.value;
      if (!ta._composing && (document.activeElement !== ta || ta.value !== strVal)) {
        if (ta.value !== strVal) ta.value = strVal;
      }
      const commit = () => {
        clearFieldError(ctrl, formCtx, name);
        sf.setValue(ta.value);
      };
      bindImeHandlers(ctrl, ta, commit);
      ta.oninput = (e) => {
        if (e.isComposing || ta._composing) return;
        commit();
      };
      const err = getFieldError(ctrl, formCtx, name);
      return h(
        "div",
        { class: `oui-node oui-field${err ? " has-error" : ""}` },
        p.label ? h("label", { class: "oui-label" }, String(p.label), p.required ? h("span", { class: "oui-req" }, "*") : null) : null,
        ta,
        err ? h("div", { class: "oui-field-err" }, err) : null,
      );
    }

    case "Select": {
      const name = String(p.name || `select_${path}`);
      const opts = normalizeOptions(p.options);
      const validValues = new Set(opts.map((o) => o.value));
      const fallback = opts[0]?.value ?? "";
      const coerce = (v) => {
        const s = v == null ? "" : String(v);
        return validValues.has(s) ? s : fallback;
      };
      const sf = resolveField(ctrl, view, formCtx, name, p.value, "Select", fallback, coerce);
      registerFormField(ctrl, formCtx, { name, label: p.label, required: !!p.required, tabCtx, getValue: () => sf.read() });
      const ctrlKey = `select:${formCtx?.name ?? ""}:${name}:${nodeKey}`;
      const sel = getControl(ctrl, ctrlKey, () => h("select", { class: "oui-select" }));
      sel.name = name;
      sel.disabled = view.isStreaming || !!formCtx?.locked;
      const curVal = sf.value;
      sel.replaceChildren(...opts.map((o) => h("option", { value: o.value, selected: o.value === curVal }, o.label)));
      sel.value = curVal;
      sel.onchange = () => {
        clearFieldError(ctrl, formCtx, name);
        sf.setValue(sel.value);
      };
      const err = getFieldError(ctrl, formCtx, name);
      return h(
        "div",
        { class: `oui-node oui-field${err ? " has-error" : ""}` },
        p.label ? h("label", { class: "oui-label" }, String(p.label), p.required ? h("span", { class: "oui-req" }, "*") : null) : null,
        sel,
        err ? h("div", { class: "oui-field-err" }, err) : null,
      );
    }

    case "Switch": {
      const name = String(p.name || `switch_${path}`);
      const sf = resolveField(ctrl, view, formCtx, name, p.checked, "Switch", false, (v) => Boolean(v));
      const checked = sf.value;
      registerFormField(ctrl, formCtx, { name, label: p.label, required: false, tabCtx, getValue: () => sf.read() });
      const toggle = h(
        "button",
        {
          type: "button",
          role: "switch",
          class: `oui-switch${checked ? " on" : ""}`,
          "aria-checked": String(checked),
          disabled: view.isStreaming || !!formCtx?.locked,
          onclick: () => sf.setValue(!checked),
        },
        h("span", { class: "oui-switch-thumb" }),
      );
      return h(
        "div",
        { class: "oui-node oui-toggle-row" },
        h(
          "div",
          { class: "oui-toggle-copy" },
          h("span", { class: "oui-toggle-label" }, String(p.label ?? "")),
          p.description ? h("span", { class: "oui-toggle-desc" }, String(p.description)) : null,
        ),
        toggle,
      );
    }

    case "Checkbox": {
      const name = String(p.name || `checkbox_${path}`);
      const sf = resolveField(ctrl, view, formCtx, name, p.checked, "Checkbox", false, (v) => Boolean(v));
      const checked = sf.value;
      registerFormField(ctrl, formCtx, { name, label: p.label, required: false, tabCtx, getValue: () => sf.read() });
      const box = h("input", {
        type: "checkbox",
        class: "oui-checkbox",
        checked,
        disabled: view.isStreaming || !!formCtx?.locked,
        onchange: () => sf.setValue(box.checked),
      });
      return h(
        "label",
        { class: "oui-node oui-check-row" },
        box,
        h(
          "span",
          { class: "oui-toggle-copy" },
          h("span", { class: "oui-toggle-label" }, String(p.label ?? "")),
          p.description ? h("span", { class: "oui-toggle-desc" }, String(p.description)) : null,
        ),
      );
    }

    case "RadioGroup": {
      const name = String(p.name || `radio_${path}`);
      const opts = normalizeOptions(p.options);
      const validValues = new Set(opts.map((o) => o.value));
      const fallback = opts[0]?.value ?? "";
      const coerce = (v) => {
        const s = v == null ? "" : String(v);
        return validValues.has(s) ? s : fallback;
      };
      const sf = resolveField(ctrl, view, formCtx, name, p.value, "RadioGroup", fallback, coerce);
      registerFormField(ctrl, formCtx, { name, label: p.label, required: !!p.required, tabCtx, getValue: () => sf.read() });
      const curVal = sf.value;
      const err = getFieldError(ctrl, formCtx, name);
      return h(
        "fieldset",
        { class: `oui-node oui-field oui-radios${err ? " has-error" : ""}` },
        p.label ? h("legend", { class: "oui-label" }, String(p.label), p.required ? h("span", { class: "oui-req" }, "*") : null) : null,
        h(
          "div",
          { class: "oui-radio-list" },
          opts.map((o) => {
            const on = o.value === curVal;
            return h(
              "button",
              {
                type: "button",
                role: "radio",
                class: `oui-radio-pill${on ? " on" : ""}`,
                "aria-checked": String(on),
                disabled: view.isStreaming || !!formCtx?.locked,
                onclick: () => {
                  clearFieldError(ctrl, formCtx, name);
                  sf.setValue(o.value);
                },
              },
              o.label,
            );
          }),
        ),
        err ? h("div", { class: "oui-field-err" }, err) : null,
      );
    }

    case "Slider": {
      const name = String(p.name || `slider_${path}`);
      const min = Number.isFinite(Number(p.min)) ? Number(p.min) : 0;
      const rawMax = Number.isFinite(Number(p.max)) ? Number(p.max) : 100;
      const max = rawMax >= min ? rawMax : min;
      const step = Number(p.step) > 0 ? Number(p.step) : 1;
      const clamp = (v) => {
        const n = Number.isFinite(Number(v)) ? Number(v) : min;
        return Math.min(Math.max(n, min), max);
      };
      const sf = resolveField(ctrl, view, formCtx, name, p.value, "Slider", min, clamp);
      const numVal = sf.value;
      registerFormField(ctrl, formCtx, { name, label: p.label, required: false, tabCtx, getValue: () => sf.read() });
      const ctrlKey = `slider:${formCtx?.name ?? ""}:${name}:${nodeKey}`;
      const range = getControl(ctrl, ctrlKey, () => h("input", { type: "range", class: "oui-slider" }));
      range.min = String(min);
      range.max = String(max);
      range.step = String(step);
      range.disabled = view.isStreaming || !!formCtx?.locked;
      range.value = String(numVal);
      const readout = h("span", { class: "oui-slider-val" }, String(numVal));
      range.oninput = () => {
        const next = clamp(range.value);
        readout.textContent = String(next);
        sf.setValue(next);
      };
      return h(
        "div",
        { class: "oui-node oui-field oui-slider-field" },
        h("div", { class: "oui-slider-head" }, h("label", { class: "oui-label" }, String(p.label ?? "")), readout),
        range,
      );
    }

    case "Button": {
      const variant = ["primary", "secondary", "ghost", "danger"].includes(p.variant) ? p.variant : "secondary";
      const size = p.size === "sm" ? "sm" : "md";
      const label = String(p.label ?? "确定");
      const actionId = `btn:${nodeKey}`;
      const toAssistantStep = Array.isArray(p.action?.steps)
        ? p.action.steps.find((s) => s.type === "continue_conversation")
        : null;
      const isSubmitBtn = Boolean(formCtx && !p.action);
      const isSendAction = Boolean(isSubmitBtn || toAssistantStep);
      if (isSendAction) {
        const promptText = String(toAssistantStep?.message ?? label).trim();
        ctrl.actionCandidates?.push({ actionId, label, prompt: promptText });
      }
      const isSelected = isSendAction && ctrl.submittedAction?.actionId === actionId;
      const isLocked = Boolean(
        (isSendAction && (ctrl.submittedAction || ctrl.submitting)) ||
        (formCtx?.locked && !isSendAction),
      );
      const btn = h(
        "button",
        {
          type: "button",
          class: `oui-node oui-btn${isSelected ? " is-selected" : isLocked && ctrl.submittedAction ? " is-locked" : ""}`,
          "data-variant": variant,
          "data-size": size,
          "aria-pressed": isSelected ? "true" : null,
          disabled: Boolean(p.disabled) || view.isStreaming || isLocked,
          onclick: async () => {
            if (view.isStreaming || p.disabled || isLocked) return;
            // 在 Form 内未显式写 action 时，直接触发表单校验与提交；
            // 若显式写了包含 ToAssistant 的 action，也先做表单校验并附上表单值（与显式 context 合并）。
            if (isSubmitBtn) {
              await formCtx.submit(btn, actionId, label);
              return;
            }
            if (formCtx && toAssistantStep) {
              const { valid, values } = validateFormScope(ctrl, formCtx);
              if (!valid) return;
              ctrl.activeFormValues = values;
            } else {
              ctrl.activeFormValues = null;
            }
            ctrl.activeButton = btn;
            ctrl.activeActionId = actionId;
            ctrl.activeActionLabel = label;
            await view.triggerAction(label, formCtx?.name, p.action);
          },
        },
        isSelected ? h("span", { class: "oui-btn-check", "aria-hidden": "true" }, "✓") : null,
        label,
      );
      return btn;
    }

    case "ButtonRow": {
      const align = ["start", "center", "end"].includes(p.align) ? p.align : "start";
      return h(
        "div",
        { class: "oui-node oui-btn-row", "data-align": align },
        renderChildren(ctrl, view, p.buttons, `${path}.b`, formCtx, usedChartKeys, tabCtx),
      );
    }

    default: {
      if (Array.isArray(p.children)) {
        return h("div", { class: "oui-node oui-stack", "data-dir": "column", "data-gap": "md" }, renderChildren(ctrl, view, p.children, `${path}.u`, formCtx, usedChartKeys, tabCtx));
      }
      return null;
    }
  }
}
