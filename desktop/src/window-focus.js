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
 * 将目标窗口带到前台：按当前状态只执行一次必要的原生激活调用，
 * 避免 macOS 上对已可见窗口连续调用 show() + focus() 引发重复 activateIgnoringOtherApps。
 */
export function bringWindowToFront(win, { isMac = false, appHidden, appShow } = {}) {
  if (!win || win.isDestroyed()) return false;
  if (isMac && appHidden?.()) appShow?.();
  if (win.isMinimized()) win.restore();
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
