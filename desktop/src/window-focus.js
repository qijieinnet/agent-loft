// 多窗口焦点与激活协调：避免 macOS 在 Dock / 通知唤起时两窗反复抢焦形成闪烁循环。

export function isUsableWindow(group) {
  return !!group && !group.win.isDestroyed() && group.win.isVisible() && !group.win.isMinimized();
}

/**
 * macOS 点击 Dock 触发 app.on("activate", (_e, hasVisibleWindows)) 时的决策：
 * - 没有任何可用主窗口（全部最小化或关闭隐藏到托盘）：主动恢复主窗口；
 * - 有可用主窗口但系统标记无可见窗口（如 Cmd+H 隐藏）：仅取消隐藏应用，不强抢单窗焦点；
 * - 已有可见主窗口：交由 macOS 原生完成激活，不再重复 show/focus 引发多窗争焦。
 * @returns {"none" | "show-main" | "unhide-app"}
 */
export function shouldRestoreOnActivate(windows, hasVisibleWindows) {
  if (!windows.length) return "none";
  if (!windows.some(isUsableWindow)) return "show-main";
  if (!hasVisibleWindows) return "unhide-app";
  return "none";
}

/**
 * 窗口最小化或隐藏时，若它仍在队首且存在其他可见窗口，将其下沉到队尾，
 * 避免后续激活优先拉起不可见窗口与当前可见窗口冲突。
 */
export function demoteWindow(windows, group) {
  if (windows[0] !== group || windows.length < 2) return false;
  const fallback = windows.findIndex(w => w !== group && isUsableWindow(w));
  if (fallback < 0) return false;
  windows.splice(0, 1);
  windows.push(group);
  return true;
}

/**
 * 将目标窗口带到前台：
 * - macOS：按当前状态只执行一次必要的原生激活调用，避免对已可见窗口连续调用 show() + focus()
 *   引发重复 activateIgnoringOtherApps；
 * - Windows：隐藏到托盘或由 second-instance / 通知唤起时，系统前台焦点锁可能把 focus() 降级为
 *   任务栏橙色闪烁而不抬升窗口；先 restore/show、清除闪烁，再通过短暂置顶 + moveTop + focus
 *   确保窗口真正回到前台，避免任务栏一直闪却打不开。
 */
export function bringWindowToFront(win, { isMac = false, isWin = false, appHidden, appShow } = {}) {
  if (!win || win.isDestroyed()) return false;
  if (isMac && appHidden?.()) appShow?.();
  const wasMinimized = !!win.isMinimized();
  const wasVisible = !!win.isVisible();
  if (wasMinimized) win.restore();
  if (isWin) {
    win.flashFrame?.(false);
    if (!win.isVisible()) win.show();
    if (wasMinimized || !wasVisible || !win.isFocused()) {
      const wasTop = typeof win.isAlwaysOnTop === "function" ? win.isAlwaysOnTop() : false;
      if (!wasTop && typeof win.setAlwaysOnTop === "function") win.setAlwaysOnTop(true);
      win.moveTop?.();
      win.focus();
      if (!wasTop && typeof win.setAlwaysOnTop === "function") win.setAlwaysOnTop(false);
      win.flashFrame?.(false);
      return true;
    }
    return false;
  }
  if (!win.isVisible()) {
    win.show();
    if (!isMac && !win.isFocused()) win.focus();
    return true;
  }
  if (!win.isFocused()) {
    win.focus();
    return true;
  }
  return false;
}

export function sameBounds(a, b) {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function isValidContentBounds(bounds) {
  return !!bounds && Number.isFinite(bounds.width) && Number.isFinite(bounds.height) && bounds.width > 0 && bounds.height > 0;
}

/** 仅在窗口处于正常可见且坐标合法时保存 bounds，避免最小化/隐藏态或 Windows -32000 坐标污染配置。 */
export function shouldSaveWindowBounds(win, bounds) {
  if (!win || win.isDestroyed()) return false;
  if (typeof win.isVisible === "function" && !win.isVisible()) return false;
  if (typeof win.isMinimized === "function" && win.isMinimized()) return false;
  if (typeof win.isFullScreen === "function" && win.isFullScreen()) return false;
  if (!bounds) return false;
  const { x, y, width, height } = bounds;
  if (![x, y, width, height].every(Number.isFinite)) return false;
  if (width < 200 || height < 200) return false;
  if (x <= -10000 || y <= -10000) return false;
  return true;
}

/**
 * 校验窗口位置是否落在当前可用屏幕工作区内：
 * - 已在某块屏幕可视区域内（且标题栏可触达）：保留原位置，仅在超出该屏工作区尺寸时收缩宽高；
 * - 落在所有屏幕外（如拔掉外接屏、异常坐标）：回收到首块屏幕（主屏）工作区居中。
 */
export function clampBoundsToWorkAreas(bounds, workAreas, { minWidth = 760, minHeight = 500, minVisible = 120 } = {}) {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return null;
  if (bounds.width < 100 || bounds.height < 100) return null;
  if (!Array.isArray(workAreas) || !workAreas.length) return null;

  let bestArea = null;
  let bestDx = 0;
  let bestDy = 0;
  let bestOverlap = -1;
  for (const area of workAreas) {
    if (!area || ![area.x, area.y, area.width, area.height].every(Number.isFinite)) continue;
    const dx = Math.max(0, Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x));
    const dy = Math.max(0, Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y));
    const overlap = dx * dy;
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestArea = area;
      bestDx = dx;
      bestDy = dy;
    }
  }
  if (!bestArea) return null;

  const reachable =
    bestDx >= Math.min(minVisible, bounds.width) &&
    bestDy >= Math.min(80, bounds.height) &&
    bounds.y >= bestArea.y - 40 &&
    bounds.y <= bestArea.y + bestArea.height - 40;
  if (reachable) {
    return {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(Math.min(bounds.width, bestArea.width)),
      height: Math.round(Math.min(bounds.height, bestArea.height)),
    };
  }
  return centeredBoundsOnArea(workAreas[0], {
    width: Math.max(minWidth, Math.round(bounds.width)),
    height: Math.max(minHeight, Math.round(bounds.height)),
  });
}

/**
 * 在目标屏幕工作区内计算弹窗位置：有锚点主窗口时相对主窗口居中，否则在屏幕工作区内居中，
 * 并严格夹在 workArea 内，确保不会跑出屏幕外。
 */
export function centeredBoundsOnArea(workArea, { width, height }, anchorBounds = null) {
  const w = Math.min(width, workArea.width);
  const h = Math.min(height, workArea.height);
  const cx = anchorBounds
    ? anchorBounds.x + Math.round((anchorBounds.width - w) / 2)
    : workArea.x + Math.round((workArea.width - w) / 2);
  const cy = anchorBounds
    ? anchorBounds.y + Math.round((anchorBounds.height - h) / 2)
    : workArea.y + Math.round((workArea.height - h) / 2);
  const x = Math.min(Math.max(workArea.x, cx), workArea.x + Math.max(0, workArea.width - w));
  const y = Math.min(Math.max(workArea.y, cy), workArea.y + Math.max(0, workArea.height - h));
  return { x, y, width: w, height: h };
}

/**
 * 合并并防重入地同步页面 WebContents 焦点与全局应用菜单：
 * - 全局仅保留一个待执行的页面聚焦定时器，切窗时立即取消旧窗口的待聚焦任务；
 * - 真正调用 webContents.focus() 前复核目标窗口仍是当前焦点窗口，且目标 WebContents 尚未聚焦，
 *   从根源阻断 macOS BaseWindow + WebContentsView 的跨窗 focus 乒乓循环；
 * - 窗口 focus 触发的菜单重建同样做短时合并，避免在 windowDidBecomeKey 回调内同步频繁重建 NSMenu。
 */
export function createFocusCoordinator({
  getCurrent,
  getTargetWebContents,
  onMenuSync,
  delayMs = 30,
  schedule = setTimeout,
  clear = clearTimeout,
}) {
  let focusTimer = null;
  let focusGroup = null;
  let menuTimer = null;

  function cancel(group) {
    if (!focusTimer) return;
    if (group && focusGroup !== group) return;
    clear(focusTimer);
    focusTimer = null;
    focusGroup = null;
  }

  function applyPageFocus(group) {
    if (!group || group !== getCurrent()) return false;
    const { win } = group;
    if (!win || win.isDestroyed() || !win.isFocused()) return false;
    const wc = getTargetWebContents(group);
    if (!wc || wc.isDestroyed()) return false;
    if (typeof wc.isFocused === "function" && wc.isFocused()) return false;
    wc.focus();
    return true;
  }

  function schedulePageFocus(group, { immediate = false } = {}) {
    cancel();
    if (!group) return;
    if (immediate) {
      applyPageFocus(group);
      return;
    }
    focusGroup = group;
    focusTimer = schedule(() => {
      const target = focusGroup;
      focusTimer = null;
      focusGroup = null;
      applyPageFocus(target);
    }, delayMs);
  }

  function cancelMenuSync() {
    if (!menuTimer) return;
    clear(menuTimer);
    menuTimer = null;
  }

  function scheduleMenuSync() {
    cancelMenuSync();
    menuTimer = schedule(() => {
      menuTimer = null;
      onMenuSync?.();
    }, delayMs);
  }

  function dispose() {
    cancel();
    cancelMenuSync();
  }

  return { cancel, schedulePageFocus, cancelMenuSync, scheduleMenuSync, dispose };
}
