// 菜单栏 / Windows 托盘圆环：中间是引擎或设备图标，外圈是额度或设备资源已用率。
// 只有一个额度窗口时外圈画完整一圈；同时有 5 小时和周额度时分成上下两段弧：
// 顶部半圆显示 5 小时额度（占圆的 40%），底部半圆显示周额度（占 60%）。
// 默认实心部分是还剩多少（像电池），设置里可以换成实心是用掉多少，另一部分变淡。
// macOS 画成黑色 + 透明的模板图由系统按深浅色着色；Windows 按任务栏深浅色画成高对比多 DPI 正方形图标。
//
// 纯主进程内存光栅化（见 tray-raster.js），不再常驻离屏 BrowserWindow 渲染进程。
import { nativeImage } from "electron";
import { rasterizeQuotaBars } from "./tray-raster.js";

/** macOS 菜单栏图标的高度（pt），按 2 倍图画 */
const HEIGHT = 22;
const SCALE = 2;
/** Windows 托盘图标按 36px（18×2）正方形画布绘制，再缩放输出多 DPI 表示（1x=16, 1.25x=20, 1.5x=24, 2x=32） */
const WIN_SIZE = 18;

/** @typedef {{ key?: string, agent: string, ring: number } | { key?: string, agent: string, top: number, bottom: number } | { kind: "metric", metric: string, ring: number }} TrayBar */

export { quotaBars } from "./quota-selection.js";

function toTemplateImage({ png, width }) {
  const image = nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: SCALE, width, height: HEIGHT, buffer: png });
  image.setTemplateImage(true);
  return image;
}

function toWindowsTrayImage({ png }) {
  const base = nativeImage.createFromBuffer(png);
  const image = nativeImage.createEmpty();
  for (const [scaleFactor, px] of [[1, 16], [1.25, 20], [1.5, 24], [2, 32]]) {
    image.addRepresentation({ scaleFactor, buffer: base.resize({ width: px, height: px, quality: "best" }).toPNG() });
  }
  return image;
}

/**
 * 画出菜单栏用的模板图（合并成一张）。画不出来返回 null，调用方继续用原来的图标。
 * @param {TrayBar[]} bars
 * @returns {Promise<Electron.NativeImage | null>}
 */
export async function renderQuotaImage(bars) {
  if (!bars.length) return null;
  try {
    const result = rasterizeQuotaBars(bars, { height: HEIGHT, scale: SCALE, split: false });
    return result ? toTemplateImage(result) : null;
  } catch (err) {
    console.warn("[tray] 画圆环图标失败:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * 把每一项画成各自独立的菜单栏 / Windows 托盘圆环图，顺序与 bars 一致。画不出来返回 null。
 * @param {TrayBar[]} bars
 * @param {{ platform?: string, dark?: boolean }} [options]
 * @returns {Promise<Electron.NativeImage[] | null>}
 */
export async function renderQuotaImages(bars, { platform = process.platform, dark = true } = {}) {
  if (!bars.length) return [];
  const isWin = platform === "win32";
  const theme = isWin
    ? dark
      ? { fg: "#ffffff", track: "rgba(255,255,255,0.34)" }
      : { fg: "#1b1b1f", track: "rgba(0,0,0,0.28)" }
    : null;
  try {
    const results = rasterizeQuotaBars(bars, { height: isWin ? WIN_SIZE : HEIGHT, scale: SCALE, split: true, theme });
    if (!Array.isArray(results)) return null;
    return results.map(isWin ? toWindowsTrayImage : toTemplateImage);
  } catch (err) {
    console.warn("[tray] 画圆环图标失败:", err instanceof Error ? err.message : err);
    return null;
  }
}
