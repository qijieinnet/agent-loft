import { h } from "./dom.js";
import { openImageViewer } from "./image-viewer.js";

// 相册只接收本地文件路径，沿用会话文件接口的授权、敏感路径检查；不接收远程地址或 HTML。
const MAX_ITEMS = 200;
const fileUrl = (key, path) => `/api/conversations/${encodeURIComponent(key)}/file?path=${encodeURIComponent(path)}`;
const localPath = (p) => typeof p === "string" && (/^[A-Za-z]:[\\/]/.test(p) || (p.startsWith("/") && !p.startsWith("//"))) && !/[\0\r\n]/.test(p);
const text = (v) => typeof v === "string" ? v : "";

function parseAlbum(source) {
  let spec;
  try { spec = JSON.parse(source); } catch { return "相册格式不完整或 JSON 有误"; }
  if (!spec || !Array.isArray(spec.items) || spec.items.length > MAX_ITEMS) return `相册需要 items 列表，每次最多 ${MAX_ITEMS} 张`;
  const items = [];
  for (const item of spec.items) {
    if (!item || !localPath(item.src) || (item.preview !== undefined && !localPath(item.preview))) return "相册图片需要使用已下载的本地绝对路径";
    items.push({ src: item.src, preview: item.preview || item.src, name: text(item.name) || `照片 ${items.length + 1}`, date: text(item.date), caption: text(item.caption) });
  }
  return { title: text(spec.title), items, total: Number.isSafeInteger(spec.total) && spec.total >= items.length ? spec.total : items.length };
}

/** 回复里的 ```album：流式输出先占位，块完整后再渲染；key 固定为这条消息所属的会话。 */
export function mountAlbums(root, key, final) {
  for (const code of root.querySelectorAll("pre > code.language-album")) {
    const pre = code.parentElement;
    if (!final) {
      pre.replaceWith(h("div", { class: "photo-album album-pending", role: "status" }, "正在整理相册…"));
      continue;
    }
    const spec = parseAlbum(code.textContent);
    if (typeof spec === "string") {
      pre.before(h("div", { class: "album-error", role: "status" }, spec));
      continue;
    }
    const gallery = spec.items.map((item) => ({
      src: fileUrl(key, item.preview), fallback: fileUrl(key, item.src),
      download: fileUrl(key, item.preview) + "&download=1", fallbackDownload: fileUrl(key, item.src) + "&download=1",
      title: item.name, detail: [item.date, item.caption].filter(Boolean).join(" · "),
    }));
    pre.replaceWith(renderAlbum(spec.title, gallery, spec.total));
  }
}

export function renderAlbum(title, gallery, total = gallery.length) {
  const box = h("section", { class: "photo-album", "aria-label": title || "照片" });
  if (!gallery.length) {
    box.append(h("span", { class: "album-empty" }, title ? `${title} · 没有照片` : "没有照片"));
    return box;
  }

  let index = 0;
  const layers = gallery.slice(0, 3).map((item) => {
    const img = h("img", { src: item.fallback || item.src, alt: "", loading: "lazy", decoding: "async", draggable: "false" });
    const layer = h("span", { class: "photo-print" }, img);
    img.onerror = () => {
      if (img.getAttribute("src") !== item.src) img.src = item.src;
      else layer.replaceChildren("图片无法加载");
    };
    return layer;
  });
  const quantity = total > gallery.length ? `已载入 ${gallery.length} / 共 ${total} 张` : `${gallery.length} 张照片`;
  const cover = h("button", {
    class: "photo-cover", type: "button", "aria-label": `打开${title || "相册"}，${quantity}`,
    onclick: () => openImageViewer(box, gallery[index].src, gallery[index].title, cover, {
      kind: "照片", gallery, start: index, onIndexChange: (i) => { index = i; },
    }),
  }, h("span", { class: "photo-pile", "aria-hidden": "true" }, layers),
    h("span", { class: "photo-legend" },
      title ? h("strong", {}, title) : null,
      h("span", { class: "photo-quantity" }, h("span", { class: "photo-stack-icon", "aria-hidden": "true" }), quantity)));
  box.append(cover);
  return box;
}
