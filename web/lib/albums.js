import { h } from "./dom.js";
import { openImageViewer } from "./image-viewer.js";

/** 多图附件与连续 Markdown 图片共用的堆叠封面与全屏预览入口。 */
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
