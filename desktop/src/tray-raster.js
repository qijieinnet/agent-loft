// 纯 JS 菜单栏 / 托盘圆环光栅化器（零 Electron / 零 Canvas / 零离屏 BrowserWindow 依赖）。
// 用 4x4 超采样抗锯齿绘制外圈进度弧，用 SVG Path 扫描线填充绘制引擎与设备图标，并用 Node 内置 zlib 编码为标准 PNG。
import { deflateSync } from "node:zlib";

const CLAUDE_PATH =
  "M173 2C168 3 167 4 158 17C146 32 146 32 151 52C155 66 155 66 164 81C188 118 252 233 250 235C248 238 246 237 241 233C238 230 221 218 203 204C185 191 156 169 138 156C94 122 96 123 92 122C90 122 84 121 77 120L66 120 58 129L49 139 51 152C52 159 53 165 53 165C53 168 65 179 74 186C80 190 92 199 101 205C110 211 129 225 144 235C185 262 247 304 252 307C254 310 255 311 254 312C253 315 246 315 212 311C196 309 170 307 153 306C114 304 35 298 24 297L14 296 8 301C2 305 1 305 1 310C0 314 0 314 7 323L14 333 21 334C31 337 103 341 170 342C230 344 251 345 252 347C253 347 253 349 253 351C252 355 251 355 190 390C136 420 124 427 102 442C68 465 69 464 68 477L67 486 74 493C79 498 81 499 83 498C84 498 91 497 98 496L110 495 194 440C240 410 279 386 280 385C281 385 281 386 281 387C281 389 277 394 269 404C262 411 248 429 238 442C227 456 204 486 186 509C143 564 143 563 143 574L142 583 152 588L161 593 167 590C172 588 174 586 196 563C220 536 230 524 295 435C308 416 315 408 316 408C318 408 318 408 316 417C315 421 312 436 310 450C306 475 295 533 284 584L279 608 283 618C287 628 287 628 296 634L304 640 313 636C321 633 323 632 327 628L331 623 340 526C348 445 349 429 351 428C353 427 353 426 369 454C395 498 454 586 459 588C461 588 465 589 469 590C476 591 476 591 484 588C492 586 492 585 494 581L496 576 495 562L493 547 456 492C436 461 419 435 419 434C419 433 420 432 421 432C423 432 460 463 486 486C501 499 553 538 557 539C563 541 564 540 569 534L573 528 571 520C570 514 569 512 566 509C556 500 502 450 478 429C447 401 420 374 420 372C420 370 424 371 443 375C453 378 493 388 533 397L606 414 622 406L638 398 639 392L640 385 634 377C628 369 626 367 617 361L606 354 574 351C553 350 528 349 502 348C464 347 425 344 423 342C422 341 419 342 472 329C496 323 531 316 549 312C568 308 594 302 606 299L629 294 633 283C638 273 638 272 637 267L636 262 625 257L613 251 591 255C548 262 523 267 486 275C439 285 443 284 441 283C440 281 441 278 450 263C463 241 486 209 540 142C547 133 547 132 551 118C553 110 555 103 555 102C555 101 551 94 545 86L536 72 521 72L507 72 499 79C480 94 436 145 396 199C381 219 375 226 371 226C370 226 369 225 369 225C369 223 376 184 386 133C390 114 395 83 398 66L403 35 396 26C390 18 389 17 383 13C379 12 375 10 375 10C374 10 369 13 364 16L354 23 349 35C343 49 344 45 339 105C337 125 335 152 333 167C331 181 329 202 329 212C326 245 326 244 324 244C322 244 321 241 317 229C313 216 311 211 286 162C261 113 248 87 226 35C212 4 212 4 181 1C179 0 175 1 173 2Z";

const AGY_PATH =
  "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z";

// OpenAI Blossom SVG path (716×716, assets/chatgpt-blossom-black.svg)
const CODEX_PATH =
  "M508.749 317.399C516.777 287.314 508.991 253.884 485.389 230.282C461.788 206.681 428.36 198.895 398.273 206.923C376.231 184.928 343.39 174.956 311.148 183.596C278.906 192.234 255.45 217.292 247.36 247.361C217.291 255.451 192.233 278.91 183.595 311.149C174.957 343.391 184.927 376.232 206.924 398.274C198.896 428.359 206.683 461.789 230.284 485.391C253.885 508.992 287.313 516.779 317.401 508.75C339.442 530.745 372.286 540.717 404.525 532.079C436.767 523.441 460.223 498.384 468.313 468.315C498.383 460.224 523.44 436.766 532.078 404.526C540.716 372.285 530.747 339.443 508.749 317.402V317.399ZM470.899 244.776C486.892 260.77 493.488 282.601 490.687 303.412L415.577 260.046C412.411 258.218 408.509 258.218 405.345 260.046L317.401 310.82V277.526C317.401 275.191 318.652 273.005 320.676 271.837L387.644 233.174C414.178 218.353 448.346 222.223 470.901 244.776H470.899ZM357.837 311.144L398.275 334.491V381.185L357.837 404.532L317.398 381.185V334.491L357.837 311.144ZM264.776 269.693C265.207 239.305 285.644 211.649 316.453 203.393C338.3 197.54 360.505 202.744 377.127 215.573L302.014 258.937C298.848 260.764 296.898 264.144 296.898 267.798V369.346L268.065 352.699C266.043 351.531 264.776 349.353 264.776 347.017V269.691V269.693ZM203.391 316.454C209.244 294.608 224.854 277.978 244.276 269.999V356.73C244.276 360.384 246.226 363.763 249.392 365.591L337.337 416.365L308.503 433.013C306.481 434.181 303.961 434.188 301.939 433.02L234.971 394.357C208.868 378.789 195.138 347.261 203.391 316.454ZM244.775 470.9C228.781 454.906 222.186 433.075 224.986 412.264L300.096 455.63C303.263 457.457 307.164 457.457 310.328 455.63L398.273 404.856V438.149C398.273 440.485 397.022 442.671 394.997 443.839L328.029 482.502C301.495 497.322 267.327 493.452 244.772 470.9H244.775ZM450.897 445.982C450.466 476.371 430.029 504.027 399.22 512.283C377.373 518.136 355.168 512.932 338.547 500.102L413.659 456.738C416.826 454.911 418.775 451.532 418.775 447.877V346.329L447.609 362.977C449.631 364.145 450.897 366.323 450.897 368.659V445.985V445.982ZM512.282 399.221C506.429 421.068 490.819 437.697 471.397 445.676V358.946C471.397 355.292 469.448 351.912 466.281 350.085L378.336 299.311L407.17 282.663C409.192 281.495 411.712 281.487 413.734 282.655L480.702 321.318C506.805 336.887 520.536 368.415 512.282 399.221Z";

const FONT_5X7 = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01111", "10000", "10000", "10111", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "?": ["01110", "10001", "00001", "00110", "00100", "00000", "00100"],
};

// ---------- 颜色与像素混合 ----------

function parseColor(str) {
  const s = String(str ?? "#000").trim();
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] !== undefined ? Number(rgba[4]) : 1];
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].replace(/(.)/g, "$1$1") : hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  return [0, 0, 0, 1];
}

function blendPixel(buf, idx, color, cov) {
  const sa = color[3] * cov;
  if (sa <= 0) return;
  const da = buf[idx + 3] / 255;
  const oa = sa + da * (1 - sa);
  if (oa <= 0) return;
  buf[idx] = Math.round((color[0] * sa + buf[idx] * da * (1 - sa)) / oa);
  buf[idx + 1] = Math.round((color[1] * sa + buf[idx + 1] * da * (1 - sa)) / oa);
  buf[idx + 2] = Math.round((color[2] * sa + buf[idx + 2] * da * (1 - sa)) / oa);
  buf[idx + 3] = Math.round(oa * 255);
}

// ---------- SVG Path 解析与扫描线光栅化 ----------

function flattenCubic(x0, y0, x1, y1, x2, y2, x3, y3, out, tol = 0.08, depth = 0) {
  const dx = x3 - x0;
  const dy = y3 - y0;
  const lenSq = dx * dx + dy * dy;
  let d1;
  let d2;
  if (lenSq < 1e-8) {
    d1 = Math.hypot(x1 - x0, y1 - y0);
    d2 = Math.hypot(x2 - x0, y2 - y0);
  } else {
    const inv = 1 / Math.sqrt(lenSq);
    d1 = Math.abs((x1 - x0) * dy - (y1 - y0) * dx) * inv;
    d2 = Math.abs((x2 - x0) * dy - (y2 - y0) * dx) * inv;
  }
  if ((d1 + d2 <= tol && depth >= 1) || depth >= 7) {
    out.push([x3, y3]);
    return;
  }
  const x01 = (x0 + x1) * 0.5;
  const y01 = (y0 + y1) * 0.5;
  const x12 = (x1 + x2) * 0.5;
  const y12 = (y1 + y2) * 0.5;
  const x23 = (x2 + x3) * 0.5;
  const y23 = (y2 + y3) * 0.5;
  const x012 = (x01 + x12) * 0.5;
  const y012 = (y01 + y12) * 0.5;
  const x123 = (x12 + x23) * 0.5;
  const y123 = (y12 + y23) * 0.5;
  const xm = (x012 + x123) * 0.5;
  const ym = (y012 + y123) * 0.5;
  flattenCubic(x0, y0, x01, y01, x012, y012, xm, ym, out, tol, depth + 1);
  flattenCubic(xm, ym, x123, y123, x23, y23, x3, y3, out, tol, depth + 1);
}

const pathCache = new Map();

/** 将 SVG Path 字符串解析为多个闭合多边形（缓存源坐标，绘制时再按目标框缩放平移） */
function parsePathPolys(d) {
  const cached = pathCache.get(d);
  if (cached) return cached;
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
  const polys = [];
  let poly = null;
  let cmd = "";
  let i = 0;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  const nextNum = () => Number(tokens[i++]);
  const isCmd = (t) => /^[a-zA-Z]$/.test(t);
  const finish = () => {
    if (poly && poly.length >= 3) polys.push(poly);
    poly = null;
  };

  while (i < tokens.length) {
    if (isCmd(tokens[i])) cmd = tokens[i++];
    if (cmd === "Z" || cmd === "z") {
      cx = sx;
      cy = sy;
      finish();
      cmd = "";
      continue;
    }
    if (cmd === "M" || cmd === "m") {
      finish();
      const x = nextNum() + (cmd === "m" ? cx : 0);
      const y = nextNum() + (cmd === "m" ? cy : 0);
      cx = sx = x;
      cy = sy = y;
      poly = [[cx, cy]];
      cmd = cmd === "m" ? "l" : "L";
      continue;
    }
    if (cmd === "L" || cmd === "l") {
      const x = nextNum() + (cmd === "l" ? cx : 0);
      const y = nextNum() + (cmd === "l" ? cy : 0);
      cx = x;
      cy = y;
      poly?.push([cx, cy]);
      continue;
    }
    if (cmd === "H" || cmd === "h") {
      cx = nextNum() + (cmd === "h" ? cx : 0);
      poly?.push([cx, cy]);
      continue;
    }
    if (cmd === "V" || cmd === "v") {
      cy = nextNum() + (cmd === "v" ? cy : 0);
      poly?.push([cx, cy]);
      continue;
    }
    if (cmd === "C" || cmd === "c") {
      const rel = cmd === "c";
      const x1 = nextNum() + (rel ? cx : 0);
      const y1 = nextNum() + (rel ? cy : 0);
      const x2 = nextNum() + (rel ? cx : 0);
      const y2 = nextNum() + (rel ? cy : 0);
      const x3 = nextNum() + (rel ? cx : 0);
      const y3 = nextNum() + (rel ? cy : 0);
      if (poly) flattenCubic(cx, cy, x1, y1, x2, y2, x3, y3, poly, 0.5);
      cx = x3;
      cy = y3;
      continue;
    }
    // 跳过未知标记防止死循环
    i++;
  }
  finish();
  pathCache.set(d, polys);
  return polys;
}

function rectPoly(x, y, w, h) {
  return [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
  ];
}

function roundRectPoly(x, y, w, h, r) {
  const cr = Math.min(r, w / 2, h / 2);
  if (cr <= 0) return rectPoly(x, y, w, h);
  const pts = [];
  const corners = [
    [x + w - cr, y + cr, -Math.PI / 2, 0],
    [x + w - cr, y + h - cr, 0, Math.PI / 2],
    [x + cr, y + h - cr, Math.PI / 2, Math.PI],
    [x + cr, y + cr, Math.PI, Math.PI * 1.5],
  ];
  const segs = 5;
  for (const [cx, cy, a0, a1] of corners) {
    for (let s = 0; s <= segs; s++) {
      const a = a0 + ((a1 - a0) * s) / segs;
      pts.push([cx + Math.cos(a) * cr, cy + Math.sin(a) * cr]);
    }
  }
  return pts;
}

/** 4x 超采样水平扫描线多边形填充（支持 evenodd 与 nonzero） */
function fillPolygons(buf, width, height, polys, color, rule = "nonzero") {
  const edges = [];
  let minY = height;
  let maxY = 0;
  for (const poly of polys) {
    const n = poly.length;
    if (n < 3) continue;
    for (let i = 0; i < n; i++) {
      const [x0, y0] = poly[i];
      const [x1, y1] = poly[(i + 1) % n];
      if (y0 === y1) continue;
      if (y0 < y1) {
        edges.push({ y0, y1, x0, dx: (x1 - x0) / (y1 - y0), dir: 1 });
        if (y0 < minY) minY = y0;
        if (y1 > maxY) maxY = y1;
      } else {
        edges.push({ y0: y1, y1: y0, x0: x1, dx: (x0 - x1) / (y0 - y1), dir: -1 });
        if (y1 < minY) minY = y1;
        if (y0 > maxY) maxY = y0;
      }
    }
  }
  if (!edges.length) return;
  const yStart = Math.max(0, Math.floor(minY));
  const yEnd = Math.min(height - 1, Math.ceil(maxY));
  const SUB = 4;
  const rowCov = new Float32Array(width);
  const xHits = [];

  for (let py = yStart; py <= yEnd; py++) {
    rowCov.fill(0);
    for (let sy = 0; sy < SUB; sy++) {
      const y = py + (sy + 0.5) / SUB;
      xHits.length = 0;
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (y >= e.y0 && y < e.y1) {
          xHits.push({ x: e.x0 + (y - e.y0) * e.dx, dir: e.dir });
        }
      }
      if (xHits.length < 2) continue;
      xHits.sort((a, b) => a.x - b.x);
      if (rule === "evenodd") {
        for (let k = 0; k + 1 < xHits.length; k += 2) {
          accumulateSpan(rowCov, width, xHits[k].x, xHits[k + 1].x, 1 / SUB);
        }
      } else {
        let wind = 0;
        let spanStart = 0;
        for (let k = 0; k < xHits.length; k++) {
          const prev = wind;
          wind += xHits[k].dir;
          if (prev === 0 && wind !== 0) spanStart = xHits[k].x;
          else if (prev !== 0 && wind === 0) accumulateSpan(rowCov, width, spanStart, xHits[k].x, 1 / SUB);
        }
      }
    }
    const base = py * width * 4;
    for (let px = 0; px < width; px++) {
      if (rowCov[px] > 0) blendPixel(buf, base + px * 4, color, Math.min(1, rowCov[px]));
    }
  }
}

function accumulateSpan(rowCov, width, x0, x1, weight) {
  const a = Math.max(0, x0);
  const b = Math.min(width, x1);
  if (b <= a) return;
  const ia = Math.floor(a);
  const ib = Math.floor(b);
  if (ia === ib) {
    if (ia >= 0 && ia < width) rowCov[ia] += (b - a) * weight;
    return;
  }
  if (ia >= 0 && ia < width) rowCov[ia] += (ia + 1 - a) * weight;
  for (let x = ia + 1; x < ib; x++) rowCov[x] += weight;
  if (ib >= 0 && ib < width) rowCov[ib] += (b - ib) * weight;
}

// ---------- 圆弧抗锯齿光栅化 ----------

const TWO_PI = Math.PI * 2;

function normAngle(a) {
  const m = a % TWO_PI;
  return m < 0 ? m + TWO_PI : m;
}

function drawArc(buf, width, height, cx, cy, radius, lineWidth, startAngle, endAngle, ccw, color) {
  const span = ccw ? normAngle(startAngle - endAngle) : normAngle(endAngle - startAngle);
  const full = Math.abs(endAngle - startAngle) >= TWO_PI - 1e-6;
  if (!full && span <= 1e-6) return;
  const rIn = radius - lineWidth * 0.5;
  const rOut = radius + lineWidth * 0.5;
  const rInSq = rIn * rIn;
  const rOutSq = rOut * rOut;
  const x0 = Math.max(0, Math.floor(cx - rOut - 1));
  const x1 = Math.min(width - 1, Math.ceil(cx + rOut + 1));
  const y0 = Math.max(0, Math.floor(cy - rOut - 1));
  const y1 = Math.min(height - 1, Math.ceil(cy + rOut + 1));
  const SUB = 4;
  const invN = 1 / (SUB * SUB);
  const startNorm = normAngle(startAngle);

  for (let py = y0; py <= y1; py++) {
    const rowBase = py * width * 4;
    for (let px = x0; px <= x1; px++) {
      let hits = 0;
      for (let sy = 0; sy < SUB; sy++) {
        const dy = py + (sy + 0.5) / SUB - cy;
        for (let sx = 0; sx < SUB; sx++) {
          const dx = px + (sx + 0.5) / SUB - cx;
          const d2 = dx * dx + dy * dy;
          if (d2 < rInSq || d2 > rOutSq) continue;
          if (full) {
            hits++;
            continue;
          }
          const ang = normAngle(Math.atan2(dy, dx));
          const delta = ccw ? normAngle(startNorm - ang) : normAngle(ang - startNorm);
          if (delta <= span) hits++;
        }
      }
      if (hits > 0) blendPixel(buf, rowBase + px * 4, color, hits * invN);
    }
  }
}

// ---------- 单个圆环与中心标志绘制 ----------

function transformPolys(polys, tx, ty, sx, sy) {
  return polys.map((poly) => poly.map(([x, y]) => [tx + x * sx, ty + y * sy]));
}

function drawSingleRing(buf, w, h, cx, cy, R, scale, filled, fg, track) {
  const start = -Math.PI / 2;
  drawArc(buf, w, h, cx * scale, cy * scale, R * scale, 2 * scale, start, start + TWO_PI, false, track);
  if (filled > 0) {
    const pct = Math.max(0, Math.min(100, filled));
    drawArc(buf, w, h, cx * scale, cy * scale, R * scale, 2 * scale, start, start + (TWO_PI * pct) / 100, false, fg);
  }
}

function drawSplitRing(buf, w, h, cx, cy, R, scale, topFilled, bottomFilled, fg, track) {
  const GAP_ANGLE = 0.24;
  const usable = TWO_PI - 2 * GAP_ANGLE;
  const topSpan = usable * 0.4;
  const bottomSpan = usable * 0.6;
  const topStart = -Math.PI / 2 - topSpan / 2;
  const topEnd = -Math.PI / 2 + topSpan / 2;
  const bottomStart = Math.PI / 2 + bottomSpan / 2;
  const bottomEnd = Math.PI / 2 - bottomSpan / 2;

  drawArc(buf, w, h, cx * scale, cy * scale, R * scale, 2 * scale, topStart, topEnd, false, track);
  if (topFilled > 0) {
    const pct = Math.max(0, Math.min(100, topFilled));
    drawArc(buf, w, h, cx * scale, cy * scale, R * scale, 2 * scale, topStart, topStart + (topSpan * pct) / 100, false, fg);
  }
  drawArc(buf, w, h, cx * scale, cy * scale, R * scale, 2 * scale, bottomStart, bottomEnd, true, track);
  if (bottomFilled > 0) {
    const pct = Math.max(0, Math.min(100, bottomFilled));
    drawArc(buf, w, h, cx * scale, cy * scale, R * scale, 2 * scale, bottomStart, bottomStart - (bottomSpan * pct) / 100, true, fg);
  }
}

function drawCenterMark(buf, w, h, agent, cx, cy, scale, fg) {
  if (agent === "codex") {
    const size = 18 * scale;
    const polys = transformPolys(parsePathPolys(CODEX_PATH), (cx - 9) * scale, (cy - 9) * scale, size / 716, size / 716);
    fillPolygons(buf, w, h, polys, fg, "nonzero");
    return;
  }
  if (agent === "claude") {
    const size = 10 * scale;
    const polys = transformPolys(parsePathPolys(CLAUDE_PATH), (cx - 5) * scale, (cy - 5) * scale, size / 640, size / 640);
    fillPolygons(buf, w, h, polys, fg, "evenodd");
    return;
  }
  if (agent === "agy") {
    const size = 11.5 * scale;
    const polys = transformPolys(parsePathPolys(AGY_PATH), (cx - 5.75) * scale, (cy - 5.75) * scale, size / 180, size / 180);
    fillPolygons(buf, w, h, polys, fg, "nonzero");
    return;
  }
  const ch = String(agent || "?").slice(0, 1).toUpperCase();
  const glyph = FONT_5X7[ch] ?? FONT_5X7["?"];
  const cell = 1.15 * scale;
  const ox = cx * scale - (5 * cell) / 2;
  const oy = cy * scale - (7 * cell) / 2;
  const polys = [];
  for (let row = 0; row < 7; row++) {
    for (let col = 0; col < 5; col++) {
      if (glyph[row][col] === "1") polys.push(rectPoly(ox + col * cell, oy + row * cell, cell, cell));
    }
  }
  fillPolygons(buf, w, h, polys, fg, "nonzero");
}

function drawMetricMark(buf, w, h, metric, cx, cy, scale, fg) {
  const shapes = [];
  if (metric === "cpu") {
    shapes.push(roundRectPoly(1.5, 1.5, 7, 7, 1));
    shapes.push(rectPoly(3, 3, 4, 4));
    shapes.push(rectPoly(4, 4, 2, 2));
    for (const n of [2.5, 4.5, 6.5]) {
      shapes.push(rectPoly(n, 0, 1, 1.5));
      shapes.push(rectPoly(n, 8.5, 1, 1.5));
      shapes.push(rectPoly(0, n, 1.5, 1));
      shapes.push(rectPoly(8.5, n, 1.5, 1));
    }
  } else if (metric === "mem") {
    shapes.push(roundRectPoly(0, 2, 10, 5.5, 0.75));
    for (const x of [1, 4, 7]) shapes.push(rectPoly(x, 3, 2, 3));
    for (const x of [1, 2.5, 4, 6.5, 8]) shapes.push(rectPoly(x, 7.5, 1, 1));
  } else {
    shapes.push([
      [0, 5],
      [2, 1],
      [8, 1],
      [10, 5],
    ]);
    shapes.push(roundRectPoly(0, 6, 10, 3, 1));
    shapes.push(rectPoly(6.5, 7, 2, 1));
  }
  const polys = transformPolys(shapes, (cx - 5) * scale, (cy - 5) * scale, scale, scale);
  fillPolygons(buf, w, h, polys, fg, "evenodd");
}

function drawBar(buf, w, h, bar, cx, cy, scale, fg, track) {
  const R = 8;
  if ("ring" in bar) drawSingleRing(buf, w, h, cx, cy, R, scale, bar.ring, fg, track);
  else drawSplitRing(buf, w, h, cx, cy, R, scale, bar.top, bar.bottom, fg, track);
  if (bar.kind === "metric") drawMetricMark(buf, w, h, bar.metric, cx, cy, scale, fg);
  else drawCenterMark(buf, w, h, bar.agent, cx, cy, scale, fg);
}

// ---------- 纯 JS PNG 编码（基于 Node 内置 zlib） ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

export function encodePng(rgba, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

/**
 * 纯 JS 光栅化菜单栏 / 托盘圆环图。
 * @param {Array<object>} bars
 * @param {{ height?: number, scale?: number, split?: boolean, theme?: { fg?: string, track?: string } | null }} [options]
 */
export function rasterizeQuotaBars(bars, { height = 22, scale = 2, split = false, theme = null } = {}) {
  const W = 18;
  const GAP = 16;
  const fg = parseColor(theme?.fg ?? "#000");
  const track = parseColor(theme?.track ?? "rgba(0,0,0,0.35)");
  const cy = height / 2;

  if (split) {
    const pxW = Math.round(W * scale);
    const pxH = Math.round(height * scale);
    return bars.map((b) => {
      const rgba = new Uint8Array(pxW * pxH * 4);
      drawBar(rgba, pxW, pxH, b, W / 2, cy, scale, fg, track);
      return { png: encodePng(rgba, pxW, pxH), width: W, height };
    });
  }

  const totalW = W * bars.length + GAP * Math.max(0, bars.length - 1);
  const pxW = Math.round(totalW * scale);
  const pxH = Math.round(height * scale);
  const rgba = new Uint8Array(pxW * pxH * 4);
  let nextX = 0;
  for (const b of bars) {
    drawBar(rgba, pxW, pxH, b, nextX + W / 2, cy, scale, fg, track);
    nextX += W + GAP;
  }
  return { png: encodePng(rgba, pxW, pxH), width: totalW, height };
}
