import { fill, h, icon } from "./dom.js";

/** 图片与图表共用预览：SVG 保持图片隔离，普通图片沿用同一套缩放与拖动。 */
export function openImageViewer(owner, src, title, trigger, { kind = "图表", download, gallery, start = 0, onIndexChange } = {}) {
  owner._closePreview?.();
  const photo = kind !== "图表";
  const multiple = gallery?.length > 1;
  const dialog = h("dialog", { class: `diagram-viewer${photo ? " photo-viewer" : ""}`, "aria-label": `${kind}预览` });
  const image = h("img", { alt: title, draggable: "false" });
  const status = h("div", { class: "diagram-viewer-status photo-status", role: "status" });
  const stage = h("div", { class: `diagram-stage${photo ? " photo-stage" : ""}`, "aria-label": "拖动查看，滚轮或双指缩放" }, image, status);
  const heading = h("strong", { class: "photo-name", title }, title);
  const detail = h("div", { class: "photo-detail" });
  const count = h("span", { class: "photo-count", "aria-live": "polite" });
  const previous = h("button", { class: "viewer-button viewer-prev", "aria-label": "上一张照片", title: "上一张照片", onclick: () => show(index - 1) }, icon("back"));
  const next = h("button", { class: "viewer-button viewer-next", "aria-label": "下一张照片", title: "下一张照片", onclick: () => show(index + 1) }, icon("back"));
  const jump = multiple ? h("select", { "aria-label": "跳至照片", onchange: (e) => show(e.target.selectedIndex) },
    gallery.map((item, i) => h("option", {}, `${i + 1} · ${item.title}`))) : null;
  let index = start, fallback = "", notice = "", swipe;
  function show(n) {
    n = Math.max(0, Math.min(n, gallery.length - 1));
    if (n === index && width) return;
    index = n;
    const item = gallery[index];
    width = height = 0;
    image.style.visibility = "hidden";
    stage.dataset.loading = "true";
    notice = status.textContent = "";
    fallback = item.fallback;
    image.alt = heading.textContent = item.title;
    heading.title = item.title;
    detail.textContent = item.detail || "";
    if (jump) jump.selectedIndex = index;
    if (downloadLink) {
      downloadLink.hidden = !item.download;
      if (item.download) downloadLink.href = item.download;
      downloadLink.download = item.title;
    }
    count.textContent = `${index + 1} / ${gallery.length}`;
    previous.disabled = index === 0;
    next.disabled = index === gallery.length - 1;
    image.src = item.src;
    onIndexChange?.(index);
  }
  const percent = h("output", { class: "diagram-scale", "aria-label": "缩放比例" });
  let width = 0, height = 0, scale = 1, x = 0, y = 0, closed = false;
  const pointers = new Map();
  let chrome, tapStart, tapTimer;
  function toggleChrome() {
    if (!chrome) return;
    setToolsOpen(false);
    chrome.hidden = !chrome.hidden;
    stage.focus({ preventScroll: true });
  }
  const paint = () => {
    image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    percent.textContent = `${Math.round(scale * 100)}%`;
  };
  // 图表是矢量图，打开时充分利用画布；照片保留原始分辨率上限。
  const fitScale = () => Math.min(kind === "图表" ? 16 : 1, stage.clientWidth / width, stage.clientHeight / height);
  const center = (s) => {
    if (!width) return;
    scale = s;
    x = (stage.clientWidth - width * scale) / 2;
    y = (stage.clientHeight - height * scale) / 2;
    paint();
  };
  const fit = () => center(fitScale());
  const zoom = (next, cx = stage.clientWidth / 2, cy = stage.clientHeight / 2) => {
    if (!width) return;
    next = Math.max(Math.min(fitScale(), 0.1), Math.min(16, next));
    const ratio = next / scale;
    x = cx - (cx - x) * ratio;
    y = cy - (cy - y) * ratio;
    scale = next;
    paint();
  };
  const control = (label, content, onclick, className = "") => h("button", { class: `viewer-button ${className}`, "aria-label": label, title: label, onclick }, content);
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(tapTimer);
    resize.disconnect();
    if (dialog.open) dialog.close();
    dialog.remove();
    if (owner._closePreview === close) delete owner._closePreview;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  };
  const downloadLink = download || gallery?.some((item) => item.download)
    ? h("a", { class: "viewer-button", href: download || gallery?.[start]?.download, download: title, "aria-label": "下载", title: "下载" },
      h("span", { html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>' }))
    : null;
  const controls = h("div", { class: "diagram-viewer-controls", role: "toolbar", "aria-label": "缩放控制" },
    control(`缩小${kind}`, icon("minus"), () => zoom(scale / 1.25)),
    control("原始大小", percent, () => center(1), "viewer-original"),
    control(`放大${kind}`, icon("plus"), () => zoom(scale * 1.25)),
    h("span", { class: "viewer-divider", "aria-hidden": "true" }),
    control("适应窗口", icon("expand"), fit));
  const closeButton = control(`关闭${kind}预览`, icon("x"), close, "viewer-close");
  const toolsPanel = h("div", { class: "photo-tools", hidden: true }, controls, downloadLink);
  const more = control("更多操作", icon("more"), () => setToolsOpen(toolsPanel.hidden));
  more.setAttribute("aria-expanded", "false");
  function setToolsOpen(open) {
    toolsPanel.hidden = !open;
    more.setAttribute("aria-expanded", String(open));
  }
  if (photo) {
    const pager = multiple ? h("div", { class: "photo-pager" }, previous,
      h("label", { class: "photo-position", title: "跳至照片" }, count, jump), next) : null;
    const actions = h("div", { class: "photo-actions" }, more, toolsPanel);
    chrome = h("div", { class: "photo-chrome" }, h("div", { class: "photo-bar" },
      closeButton, h("div", { class: "viewer-meta" }, heading, detail), actions), pager);
    stage.tabIndex = 0;
    stage.setAttribute("aria-label", "照片画布，轻点或按空格显隐控件，拖动查看，双指缩放");
    fill(dialog, stage, chrome);
    dialog.addEventListener("pointerdown", (e) => {
      if (!actions.contains(e.target)) setToolsOpen(false);
    });
    actions.addEventListener("focusout", (e) => {
      if (e.relatedTarget && !actions.contains(e.relatedTarget)) setToolsOpen(false);
    });
    closeButton.autofocus = true;
  } else {
    fill(dialog, h("div", { class: "diagram-viewer-head" },
      h("div", { class: "viewer-meta" }, heading), closeButton), stage, controls);
  }
  stage.addEventListener("dblclick", () => {
    clearTimeout(tapTimer);
    if (width) Math.abs(scale - fitScale()) < 0.001 ? center(1) : fit();
  });
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const rect = stage.getBoundingClientRect();
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1);
    zoom(scale * Math.exp(-Math.max(-300, Math.min(300, delta)) * 0.002), e.clientX - rect.left, e.clientY - rect.top);
  }, { passive: false });
  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || pointers.size >= 2) return;
    clearTimeout(tapTimer);
    tapStart = photo && !pointers.size ? { x: e.clientX, y: e.clientY } : null;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    swipe = multiple && pointers.size === 1 && width && scale <= fitScale() * 1.01 ? { x: e.clientX, y: e.clientY } : null;
    stage.setPointerCapture(e.pointerId);
    stage.classList.add("dragging");
  });
  stage.addEventListener("pointermove", (e) => {
    const old = pointers.get(e.pointerId);
    if (!old) return;
    if (tapStart && Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) > 8) tapStart = null;
    const other = [...pointers.entries()].find(([id]) => id !== e.pointerId)?.[1];
    if (swipe && !other) return;
    if (other) {
      const before = Math.hypot(old.x - other.x, old.y - other.y);
      const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      const rect = stage.getBoundingClientRect();
      if (before > 0) zoom(scale * after / before, (old.x + other.x) / 2 - rect.left, (old.y + other.y) / 2 - rect.top);
      x += (e.clientX - old.x) / 2;
      y += (e.clientY - old.y) / 2;
    } else {
      x += e.clientX - old.x;
      y += e.clientY - old.y;
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    paint();
  });
  const release = (e) => {
    if (!pointers.has(e.pointerId)) return;
    if (tapStart && e.type === "pointerup" && Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) <= 8) {
      // 双击交给缩放，滑动和双指手势不切换控件。
      tapTimer = setTimeout(toggleChrome, 250);
    }
    tapStart = null;
    if (swipe && e.type === "pointerup") {
      const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4) show(index + (dx < 0 ? 1 : -1));
    }
    swipe = null;
    pointers.delete(e.pointerId);
    if (!pointers.size) stage.classList.remove("dragging");
  };
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) stage.addEventListener(event, release);
  dialog.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape" && !toolsPanel.hidden) {
      e.preventDefault();
      setToolsOpen(false);
      more.focus();
      return;
    }
    if (chrome && e.target === stage && [" ", "Enter"].includes(e.key)) {
      e.preventDefault();
      toggleChrome();
      return;
    }
    if (chrome?.hidden && e.key === "Tab") chrome.hidden = false;
    if (e.target === jump) return;
    if (multiple && ["Home", "End"].includes(e.key)) {
      e.preventDefault();
      show(e.key === "Home" ? 0 : gallery.length - 1);
    }
    if (multiple && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
      e.preventDefault();
      show(index + (e.key === "ArrowRight" ? 1 : -1));
    }
    if (["+", "=", "-", "0"].includes(e.key)) {
      e.preventDefault();
      if (e.key === "0") fit();
      else zoom(scale * (e.key === "-" ? 0.8 : 1.25));
    }
  });
  dialog.addEventListener("click", (e) => { if (e.target === dialog) close(); });
  dialog.addEventListener("close", close);
  const resize = new ResizeObserver(() => {
    if (!dialog.isConnected) close();
    else fit();
  });
  image.addEventListener("load", () => {
    delete stage.dataset.loading;
    status.textContent = notice;
    image.style.visibility = "";
    width = image.naturalWidth;
    height = image.naturalHeight;
    image.style.width = `${width}px`;
    image.style.height = `${height}px`;
    fit();
  });
  image.addEventListener("error", () => {
    delete stage.dataset.loading;
    if (fallback && image.getAttribute("src") !== fallback) {
      notice = status.textContent = "预览不可用，显示缩略图";
      if (downloadLink && gallery[index].fallbackDownload) downloadLink.href = gallery[index].fallbackDownload;
      image.src = fallback;
    } else status.textContent = `${kind}无法加载`;
  });
  // 随消息销毁；关闭时释放观察器并恢复键盘焦点。
  owner._closePreview = close;
  owner.append(dialog);
  dialog.showModal();
  if (gallery) show(start);
  else {
    stage.dataset.loading = "true";
    image.src = src;
  }
  resize.observe(stage);
}
