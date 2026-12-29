import test from "node:test";
import assert from "node:assert/strict";
import { computeWinWidgetBounds, computeWinWidgetSize, describeTrayBar } from "../src/win-widget-layout.js";

test("computeWinWidgetBounds：Win11 常规底部任务栏垂直居中停靠左下角与右下角", () => {
  // 1920x1080 屏幕，底部 48px 任务栏（workArea.height = 1032）
  const display = {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1032 },
  };
  const size = computeWinWidgetSize(3, display);
  // 8*2 + 3*28 + 2*4 = 108; height = min(40, 48-8) = 40
  assert.deepEqual(size, { width: 108, height: 40 });

  const left = computeWinWidgetBounds({ count: 3, corner: "bottom-left", display });
  assert.deepEqual(left, { x: 10, y: 1036, width: 108, height: 40 });

  // 右下角无 trayBounds 时预留右侧系统托盘和时钟宽度
  const rightNoTray = computeWinWidgetBounds({ count: 3, corner: "bottom-right", display });
  assert.deepEqual(rightNoTray, { x: 1552, y: 1036, width: 108, height: 40 });

  // 右下角有可见 trayBounds 时紧邻托盘图标左侧 16px
  const rightWithTray = computeWinWidgetBounds({
    count: 3,
    corner: "bottom-right",
    display,
    trayBounds: { x: 1710, y: 1044, width: 24, height: 24 },
  });
  assert.deepEqual(rightWithTray, { x: 1586, y: 1036, width: 108, height: 40 });
});

test("computeWinWidgetBounds：任务栏自动隐藏或无项时处理正确", () => {
  const autoHideDisplay = {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  };
  assert.equal(computeWinWidgetBounds({ count: 0, corner: "bottom-left", display: autoHideDisplay }), null);

  const left = computeWinWidgetBounds({ count: 2, corner: "bottom-left", display: autoHideDisplay });
  assert.deepEqual(left, { x: 10, y: 1036, width: 76, height: 34 });

  const right = computeWinWidgetBounds({ count: 2, corner: "bottom-right", display: autoHideDisplay });
  assert.deepEqual(right, { x: 1834, y: 1036, width: 76, height: 34 });
});

test("describeTrayBar：从 metric key 与额度对象生成清晰的悬停提示", () => {
  const servers = new Map([["s1", { id: "s1", name: "本机" }]]);
  assert.equal(
    describeTrayBar({ key: JSON.stringify(["metric", "s1", "cpu"]), kind: "metric", metric: "cpu", ring: 34.4 }, servers),
    "本机 · CPU 34%",
  );
  assert.equal(
    describeTrayBar({ key: "claude", agent: "claude", top: 80, bottom: 55 }, servers),
    "Claude 5h 80% · 7d 55%",
  );
  assert.equal(
    describeTrayBar({ key: "codex", agent: "codex", ring: 62 }, servers),
    "Codex 62%",
  );
});
