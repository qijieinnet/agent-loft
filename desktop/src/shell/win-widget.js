// Windows 底部任务栏贴边状态条渲染器：使用与 macOS 菜单栏一致的矢量圆环和图标。
const SVG_NS = "http://www.w3.org/2000/svg";
const CLAUDE_PATH =
  "M173 2C168 3 167 4 158 17C146 32 146 32 151 52C155 66 155 66 164 81C188 118 252 233 250 235C248 238 246 237 241 233C238 230 221 218 203 204C185 191 156 169 138 156C94 122 96 123 92 122C90 122 84 121 77 120L66 120 58 129L49 139 51 152C52 159 53 165 53 165C53 168 65 179 74 186C80 190 92 199 101 205C110 211 129 225 144 235C185 262 247 304 252 307C254 310 255 311 254 312C253 315 246 315 212 311C196 309 170 307 153 306C114 304 35 298 24 297L14 296 8 301C2 305 1 305 1 310C0 314 0 314 7 323L14 333 21 334C31 337 103 341 170 342C230 344 251 345 252 347C253 347 253 349 253 351C252 355 251 355 190 390C136 420 124 427 102 442C68 465 69 464 68 477L67 486 74 493C79 498 81 499 83 498C84 498 91 497 98 496L110 495 194 440C240 410 279 386 280 385C281 385 281 386 281 387C281 389 277 394 269 404C262 411 248 429 238 442C227 456 204 486 186 509C143 564 143 563 143 574L142 583 152 588L161 593 167 590C172 588 174 586 196 563C220 536 230 524 295 435C308 416 315 408 316 408C318 408 318 408 316 417C315 421 312 436 310 450C306 475 295 533 284 584L279 608 283 618C287 628 287 628 296 634L304 640 313 636C321 633 323 632 327 628L331 623 340 526C348 445 349 429 351 428C353 427 353 426 369 454C395 498 454 586 459 588C461 588 465 589 469 590C476 591 476 591 484 588C492 586 492 585 494 581L496 576 495 562L493 547 456 492C436 461 419 435 419 434C419 433 420 432 421 432C423 432 460 463 486 486C501 499 553 538 557 539C563 541 564 540 569 534L573 528 571 520C570 514 569 512 566 509C556 500 502 450 478 429C447 401 420 374 420 372C420 370 424 371 443 375C453 378 493 388 533 397L606 414 622 406L638 398 639 392L640 385 634 377C628 369 626 367 617 361L606 354 574 351C553 350 528 349 502 348C464 347 425 344 423 342C422 341 419 342 472 329C496 323 531 316 549 312C568 308 594 302 606 299L629 294 633 283C638 273 638 272 637 267L636 262 625 257L613 251 591 255C548 262 523 267 486 275C439 285 443 284 441 283C440 281 441 278 450 263C463 241 486 209 540 142C547 133 547 132 551 118C553 110 555 103 555 102C555 101 551 94 545 86L536 72 521 72L507 72 499 79C480 94 436 145 396 199C381 219 375 226 371 226C370 226 369 225 369 225C369 223 376 184 386 133C390 114 395 83 398 66L403 35 396 26C390 18 389 17 383 13C379 12 375 10 375 10C374 10 369 13 364 16L354 23 349 35C343 49 344 45 339 105C337 125 335 152 333 167C331 181 329 202 329 212C326 245 326 244 324 244C322 244 321 241 317 229C313 216 311 211 286 162C261 113 248 87 226 35C212 4 212 4 181 1C179 0 175 1 173 2";
const AGY_PATH =
  "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z";

const $strip = document.getElementById("strip");
const call = (method, ...args) => window.loft.call(method, ...args);

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function arcPath(cx, cy, r, startRad, endRad, ccw = false) {
  const x1 = cx + r * Math.cos(startRad);
  const y1 = cy + r * Math.sin(startRad);
  const x2 = cx + r * Math.cos(endRad);
  const y2 = cy + r * Math.sin(endRad);
  const delta = ccw ? startRad - endRad : endRad - startRad;
  const large = Math.abs(delta) > Math.PI ? 1 : 0;
  const sweep = ccw ? 0 : 1;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} ${sweep} ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

function appendRings(svg, bar) {
  const cx = 10;
  const cy = 10;
  const r = 8.4;
  if ("ring" in bar) {
    svg.append(svgEl("circle", { class: "ring-track", cx, cy, r }));
    const pct = Math.max(0, Math.min(100, Number(bar.ring) || 0));
    if (pct >= 99.9) {
      svg.append(svgEl("circle", { class: "ring-arc", cx, cy, r }));
    } else if (pct > 0) {
      const start = -Math.PI / 2;
      const end = start + (2 * Math.PI * pct) / 100;
      svg.append(svgEl("path", { class: "ring-arc", d: arcPath(cx, cy, r, start, end, false) }));
    }
    return;
  }

  const gap = 0.24;
  const usable = 2 * Math.PI - 2 * gap;
  const topSpan = usable * 0.4;
  const bottomSpan = usable * 0.6;
  const topStart = -Math.PI / 2 - topSpan / 2;
  const topEnd = -Math.PI / 2 + topSpan / 2;
  const bottomStart = Math.PI / 2 + bottomSpan / 2;
  const bottomEnd = Math.PI / 2 - bottomSpan / 2;

  svg.append(svgEl("path", { class: "ring-track", d: arcPath(cx, cy, r, topStart, topEnd, false) }));
  const topPct = Math.max(0, Math.min(100, Number(bar.top) || 0));
  if (topPct > 0) {
    svg.append(svgEl("path", { class: "ring-arc", d: arcPath(cx, cy, r, topStart, topStart + (topSpan * topPct) / 100, false) }));
  }

  svg.append(svgEl("path", { class: "ring-track", d: arcPath(cx, cy, r, bottomStart, bottomEnd, true) }));
  const bottomPct = Math.max(0, Math.min(100, Number(bar.bottom) || 0));
  if (bottomPct > 0) {
    svg.append(svgEl("path", { class: "ring-arc", d: arcPath(cx, cy, r, bottomStart, bottomStart - (bottomSpan * bottomPct) / 100, true) }));
  }
}

function appendCenter(svg, bar) {
  if (bar.kind === "metric") {
    const g = svgEl("g", { class: "ring-mark", transform: "translate(5 5)", "fill-rule": "evenodd" });
    if (bar.metric === "cpu") {
      g.append(svgEl("path", {
        d: "M2.5 1.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1ZM3 3v4h4V3H3Zm1 1h2v2H4V4ZM2.5 0h1v1.5h-1V0Zm2 0h1v1.5h-1V0Zm2 0h1v1.5h-1V0Zm-4 8.5h1V10h-1V8.5Zm2 0h1V10h-1V8.5Zm2 0h1V10h-1V8.5ZM0 2.5h1.5v1H0v-1Zm0 2h1.5v1H0v-1Zm0 2h1.5v1H0v-1ZM8.5 2.5H10v1H8.5v-1Zm0 2H10v1H8.5v-1Zm0 2H10v1H8.5v-1Z",
      }));
    } else if (bar.metric === "mem") {
      g.append(svgEl("path", {
        d: "M0.75 2h8.5a0.75 0.75 0 0 1 0.75 0.75v4a0.75 0.75 0 0 1-0.75 0.75H0.75A0.75 0.75 0 0 1 0 6.75v-4A0.75 0.75 0 0 1 0.75 2ZM1 3v3h2V3H1Zm3 0v3h2V3H4Zm3 0v3h2V3H7ZM1 7.5h1v1H1v-1Zm1.5 0h1v1h-1v-1Zm1.5 0h1v1H4v-1Zm2.5 0h1v1h-1v-1Zm1.5 0h1v1H8v-1Z",
      }));
    } else {
      g.append(svgEl("path", {
        d: "M0 5 2 1h6l2 4H0Zm1 1h8a1 1 0 0 1 1 1v1a1 1 0 0 1-1 1H1a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm5.5 1v1h2V7h-2Z",
      }));
    }
    svg.append(g);
    return;
  }

  if (bar.agent === "claude") {
    const g = svgEl("g", { class: "ring-mark", transform: "translate(5 5) scale(0.015625)" });
    g.append(svgEl("path", { d: CLAUDE_PATH, "fill-rule": "evenodd" }));
    svg.append(g);
    return;
  }

  if (bar.agent === "agy") {
    const g = svgEl("g", { class: "ring-mark", transform: "translate(4.1 4.1) scale(0.0655)" });
    g.append(svgEl("path", { d: AGY_PATH }));
    svg.append(g);
    return;
  }

  if (bar.agent === "codex") {
    const fo = svgEl("foreignObject", { x: 4, y: 4, width: 12, height: 12 });
    const img = document.createElement("img");
    img.className = "codex-img";
    img.src = "../../assets/chatgpt-blossom-black.svg";
    img.alt = "";
    fo.append(img);
    svg.append(fo);
    return;
  }

  const text = svgEl("text", {
    class: "ring-mark",
    x: 10,
    y: 10.6,
    "text-anchor": "middle",
    "dominant-baseline": "middle",
    "font-size": 8,
    "font-weight": 700,
  });
  text.textContent = String(bar.agent || "?").slice(0, 1).toUpperCase();
  svg.append(text);
}

function render(state) {
  if (!state || state.mode !== "win-widget") return;
  document.body.dataset.theme = state.dark ? "dark" : "light";
  const nodes = (state.bars ?? []).map((bar) => {
    const item = document.createElement("span");
    let level = "";
    if (bar.kind === "metric") {
      if (bar.ring >= 90) level = " bad";
      else if (bar.ring >= 75) level = " warn";
    }
    item.className = `ring-item${level}`;
    item.title = bar.label || "Agent Loft";
    const svg = svgEl("svg", { class: "ring-svg", viewBox: "0 0 20 20", "aria-hidden": "true" });
    appendRings(svg, bar);
    appendCenter(svg, bar);
    item.append(svg);
    return item;
  });
  $strip.replaceChildren(...nodes);
}

$strip.addEventListener("mouseenter", () => void call("winWidgetEnter"));
$strip.addEventListener("mouseleave", () => void call("winWidgetLeave"));
$strip.addEventListener("click", () => void call("winWidgetClick"));
$strip.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  void call("winWidgetContextMenu");
});

window.loft.onState(render);
window.loft.state().then(render);
