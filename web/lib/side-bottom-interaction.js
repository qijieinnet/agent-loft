// 侧栏底部圆环（额度 / 设备资源）交互模式判定（纯逻辑，便于无 DOM 单测）。

/**
 * 判断点击侧栏底部圆环时应「展开/切换详情浮窗」还是执行桌面直达动作（刷新额度 / 打开设备资源页）。
 *
 * iOS Safari / WebKit（WebKit Bug #282988 / #287098）对触控触发的 click 事件会错误上报
 * `pointerType: "mouse"`，因此必须优先采信 touchstart / pointerdown 记录的真实输入类型，
 * 且在无 hover 能力或移动端窄屏抽屉下始终允许点击展开浮窗。
 */
export function shouldToggleSideBottomTip({
  eventPointerType = "",
  lastPointerType = "",
  lastPointerAgeMs = Infinity,
  lastTouchAgeMs = Infinity,
  noHover = false,
  coarsePointer = false,
  narrowViewport = false,
} = {}) {
  const recentTouch = lastTouchAgeMs >= 0 && lastTouchAgeMs < 1000;
  if (recentTouch) return true;
  const recentPointerType = lastPointerAgeMs >= 0 && lastPointerAgeMs < 1000 ? lastPointerType : "";
  if (recentPointerType === "touch" || recentPointerType === "pen") return true;
  if (noHover || narrowViewport) return true;
  if (eventPointerType === "touch" || eventPointerType === "pen") return true;
  if (recentPointerType === "mouse" || eventPointerType === "mouse") return false;
  return !!coarsePointer;
}
