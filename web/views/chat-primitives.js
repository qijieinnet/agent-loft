// 普通聊天与 Bot 群组共用的消息/附件/步骤/输入框展示原语。
import { h, starsLoader } from "../lib/dom.js";
import { liveDuration, serverNow } from "../lib/time.js";
import { renderAlbum } from "../lib/albums.js";
import { openImageViewer } from "../lib/image-viewer.js";

/** 普通图片预览：显式关闭按钮，支持缩放和拖动，保留下载入口。 */
export function openLightbox(src, name, download) {
  openImageViewer(document.body, src, name || "图片", document.activeElement, { kind: "图片", download });
}

export function uploadFileUrl(fileOrPath, download = false) {
  const path = typeof fileOrPath === "string" ? fileOrPath : fileOrPath?.path;
  return `/api/file?path=${encodeURIComponent(path ?? "")}${download ? "&download=1" : ""}`;
}

export function fmtFileSize(n) {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 非图片附件：卡片（图标 + 文件名 + 大小），点一下下载 */
export function renderFileCard(f, gone = false) {
  const ext = (f.name?.match(/\.([^.]+)$/)?.[1] ?? "").slice(0, 4).toUpperCase();
  return h(
    gone ? "span" : "a",
    {
      class: `att-file${gone ? " gone" : ""}`,
      ...(gone
        ? { title: "文件已经删了（在资料库里删掉的，或者上传后一直没发出去）" }
        : { href: uploadFileUrl(f, true), download: f.name, title: `下载 ${f.name}` }),
    },
    h("span", { class: "att-ext" }, ext || "FILE"),
    h(
      "span",
      { class: "att-meta" },
      h("span", { class: "att-name" }, f.name),
      h("span", { class: "att-size" }, gone ? "已删除" : fmtFileSize(f.size) || "下载"),
    ),
  );
}

/**
 * 消息带的附件列表：图片显示缩略图 + 灯箱缩放预览，非图片显示文件卡片。
 * files：新的是 {kind, name, path, size} 对象；老事件里可能只有字符串文件名。
 */
export function renderAttachmentList(files, { align = "end" } = {}) {
  if (!files?.length) return null;
  const photos = files.filter((f) => f.kind === "image");
  const gallery = photos.map((f) => ({ src: uploadFileUrl(f), title: f.name, download: uploadFileUrl(f, true) }));
  const attrs = { class: `msg-atts${align === "start" ? " align-start" : ""}` };
  return h(
    "div", attrs,
    files.map((f) => {
      if (typeof f === "string") {
        return h("span", { class: "att-file gone" }, h("span", { class: "att-meta" }, h("span", { class: "att-name" }, f)));
      }
      if (f.kind !== "image") return renderFileCard(f);
      if (photos.length > 1) return f === photos[0] ? renderAlbum("", gallery) : null;
      const url = uploadFileUrl(f);
      const box = h("button", {
        type: "button",
        class: "att-img",
        title: f.name,
        onclick: () => openImageViewer(document.body, url, f.name, box, {
          kind: "图片", download: uploadFileUrl(f, true),
        }),
      });
      const img = h("img", { src: url, alt: f.name, loading: "lazy" });
      // 文件已经被清理：退回成「已删除」的文件卡片
      img.onerror = () => box.replaceWith(renderFileCard(f, true));
      box.append(img);
      return box;
    }),
  );
}

/** 输入框待发送附件预览条（图片 56×56 缩略图 + 上传中转圈 + 灯箱预览；非图片文件 chip） */
export function renderUploadChipNodes(uploads, { onRemove } = {}) {
  return (uploads ?? []).map((u) =>
    u.url
      ? h(
          "span",
          { class: `chip-img${u.uploading ? " uploading" : ""}`, title: u.name },
          h("img", { src: u.url, alt: u.name, onclick: () => openLightbox(u.url, u.name) }),
          u.uploading ? h("span", { class: "spinner" }) : null,
          h("button", { type: "button", class: "chip-x", title: "移除", onclick: () => onRemove?.(u) }, "×"),
        )
      : h(
          "span",
          { class: "chip" },
          u.uploading ? h("span", { class: "spinner" }) : "📄",
          h("span", {}, u.name),
          h("button", { type: "button", title: "移除", onclick: () => onRemove?.(u) }, "×"),
        ),
  );
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/**
 * 原地增量同步执行步骤折叠栏（.steps）：
 * - 步骤只会往后追加，已有 <li> 与展开状态不丢失；
 * - 进行中时摘要展示最新步骤首行并带 shimmer 扫光动画；
 * - 完成后展示「已完成 N 步」。
 */
export function syncStepsView(v, steps, { working = false, segment = false, open = false, onSummaryClick, onToggle } = {}) {
  const list = steps ?? [];
  if (list.length === 0) {
    v.steps = null;
    v.stepsText = null;
    v.stepsList = null;
    return null;
  }
  if (!v.steps) {
    v.stepsText = h("span", { class: "steps-text" });
    v.stepsList = h("ol", {});
    v.stepsFollow = true;
    v.stepsList.addEventListener("scroll", () => {
      const ol = v.stepsList;
      if (!ol || ol.scrollHeight <= ol.clientHeight + 1) {
        v.stepsFollow = true;
        return;
      }
      v.stepsFollow = ol.scrollHeight - ol.scrollTop - ol.clientHeight < 24;
    }, { passive: true });
    const summary = h("summary", {
      onclick: () => onSummaryClick?.(v.steps, summary),
    }, v.stepsText, h("span", { class: "chev" }, "›"));
    v.steps = h(
      "details",
      {
        class: "steps",
        open: !!open,
        ontoggle: (e) => {
          const el = e.currentTarget;
          if (el.open && v.stepsWorking) {
            v.stepsFollow = true;
            if (v.stepsList) v.stepsList.scrollTop = v.stepsList.scrollHeight;
          }
          onToggle?.(el.open, el, summary);
        },
      },
      summary,
      v.stepsList,
    );
  }
  v.stepsWorking = working;
  const toText = (s) => (typeof s === "string" ? s : String(s?.text ?? ""));
  const lastText = toText(list[list.length - 1]).split("\n")[0];
  setText(
    v.stepsText,
    working
      ? lastText || "执行中…"
      : `${segment ? "" : "已完成 "}${list.length} 步${segment ? "过程" : ""}`,
  );
  v.stepsText.classList.toggle("shimmer", working);
  const ol = v.stepsList;
  const prevCount = ol.childElementCount;
  if (prevCount > list.length) ol.replaceChildren();
  for (let i = ol.childElementCount; i < list.length; i++) {
    ol.append(h("li", {}, toText(list[i])));
  }
  if (ol.childElementCount > prevCount && v.steps.open && v.stepsFollow) {
    ol.scrollTop = ol.scrollHeight;
  }
  return v.steps;
}

/**
 * 原地同步「思考/回复中」状态指示器（汇合星星动画 + 实时计时 + 空白期「思考中…」）。
 */
export function syncThinkingView(v, { working = false, hasContent = false, startAt = 0, hint = "思考中…" } = {}) {
  if (!working) {
    v.thinking = null;
    v.hint = null;
    return null;
  }
  if (!v.thinking) {
    v.hint = h("span", { class: "shimmer" });
    v.thinking = h(
      "div",
      { class: "thinking" },
      starsLoader(),
      startAt ? h("span", { class: "ai-elapsed", "data-start": startAt }, liveDuration(serverNow() - startAt)) : null,
    );
  }
  const showHint = !hasContent;
  if (showHint) setText(v.hint, hint || "思考中…");
  if (showHint && !v.hint.isConnected) v.thinking.firstChild.after(v.hint);
  else if (!showHint) v.hint.remove();
  return v.thinking;
}

/** 按顺序放好子元素：不要的删掉，缺的插进去，已经在的不挪（挪动会让动画重播、滚动位置复位） */
export function placeChildren(parent, nodes) {
  const want = new Set(nodes.filter(Boolean));
  for (const c of [...parent.childNodes]) if (!want.has(c)) c.remove();
  let ref = parent.firstChild;
  for (const n of want) {
    if (n === ref) ref = ref.nextSibling;
    else parent.insertBefore(n, ref);
  }
}

/** 用户消息超过这个高度（约 10 行）就先收起来，像 ChatGPT；只多出一两行的不收 */
export const USER_CLAMP = 260;

/** 太长的用户消息收起来，下面放「展开显示」。先把高度都量完再统一改，只排版一次 */
export function clampUserBubbles(container, items, { onToggle } = {}) {
  const width = container?.clientWidth;
  if (!width) return;
  const measured = [];
  for (const it of items) {
    if (!it.bubble?.isConnected || it.clampWidth === width) continue;
    it.clampWidth = width;
    measured.push({ it, long: it.bubble.scrollHeight > USER_CLAMP + 60 });
  }
  for (const { it, long } of measured) {
    const bubble = it.bubble;
    if (!long) {
      bubble.classList.remove("clamped");
      it.clampButton?.remove();
      it.clampButton = null;
      continue;
    }
    if (it.clampButton) continue;
    bubble.classList.toggle("clamped", !it.clampExpanded);
    const btn = h(
      "button",
      {
        type: "button",
        class: "msg-more",
        onclick: () => {
          onToggle?.();
          const open = !bubble.classList.toggle("clamped");
          it.clampExpanded = open;
          btn.textContent = open ? "收起" : "展开显示";
          if (!open) btn.scrollIntoView({ block: "nearest" });
        },
      },
      it.clampExpanded ? "收起" : "展开显示",
    );
    it.clampButton = btn;
    bubble.after(btn);
  }
}
