import test from "node:test";
import assert from "node:assert/strict";
import {
  bringWindowToFront,
  centeredBoundsOnArea,
  clampBoundsToWorkAreas,
  createFocusCoordinator,
  demoteWindow,
  isValidContentBounds,
  sameBounds,
  shouldRestoreOnActivate,
  shouldSaveWindowBounds,
} from "../src/window-focus.js";

function fakeWin({ visible = true, minimized = false, focused = false, destroyed = false, fullscreen = false, alwaysOnTop = false } = {}) {
  const calls = [];
  return {
    calls,
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    isFullScreen: () => fullscreen,
    isAlwaysOnTop: () => alwaysOnTop,
    setState(patch) {
      if ("visible" in patch) visible = patch.visible;
      if ("minimized" in patch) minimized = patch.minimized;
      if ("focused" in patch) focused = patch.focused;
      if ("destroyed" in patch) destroyed = patch.destroyed;
      if ("fullscreen" in patch) fullscreen = patch.fullscreen;
      if ("alwaysOnTop" in patch) alwaysOnTop = patch.alwaysOnTop;
    },
    restore() { calls.push("restore"); minimized = false; visible = true; },
    show() { calls.push("show"); visible = true; focused = true; },
    focus() { calls.push("focus"); focused = true; },
    moveTop() { calls.push("moveTop"); },
    flashFrame(flag) { calls.push(`flashFrame:${flag}`); },
    setAlwaysOnTop(flag) { calls.push(`alwaysOnTop:${flag}`); alwaysOnTop = flag; },
  };
}

function fakeWc({ focused = false, destroyed = false } = {}) {
  let count = 0;
  return {
    get focusCalls() { return count; },
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    setFocused(v) { focused = v; },
    focus() { count++; focused = true; },
  };
}

function fakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    schedule(fn) {
      const id = nextId++;
      tasks.set(id, fn);
      return id;
    },
    clear(id) {
      tasks.delete(id);
    },
    flush() {
      const pending = [...tasks.entries()];
      tasks.clear();
      for (const [, fn] of pending) fn();
    },
    get size() { return tasks.size; },
  };
}

test("macOS activate：已有可见窗口时交由系统处理，不强拉主窗口", () => {
  const w1 = { win: fakeWin({ visible: true, minimized: false }) };
  const w2 = { win: fakeWin({ visible: true, minimized: false }) };
  assert.equal(shouldRestoreOnActivate([w1, w2], true), "none");
  assert.equal(shouldRestoreOnActivate([w1, w2], false), "unhide-app");
  assert.equal(shouldRestoreOnActivate([], false), "none");
});

test("macOS activate：所有主窗口隐藏或最小化时恢复主窗口（即使托盘面板使 hasVisibleWindows 为真）", () => {
  const hidden = { win: fakeWin({ visible: false }) };
  const minimized = { win: fakeWin({ visible: true, minimized: true }) };
  assert.equal(shouldRestoreOnActivate([hidden], true), "show-main");
  assert.equal(shouldRestoreOnActivate([minimized], true), "show-main");
  assert.equal(shouldRestoreOnActivate([hidden, minimized], false), "show-main");

  const visible = { win: fakeWin({ visible: true, minimized: false }) };
  assert.equal(shouldRestoreOnActivate([minimized, visible], true), "none");
});

test("最小化或隐藏队首窗口时，若有其他可见窗口则下沉队首", () => {
  const w1 = { win: fakeWin({ visible: true, minimized: true }) };
  const w2 = { win: fakeWin({ visible: true, minimized: false }) };
  const list = [w1, w2];
  assert.equal(demoteWindow(list, w1), true);
  assert.deepEqual(list, [w2, w1]);
  assert.equal(demoteWindow(list, w1), false);

  const only = [{ win: fakeWin({ visible: false }) }];
  assert.equal(demoteWindow(only, only[0]), false);
});

test("bringWindowToFront：macOS 上已可见窗口只调 focus 一次，不重复 show + focus", () => {
  const visible = fakeWin({ visible: true, focused: false });
  assert.equal(bringWindowToFront(visible, { isMac: true }), true);
  assert.deepEqual(visible.calls, ["focus"]);

  // 已可见且已聚焦：幂等跳过
  assert.equal(bringWindowToFront(visible, { isMac: true }), false);
  assert.deepEqual(visible.calls, ["focus"]);

  // 隐藏窗口：macOS 仅 show 一次（不叠加 focus）
  const hidden = fakeWin({ visible: false, focused: false });
  assert.equal(bringWindowToFront(hidden, { isMac: true }), true);
  assert.deepEqual(hidden.calls, ["show"]);

  // 最小化窗口：restore 后 focus 一次
  const minimized = fakeWin({ visible: true, minimized: true, focused: false });
  assert.equal(bringWindowToFront(minimized, { isMac: true }), true);
  assert.deepEqual(minimized.calls, ["restore", "focus"]);

  // Cmd+H 隐藏应用时先取消隐藏
  let unhid = 0;
  const hiddenAppWin = fakeWin({ visible: true, focused: false });
  bringWindowToFront(hiddenAppWin, { isMac: true, appHidden: () => true, appShow: () => unhid++ });
  assert.equal(unhid, 1);
  assert.deepEqual(hiddenAppWin.calls, ["focus"]);
});

test("焦点协调器：两窗连续获焦时取消前窗待聚焦，阻断跨窗 focus 乒乓循环", () => {
  const timers = fakeTimers();
  const w1 = { win: fakeWin({ focused: true }), wc: fakeWc({ focused: false }) };
  const w2 = { win: fakeWin({ focused: false }), wc: fakeWc({ focused: false }) };
  let current = w1;
  let menuSyncs = 0;
  const coord = createFocusCoordinator({
    getCurrent: () => current,
    getTargetWebContents: g => g.wc,
    onMenuSync: () => menuSyncs++,
    schedule: timers.schedule,
    clear: timers.clear,
  });

  // 模拟通知点击：系统先激活 W1，紧接着应用切换到 W2
  coord.schedulePageFocus(w1);
  coord.scheduleMenuSync();
  w1.win.setState({ focused: false });
  w2.win.setState({ focused: true });
  current = w2;
  coord.cancel(w1);
  coord.schedulePageFocus(w2);
  coord.scheduleMenuSync();

  timers.flush();
  assert.equal(w1.wc.focusCalls, 0);
  assert.equal(w2.wc.focusCalls, 1);
  assert.equal(menuSyncs, 1);

  // 目标 WebContents 已聚焦时不再重复调用 focus()
  coord.schedulePageFocus(w2);
  timers.flush();
  assert.equal(w2.wc.focusCalls, 1);
});

test("焦点协调器：窗口失焦或不再是队首时不会执行过期聚焦", () => {
  const timers = fakeTimers();
  const w1 = { win: fakeWin({ focused: true }), wc: fakeWc({ focused: false }) };
  let current = w1;
  const coord = createFocusCoordinator({
    getCurrent: () => current,
    getTargetWebContents: g => g.wc,
    schedule: timers.schedule,
    clear: timers.clear,
  });

  coord.schedulePageFocus(w1);
  // 用户切到其他应用导致 W1 失焦
  w1.win.setState({ focused: false });
  timers.flush();
  assert.equal(w1.wc.focusCalls, 0);

  // 同窗切标签时 immediate 模式立即聚焦
  w1.win.setState({ focused: true });
  coord.schedulePageFocus(w1, { immediate: true });
  assert.equal(w1.wc.focusCalls, 1);
  assert.equal(timers.size, 0);
});

test("sameBounds：仅在位置或尺寸变化时返回 false", () => {
  const a = { x: 0, y: 40, width: 1280, height: 780 };
  assert.equal(sameBounds(a, { x: 0, y: 40, width: 1280, height: 780 }), true);
  assert.equal(sameBounds(a, { x: 0, y: 41, width: 1280, height: 780 }), false);
  assert.equal(sameBounds(null, a), false);
});

test("centeredBoundsOnArea：在主窗口所在副屏居中打开并夹紧在工作区内", () => {
  // 副屏位于主屏右侧 [1920, 0, 2560x1415]
  const secondScreen = { x: 1920, y: 25, width: 2560, height: 1415 };
  const mainWinOnSecond = { x: 2200, y: 120, width: 1280, height: 820 };
  assert.deepEqual(
    centeredBoundsOnArea(secondScreen, { width: 900, height: 640 }, mainWinOnSecond),
    { x: 2390, y: 210, width: 900, height: 640 },
  );

  // 无主窗口时在目标屏幕工作区居中
  assert.deepEqual(
    centeredBoundsOnArea(secondScreen, { width: 900, height: 640 }, null),
    { x: 2750, y: 413, width: 900, height: 640 },
  );

  // 主窗口贴近副屏左边缘时，弹窗夹紧在副屏 workArea 内不跨屏溢出
  const nearEdge = { x: 1920, y: 25, width: 600, height: 500 };
  assert.deepEqual(
    centeredBoundsOnArea(secondScreen, { width: 900, height: 640 }, nearEdge),
    { x: 1920, y: 25, width: 900, height: 640 },
  );
});

test("bringWindowToFront：Windows 隐藏/最小化窗口恢复时清闪烁并短暂置顶拉回前台，不残留置顶态", () => {
  const hidden = fakeWin({ visible: false, focused: false });
  assert.equal(bringWindowToFront(hidden, { isWin: true }), true);
  assert.deepEqual(hidden.calls, [
    "flashFrame:false",
    "show",
    "alwaysOnTop:true",
    "moveTop",
    "focus",
    "alwaysOnTop:false",
    "flashFrame:false",
  ]);
  assert.equal(hidden.isAlwaysOnTop(), false);

  // 已可见且已聚焦：幂等跳过，不触发置顶闪烁
  hidden.calls.length = 0;
  assert.equal(bringWindowToFront(hidden, { isWin: true }), false);
  assert.deepEqual(hidden.calls, ["flashFrame:false"]);

  // 最小化窗口：先 restore，再置顶聚焦并恢复非置顶
  const minimized = fakeWin({ visible: true, minimized: true, focused: false });
  assert.equal(bringWindowToFront(minimized, { isWin: true }), true);
  assert.deepEqual(minimized.calls, [
    "restore",
    "flashFrame:false",
    "alwaysOnTop:true",
    "moveTop",
    "focus",
    "alwaysOnTop:false",
    "flashFrame:false",
  ]);

  // 原先已是置顶窗口时，不误关置顶状态
  const pinned = fakeWin({ visible: false, focused: false, alwaysOnTop: true });
  assert.equal(bringWindowToFront(pinned, { isWin: true }), true);
  assert.equal(pinned.isAlwaysOnTop(), true);
  assert.equal(pinned.calls.includes("alwaysOnTop:false"), false);
});

test("shouldSaveWindowBounds 与 isValidContentBounds：过滤隐藏/最小化及 Windows -32000 异常坐标", () => {
  const okBounds = { x: 120, y: 80, width: 1280, height: 820 };
  assert.equal(shouldSaveWindowBounds(fakeWin({ visible: true }), okBounds), true);
  assert.equal(shouldSaveWindowBounds(fakeWin({ visible: false }), okBounds), false);
  assert.equal(shouldSaveWindowBounds(fakeWin({ minimized: true }), okBounds), false);
  assert.equal(shouldSaveWindowBounds(fakeWin({ fullscreen: true }), okBounds), false);
  assert.equal(shouldSaveWindowBounds(fakeWin({ visible: true }), { x: -32000, y: -32000, width: 1280, height: 820 }), false);
  assert.equal(shouldSaveWindowBounds(fakeWin({ visible: true }), { x: 0, y: 0, width: 0, height: 0 }), false);

  assert.equal(isValidContentBounds({ width: 1280, height: 820 }), true);
  assert.equal(isValidContentBounds({ width: 0, height: 820 }), false);
  assert.equal(isValidContentBounds({ width: 1280, height: 0 }), false);
  assert.equal(isValidContentBounds(null), false);
});

test("clampBoundsToWorkAreas：正常多屏位置保持不变，离线副屏或 -32000 坐标拉回主屏居中", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const secondary = { x: 1920, y: 0, width: 2560, height: 1400 };

  // 正常落在副屏：原样保留
  const onSecondary = { x: 2200, y: 120, width: 1280, height: 820 };
  assert.deepEqual(clampBoundsToWorkAreas(onSecondary, [primary, secondary]), onSecondary);

  // 副屏拔掉后只剩主屏：自动拉回主屏居中
  assert.deepEqual(clampBoundsToWorkAreas(onSecondary, [primary]), { x: 320, y: 110, width: 1280, height: 820 });

  // Windows -32000 异常坐标：自动拉回主屏居中
  assert.deepEqual(
    clampBoundsToWorkAreas({ x: -32000, y: -32000, width: 1280, height: 820 }, [primary]),
    { x: 320, y: 110, width: 1280, height: 820 },
  );

  // 无效宽高返回 null，交由调用方回退默认尺寸
  assert.equal(clampBoundsToWorkAreas({ x: 100, y: 100, width: 0, height: 0 }, [primary]), null);
});
