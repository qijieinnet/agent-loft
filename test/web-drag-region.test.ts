import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (rel: string) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("macOS 桌面端顶栏拖拽区：远端舞台覆盖时禁止底层主舞台与设置页穿透 drag", () => {
  const topbar = read("web/css/topbar.css");
  const memos = read("web/css/memos.css");
  const shell = read("web/lib/shell.js");

  // 全部模式切到远端舞台时，清除底层主舞台、设置页和备忘录工具栏的 drag
  assert.match(
    topbar,
    /html\.in-desktop\.shell-all-remote\s+#app\s+:is\([^)]*\.main[^)]*\.settings-view[^)]*\.topbar[^)]*\.memo-list-bar[^)]*\.memo-bar[^)]*\.settings-header[^)]*\)/,
  );
  // 单服远端模式（#app[inert]）同时清除 .sidebar 本身的 drag
  assert.match(
    topbar,
    /html\.in-desktop\s+#app\[inert\]\s+:is\([^)]*\.sidebar[^)]*\.topbar[^)]*\.settings-header[^)]*\)/,
  );
  // 窄屏全部模式切远端且侧栏未展开时，清除底层 .sidebar / .side-switch / .side-top 的 drag
  assert.match(
    topbar,
    /html\.in-desktop\.shell-all-remote\s+#app\s+\.layout:not\(\.side-open\):not\(\.side-dragging\)\s+:is\(\.sidebar,\s*\.side-switch,\s*\.side-top\)/,
  );
  // 远端容器兜底声明 no-drag，且顶栏与设置页的服务器切换条容器为 no-drag
  assert.match(topbar, /\.in-desktop\s+:is\(\.server-frames,\s*\.server-frame,\s*\.srv-pill\)/);
  assert.match(topbar, /\.in-desktop\s+\.topbar\s+:is\([^)]*\.stage-srv-tabs[^)]*\)/);
  assert.match(topbar, /\.in-desktop\s+\.settings-header\s+:is\([^)]*\.settings-server-tabs[^)]*\.stage-srv-tabs[^)]*\)/);

  // 备忘录工具栏的非 button 交互控件与服务器切换条同样为 no-drag
  assert.match(memos, /\.in-desktop\s+:is\(\.memo-list-bar,\s*\.memo-bar,\s*\.memo-home-bar\)\s+:is\([^)]*\.stage-srv-tabs[^)]*\)/);

  // shell.js 切换远端舞台时同步管理 .layout 下非侧栏/审批托盘舞台节点（含 .settings-view）的 inert，
  // 并在桌面端同步刷新布局以迫使 Blink 立即重新上报 DraggableRegionsChanged
  assert.match(shell, /function setHostStageInert\(/);
  assert.match(shell, /approval-tray/);
  assert.match(shell, /child\.inert = inert/);
  assert.match(shell, /classList\.toggle\("shell-remote", remoteStage\)/);
  assert.match(shell, /function flushDesktopDragRegions\(/);

  // 远端舞台覆盖时隐藏底层被遮挡舞台（保留 .sidebar / .scrim / .approval-tray 可见与滚动位置）
  assert.match(
    topbar,
    /html\.in-desktop\.shell-all-remote\s+#app\s+\.layout\s*>\s*:not\(\.sidebar\):not\(\.scrim\):not\(\.approval-tray\)/,
  );
  assert.match(topbar, /html\.in-desktop\.shell-remote:not\(\.shell-all\)\s+#app/);

  // 全屏 <dialog>（图片/图表预览等）打开时关闭底层 drag，并为 macOS 红绿灯留出顶部安全区
  assert.match(topbar, /html\.in-desktop:has\(dialog\[open\]\)\s+#app\s+:is\([^)]*\.sidebar[^)]*\.topbar[^)]*\.settings-header[^)]*\)/);
  assert.match(topbar, /\.in-desktop\s+:is\(dialog,\s*\.diagram-viewer,/);
  assert.match(topbar, /html\.desktop-frameless\.desktop-mac\s+\.photo-viewer\s+\.photo-bar/);
  assert.match(topbar, /html\.desktop-frameless\.desktop-mac\.shell-stage-only\s+\.photo-viewer\s+\.photo-bar/);
});
