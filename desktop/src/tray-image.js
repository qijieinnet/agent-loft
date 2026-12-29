// 菜单栏 / Windows 托盘圆环：中间是引擎或设备图标，外圈是额度或设备资源已用率。
// 只有一个额度窗口时外圈画完整一圈；同时有 5 小时和周额度时分成上下两段弧：
// 顶部半圆显示 5 小时额度（占圆的 40%），底部半圆显示周额度（占 60%）。
// 默认实心部分是还剩多少（像电池），设置里可以换成实心是用掉多少，另一部分变淡。
// macOS 画成黑色 + 透明的模板图由系统按深浅色着色；Windows 按任务栏深浅色画成高对比多 DPI 正方形图标。
//
// 主进程没有 canvas：用一个不显示的小窗口画，画好拿 PNG 回来。
import { BrowserWindow, nativeImage } from "electron";
import { readFile } from "node:fs/promises";

/** macOS 菜单栏图标的高度（pt），按 2 倍图画 */
const HEIGHT = 22;
const SCALE = 2;
/** Windows 托盘图标按 32px 正方形画布绘制（1x=16, 1.25x=20, 1.5x=24, 2x=32） */
const WIN_SIZE = 18;
// OpenAI 的 Blossom 标志：https://openai.com/brand/
const CHATGPT_MARK = new URL("../assets/chatgpt-blossom-black.svg", import.meta.url);

/** @typedef {{ key?: string, agent: string, ring: number } | { key?: string, agent: string, top: number, bottom: number } | { kind: "metric", metric: string, ring: number }} TrayBar */

export { quotaBars } from "./quota-selection.js";

let painter = null;

function ensurePainter() {
  if (painter && !painter.isDestroyed()) return painter;
  painter = new BrowserWindow({
    show: false,
    width: 100,
    height: 100,
    skipTaskbar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  void painter.loadURL("data:text/html,<meta charset=utf-8>");
  return painter;
}

/**
 * 在画图窗口里跑的：每项一个圆环，坐标都按 pt 的像素格子来。
 * split=true 时每项单独出一张 18×22 pt 图（不带额外左右留白，交由系统菜单栏按原生间距排布）；
 * split=false 时拼成一张宽图（兼容保留，项间间距也按系统菜单栏标准拉开）。
 */
async function draw(bars, height, scale, logoData, split, theme) {
  const W = 18;
  const GAP = 16;
  const PAD = 0;
  const R = 8;
  const FG = theme?.fg ?? "#000";
  const TRACK = theme?.track ?? "rgba(0,0,0,0.35)";
  const INVERT_LOGO = !!theme?.invertLogo;
  const GAP_ANGLE = 0.24; // 上下两弧交界处的对称空隙（弧度）
  const CLAUDE_PATH =
    "M173 2C168 3 167 4 158 17C146 32 146 32 151 52C155 66 155 66 164 81C188 118 252 233 250 235C248 238 246 237 241 233C238 230 221 218 203 204C185 191 156 169 138 156C94 122 96 123 92 122C90 122 84 121 77 120L66 120 58 129L49 139 51 152C52 159 53 165 53 165C53 168 65 179 74 186C80 190 92 199 101 205C110 211 129 225 144 235C185 262 247 304 252 307C254 310 255 311 254 312C253 315 246 315 212 311C196 309 170 307 153 306C114 304 35 298 24 297L14 296 8 301C2 305 1 305 1 310C0 314 0 314 7 323L14 333 21 334C31 337 103 341 170 342C230 344 251 345 252 347C253 347 253 349 253 351C252 355 251 355 190 390C136 420 124 427 102 442C68 465 69 464 68 477L67 486 74 493C79 498 81 499 83 498C84 498 91 497 98 496L110 495 194 440C240 410 279 386 280 385C281 385 281 386 281 387C281 389 277 394 269 404C262 411 248 429 238 442C227 456 204 486 186 509C143 564 143 563 143 574L142 583 152 588L161 593 167 590C172 588 174 586 196 563C220 536 230 524 295 435C308 416 315 408 316 408C318 408 318 408 316 417C315 421 312 436 310 450C306 475 295 533 284 584L279 608 283 618C287 628 287 628 296 634L304 640 313 636C321 633 323 632 327 628L331 623 340 526C348 445 349 429 351 428C353 427 353 426 369 454C395 498 454 586 459 588C461 588 465 589 469 590C476 591 476 591 484 588C492 586 492 585 494 581L496 576 495 562L493 547 456 492C436 461 419 435 419 434C419 433 420 432 421 432C423 432 460 463 486 486C501 499 553 538 557 539C563 541 564 540 569 534L573 528 571 520C570 514 569 512 566 509C556 500 502 450 478 429C447 401 420 374 420 372C420 370 424 371 443 375C453 378 493 388 533 397L606 414 622 406L638 398 639 392L640 385 634 377C628 369 626 367 617 361L606 354 574 351C553 350 528 349 502 348C464 347 425 344 423 342C422 341 419 342 472 329C496 323 531 316 549 312C568 308 594 302 606 299L629 294 633 283C638 273 638 272 637 267L636 262 625 257L613 251 591 255C548 262 523 267 486 275C439 285 443 284 441 283C440 281 441 278 450 263C463 241 486 209 540 142C547 133 547 132 551 118C553 110 555 103 555 102C555 101 551 94 545 86L536 72 521 72L507 72 499 79C480 94 436 145 396 199C381 219 375 226 371 226C370 226 369 225 369 225C369 223 376 184 386 133C390 114 395 83 398 66L403 35 396 26C390 18 389 17 383 13C379 12 375 10 375 10C374 10 369 13 364 16L354 23 349 35C343 49 344 45 339 105C337 125 335 152 333 167C331 181 329 202 329 212C326 245 326 244 324 244C322 244 321 241 317 229C313 216 311 211 286 162C261 113 248 87 226 35C212 4 212 4 181 1C179 0 175 1 173 2";
  const AGY_PATH =
    "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z";

  const canvas = document.createElement("canvas");
  canvas.width = (split ? W : PAD * 2 + W * bars.length + GAP * Math.max(0, bars.length - 1)) * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  const px = (v) => v * scale;

  let codexLogo;
  if (logoData) {
    codexLogo = new Image();
    codexLogo.src = `data:image/svg+xml;base64,${logoData}`;
    await codexLogo.decode();
  }
  const claudeMark = new Path2D(CLAUDE_PATH);
  const agyMark = new Path2D(AGY_PATH);

  const drawSingleRing = (cx, cy, filled) => {
    const start = -Math.PI / 2;
    const turn = 2 * Math.PI;
    ctx.lineWidth = px(2);
    ctx.lineCap = "butt";
    ctx.strokeStyle = TRACK;
    ctx.beginPath();
    ctx.arc(px(cx), px(cy), px(R), start, start + turn);
    ctx.stroke();
    if (filled > 0) {
      ctx.strokeStyle = FG;
      ctx.beginPath();
      ctx.arc(px(cx), px(cy), px(R), start, start + (turn * filled) / 100);
      ctx.stroke();
    }
  };

  const drawSplitRing = (cx, cy, topFilled, bottomFilled) => {
    const usable = 2 * Math.PI - 2 * GAP_ANGLE;
    const topSpan = usable * 0.4;
    const bottomSpan = usable * 0.6;
    const topStart = -Math.PI / 2 - topSpan / 2;
    const topEnd = -Math.PI / 2 + topSpan / 2;
    const bottomStart = Math.PI / 2 + bottomSpan / 2;
    const bottomEnd = Math.PI / 2 - bottomSpan / 2;
    ctx.lineWidth = px(2);
    ctx.lineCap = "butt";
    // 顶部半圆（5 小时，占 40%）：从左向右顺时针填充
    ctx.strokeStyle = TRACK;
    ctx.beginPath();
    ctx.arc(px(cx), px(cy), px(R), topStart, topEnd);
    ctx.stroke();
    if (topFilled > 0) {
      ctx.strokeStyle = FG;
      ctx.beginPath();
      ctx.arc(px(cx), px(cy), px(R), topStart, topStart + (topSpan * topFilled) / 100);
      ctx.stroke();
    }
    // 底部半圆（每周，占 60%）：从左向右逆时针填充
    ctx.strokeStyle = TRACK;
    ctx.beginPath();
    ctx.arc(px(cx), px(cy), px(R), bottomStart, bottomEnd, true);
    ctx.stroke();
    if (bottomFilled > 0) {
      ctx.strokeStyle = FG;
      ctx.beginPath();
      ctx.arc(px(cx), px(cy), px(R), bottomStart, bottomStart - (bottomSpan * bottomFilled) / 100, true);
      ctx.stroke();
    }
  };

  const drawCenterMark = (agent, cx, cy) => {
    ctx.fillStyle = FG;
    if (agent === "codex" && codexLogo) {
      // 官方 SVG 四周自带留白，18 pt 的画布中标志本身约 9 pt。
      ctx.save();
      if (INVERT_LOGO) ctx.filter = "brightness(0) invert(1)";
      ctx.drawImage(codexLogo, px(cx - 9), px(cy - 9), px(18), px(18));
      ctx.restore();
      return;
    }
    if (agent === "claude") {
      const size = 10;
      ctx.save();
      ctx.translate(px(cx - size / 2), px(cy - size / 2));
      ctx.scale(px(size) / 640, px(size) / 640);
      ctx.fill(claudeMark, "evenodd");
      ctx.restore();
      return;
    }
    if (agent === "agy") {
      const size = 11.5;
      ctx.save();
      ctx.translate(px(cx - size / 2), px(cy - size / 2));
      ctx.scale(px(size) / 180, px(size) / 180);
      ctx.fill(agyMark);
      ctx.restore();
      return;
    }
    ctx.font = `bold ${px(8)}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(agent || "?").slice(0, 1).toUpperCase(), px(cx), px(cy + 0.5));
  };

  // 10×10 pt，半点对齐 @2x 像素。镂空部分保留透明，让系统为模板图着色。
  const drawMetric = (metric, cx, cy) => {
    ctx.save();
    ctx.translate(px(cx - 5), px(cy - 5));
    ctx.scale(scale, scale);
    ctx.fillStyle = FG;
    ctx.beginPath();
    if (metric === "cpu") {
      ctx.roundRect(1.5, 1.5, 7, 7, 1);
      ctx.rect(3, 3, 4, 4);
      ctx.rect(4, 4, 2, 2);
      for (const n of [2.5, 4.5, 6.5]) {
        ctx.rect(n, 0, 1, 1.5);
        ctx.rect(n, 8.5, 1, 1.5);
        ctx.rect(0, n, 1.5, 1);
        ctx.rect(8.5, n, 1.5, 1);
      }
    } else if (metric === "mem") {
      ctx.roundRect(0, 2, 10, 5.5, 0.75);
      for (const x of [1, 4, 7]) ctx.rect(x, 3, 2, 3);
      for (const x of [1, 2.5, 4, 6.5, 8]) ctx.rect(x, 7.5, 1, 1);
    } else {
      // 硬盘侧视图：斜面、前面板和指示灯。
      ctx.moveTo(0, 5);
      ctx.lineTo(2, 1);
      ctx.lineTo(8, 1);
      ctx.lineTo(10, 5);
      ctx.closePath();
      ctx.roundRect(0, 6, 10, 3, 1);
      ctx.rect(6.5, 7, 2, 1);
    }
    ctx.fill("evenodd");
    ctx.restore();
  };

  const drawBar = (b, cx, cy) => {
    if ("ring" in b) {
      drawSingleRing(cx, cy, b.ring);
    } else {
      drawSplitRing(cx, cy, b.top, b.bottom);
    }
    if (b.kind === "metric") drawMetric(b.metric, cx, cy);
    else drawCenterMark(b.agent, cx, cy);
  };

  const cy = height / 2;
  if (split) {
    return bars.map((b) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawBar(b, W / 2, cy);
      return { url: canvas.toDataURL("image/png"), width: W };
    });
  }

  let nextX = PAD;
  bars.forEach((b) => {
    const cx = nextX + W / 2;
    nextX += W + GAP;
    drawBar(b, cx, cy);
  });
  return { url: canvas.toDataURL("image/png"), width: canvas.width / scale };
}

let queue = Promise.resolve();

function toTemplateImage({ url, width }) {
  const image = nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: SCALE, width, height: HEIGHT, dataURL: url });
  image.setTemplateImage(true);
  return image;
}

function toWindowsTrayImage({ url }) {
  const base = nativeImage.createFromDataURL(url);
  const image = nativeImage.createEmpty();
  for (const [scaleFactor, px] of [[1, 16], [1.25, 20], [1.5, 24], [2, 32]]) {
    image.addRepresentation({ scaleFactor, buffer: base.resize({ width: px, height: px, quality: "best" }).toPNG() });
  }
  return image;
}

function runDraw(bars, split, { height = HEIGHT, theme = null } = {}) {
  // 一次只画一批，免得几次状态变化同时往窗口里塞脚本
  const job = queue.then(async () => {
    try {
      const win = ensurePainter();
      if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once("did-finish-load", r));
      const logoData = bars.some((bar) => bar.agent === "codex") ? await readFile(CHATGPT_MARK, "base64") : null;
      return await win.webContents.executeJavaScript(
        `(${draw})(${JSON.stringify(bars)}, ${height}, ${SCALE}, ${JSON.stringify(logoData)}, ${Boolean(split)}, ${JSON.stringify(theme)})`,
      );
    } catch (err) {
      console.warn("[tray] 画圆环图标失败:", err instanceof Error ? err.message : err);
      return null;
    }
  });
  queue = job.then(() => undefined);
  return job;
}

/**
 * 画出菜单栏用的模板图（合并成一张）。画不出来返回 null，调用方继续用原来的图标。
 * @param {TrayBar[]} bars
 * @returns {Promise<Electron.NativeImage | null>}
 */
export async function renderQuotaImage(bars) {
  if (!bars.length) return null;
  const result = await runDraw(bars, false);
  return result ? toTemplateImage(result) : null;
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
      ? { fg: "#ffffff", track: "rgba(255,255,255,0.34)", invertLogo: true }
      : { fg: "#1b1b1f", track: "rgba(0,0,0,0.28)", invertLogo: false }
    : null;
  const results = await runDraw(bars, true, { height: isWin ? WIN_SIZE : HEIGHT, theme });
  if (!Array.isArray(results)) return null;
  return results.map(isWin ? toWindowsTrayImage : toTemplateImage);
}
