// agent 回复里提到的文件：路径变成能点的链接，点开在工作区面板或弹层里预览（图片 / PDF / 音视频 / 文本代码），其它的下载。
// 能不能看由服务端判断（只认回复里写过的路径、挡掉密钥之类的敏感文件，见 core/reply-files.ts）。
import { sourcePreview } from "./code-editor.js";
import { h, icon, starsLoader, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { renderMarkdown } from "../lib/markdown.js";
import { S } from "../state.js";
import { openImageViewer } from "../lib/image-viewer.js";
import { renderAlbum } from "../lib/albums.js";
import { setOpenUIConvKey } from "../lib/openui.js";
import { csvDelimiter, parseCsv } from "../lib/csv.js";
import { openWorkspaceFile } from "./workspace-entry.js";

const fileUrl = (key, p, extra = "") =>
  `/api/conversations/${encodeURIComponent(key)}/file?path=${encodeURIComponent(p)}${extra}`;
/** 网页（含 Codex visualize 画的图表）套好外壳、放进沙箱显示的地址 */
const htmlUrl = (key, p) => `/api/conversations/${encodeURIComponent(key)}/html?path=${encodeURIComponent(p)}`;

// ---------- 认路径 ----------

/** 末尾的行号：a.ts:12、a.ts:12:5、a.ts:12-20、a.ts#L12、a.ts#L12-L20 */
const LINE_SUFFIX = /(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)$/;

/** 不带目录的文件名只认这些常见的文档 / 媒体后缀（a.js、Vue.js 这种多半是在说技术名词，不认） */
const BARE_EXT = /\.(md|markdown|txt|pdf|png|jpe?g|gif|webp|svg|csv|tsv|xlsx?|docx?|pptx?|html?|zip|tgz|gz|mp4|mov|webm|mp3|m4a|wav|log)$/i;

/** 路径里不该有的字符（通配符、模板、管道…） */
const NOT_PATH = /[\s*?{}$<>|"'`]/;

function stripLine(p) {
  return p.replace(LINE_SUFFIX, "");
}

/** 行内代码里的字：像不像一个文件路径。像就返回去掉行号后的路径 */
function codePath(text) {
  const t = stripLine(text.trim());
  if (!t || t.length > 400 || NOT_PATH.test(t) || /^[a-z][\w+.-]*:\/\/(?!\/)/i.test(t)) return null;
  if (/^(?:file:\/\/)?(?:~|\.{1,2})?\//.test(t)) {
    if (t.startsWith("//")) return null;
    // 至少两级（/a/b），或者带后缀（/a.md）：单独一个 / 、/tmp 这种多半是在说目录
    const segs = t.replace(/^(?:file:\/\/)?(?:~|\.{1,2})?\//, "").split("/").filter(Boolean);
    return segs.length >= 2 || /\.[A-Za-z]\w{0,9}$/.test(t) ? t : null;
  }
  // 相对路径：a/b.ts 这种带目录、带后缀的
  if (/^[\p{L}\p{N}_.@+-]+(?:\/[\p{L}\p{N}_.@+-]+)+$/u.test(t) && /\.[A-Za-z]\w{0,9}$/.test(t)) return t;
  if (/^[\p{L}\p{N}_.@+-]+$/u.test(t) && BARE_EXT.test(t)) return t;
  return null;
}

/** 链接地址是不是本机文件（没有协议的、file://、绝对路径）。是就返回路径 */
function hrefPath(raw) {
  if (!raw || raw.startsWith("#") || raw.startsWith("//")) return null;
  if (/^[a-z][\w+.-]*:/i.test(raw) && !raw.startsWith("file://")) return null;
  let p = raw;
  // marked 会把地址里的中文、空格编码掉；服务端拿回复原文对，要还原成原样
  try {
    p = decodeURI(raw);
  } catch {
    // 编码坏了就按原样
  }
  return stripLine(p) || null;
}

/** 正文里的绝对路径（要带后缀，免得把「/ 斜杠」之类的当成路径） */
const TEXT_PATH = /(?<![\p{L}\p{N}_./~:-])(?:file:\/\/)?~?\/(?!\/)[^\s<>"'`()（）[\]{}，。；：！？、“”‘’「」|*]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?(?![\p{L}\p{N}_/-])/gu;

function fileLink(key, p, ...children) {
  return h(
    "a",
    {
      class: "file-link",
      href: fileUrl(key, p),
      target: "_blank",
      rel: "noopener",
      title: `${p}\n点击预览`,
      onclick: (e) => {
        // 新标签页打开（Ctrl / ⌘ / 中键）照浏览器的来
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        openReplyFile(key, p);
      },
    },
    ...children,
  );
}

function replyPhoto(img, key) {
  const raw = img.getAttribute("src");
  const path = hrefPath(raw);
  if (!path && !/^https?:\/\//i.test(raw)) return null;
  const src = path ? fileUrl(key, path) : raw;
  return { src, fallback: src, title: img.alt || path?.split(/[\\/]/).pop() || "图片",
    detail: "", download: path ? fileUrl(key, path, "&download=1") : undefined };
}

function groupReplyPhotos(box, key) {
  const images = box.querySelectorAll("img[src]");
  if (images.length < 2 || box.textContent.trim()) return;
  if (![...box.children].every((p) => p.tagName === "P" &&
    [...p.children].every((el) => el.matches("img[src], br")))) return;
  const gallery = [...images].map((img) => replyPhoto(img, key));
  if (gallery.every(Boolean)) box.replaceChildren(renderAlbum("", gallery));
}

/** patchMarkdown 的 enhance：把一块回复里的文件路径（链接、行内代码、正文里的绝对路径、图片）变成能点开的 */
export function linkReplyFiles(box, { convKey } = {}) {
  const key = convKey ?? S.current;
  if (!key) return;
  if (box.matches?.(".openui-host")) {
    setOpenUIConvKey(box, key);
    return;
  }
  for (const host of box.querySelectorAll(".openui-host")) setOpenUIConvKey(host, key);
  groupReplyPhotos(box, key);
  embedVisualizations(box, key);
  for (const a of box.querySelectorAll("a[href]")) {
    if (a.closest(".photo-album, .openui-host")) continue;
    const p = hrefPath(a.getAttribute("href"));
    if (!p) continue;
    a.replaceWith(fileLink(key, p, ...a.childNodes));
  }
  for (const code of box.querySelectorAll("code")) {
    if (code.closest("pre, a, .openui-host")) continue;
    const p = codePath(code.textContent);
    if (p) code.replaceWith(fileLink(key, p, code.cloneNode(true)));
  }
  for (const img of box.querySelectorAll("img[src]")) {
    if (img.closest(".photo-album, .diagram, .openui-host")) continue;
    const item = replyPhoto(img, key);
    if (!item) continue;
    const pic = h("img", { src: item.src, alt: item.title, loading: "lazy" });
    if (img.closest("a")) {
      img.replaceWith(pic);
      continue;
    }
    const link = h("a", {
      class: "file-link file-img", href: item.src, target: "_blank", rel: "noopener",
      onclick: (e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        openImageViewer(link.closest(".md") || document.body, item.src, item.title, link, { kind: "图片", download: item.download });
      },
    }, pic);
    pic.onerror = () => link.replaceChildren(item.title);
    img.replaceWith(link);
  }
  linkTextPaths(box, key);
}

function linkTextPaths(box, key) {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("pre, code, a, .photo-album, .openui-host") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue.includes("/")) nodes.push(n);
  for (const node of nodes) {
    const text = node.nodeValue;
    const parts = [];
    let last = 0;
    for (const m of text.matchAll(TEXT_PATH)) {
      parts.push(text.slice(last, m.index), fileLink(key, stripLine(m[0]), m[0]));
      last = m.index + m[0].length;
    }
    if (last === 0) continue;
    parts.push(text.slice(last));
    node.replaceWith(...parts.filter((x) => x !== ""));
  }
}

// ---------- Codex visualize 画的图表 ----------
//
// Codex 自带的 visualize 插件把图表写成 HTML 片段，回复里单独一行 visualize{"path":"…"} 标出放在哪
// （官方客户端照这个把图表嵌进对话）。这里一样嵌进来：服务端套好插件的外壳，放进沙箱 iframe

const VIZ_LINE = /^\s*(?:::)?visualize\s*(\{.*\})\s*$/s;

function vizSpec(text) {
  const m = VIZ_LINE.exec(text);
  if (!m) return null;
  try {
    const spec = JSON.parse(m[1]);
    return typeof spec?.path === "string" && spec.path ? spec : null;
  } catch {
    // 还在输出、JSON 还没写完：先当普通文字
    return null;
  }
}

function embedVisualizations(box, key) {
  for (const p of box.querySelectorAll("p")) {
    if (!p.textContent.includes("visualize")) continue;
    const whole = vizSpec(p.textContent);
    if (whole) {
      p.replaceWith(vizFrame(key, whole));
      continue;
    }
    // 和别的文字挤在同一段里（中间只隔了一个换行）
    for (const n of [...p.childNodes]) {
      const spec = n.nodeType === Node.TEXT_NODE ? vizSpec(n.nodeValue) : null;
      if (!spec) continue;
      if (n.previousSibling?.nodeName === "BR") n.previousSibling.remove();
      if (n.nextSibling?.nodeName === "BR") n.nextSibling.remove();
      n.replaceWith(vizFrame(key, spec));
    }
  }
}

function vizFrame(key, spec) {
  const page = htmlUrl(key, spec.path);
  const name = spec.title || spec.path.split("/").pop();
  const box = h("div", { class: `viz${spec.mode === "wide" ? " wide" : ""}` }, h("div", { class: "viz-loading" }, starsLoader()));
  // 先问一下能不能看：不能的话 iframe 里只会是一页报错
  void api(`${fileUrl(key, spec.path)}&stat=1`).then(
    () => {
      const frame = h("iframe", { class: "viz-frame", src: page, sandbox: "allow-scripts", referrerpolicy: "no-referrer", loading: "lazy", title: name });
      box.replaceChildren(
        frame,
        h(
          "div",
          { class: "viz-actions" },
          h("button", { class: "viz-btn", onclick: () => openReplyFile(key, spec.path, { enlarge: true }) }, "放大"),
          h("a", { class: "viz-btn", href: page, target: "_blank", rel: "noopener" }, "新标签页打开"),
        ),
      );
    },
    (err) => box.replaceChildren(h("div", { class: "viz-error" }, `图表显示不了：${err.message}`, h("div", { class: "viz-path" }, spec.path))),
  );
  return box;
}

// 沙箱里的页面报自己的高度（core/visualize.ts 加的脚本），iframe 跟着变高
addEventListener("message", (e) => {
  if (e.data?.type !== "aloft-html-size" || !Number.isFinite(e.data.height)) return;
  for (const frame of document.querySelectorAll("iframe.viz-frame")) {
    if (frame.contentWindow !== e.source) continue;
    // 有的页面按视口高度排版，iframe 一变高它也跟着变高：设个上限，别无限长下去
    const height = Math.min(Math.max(Math.ceil(e.data.height), 60), 1600);
    if (Math.abs(frame.offsetHeight - height) > 2) frame.style.height = `${height}px`;
  }
});

// ---------- 预览 ----------

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const VIDEO = /\.(mp4|m4v|webm|mov)$/i;
const AUDIO = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
const MARKDOWN = /\.(md|markdown)$/i;
const HTML = /\.html?$/i;
const CSV = /\.(csv|tsv)$/i;
/** 表格最多显示这么多行：几十万个单元格的 DOM 会把页面卡住 */
const CSV_MAX_ROWS = 2000;
/** 网页超过这么大就不显示了（和服务端 core/visualize.ts 的 HTML_MAX 一致） */
const HTML_MAX = 2 * 1024 * 1024;
/** 明摆着不是文本的：不去读内容，直接给下载 */
const BINARY = /\.(zip|gz|tgz|bz2|xz|7z|rar|tar|docx?|xlsx?|pptx?|key|numbers|pages|exe|dmg|iso|bin|so|dylib|o|class|jar|wasm|sqlite|db|woff2?|ttf|otf|psd|ai|sketch)$/i;
/** 文本最多读这么多来预览 */
const TEXT_MAX = 1024 * 1024;

/** 看后缀像不像能编辑的文本（图片里只有 SVG 是文本）。真正能不能编辑由服务端读了内容才知道 */
export function editableName(name) {
  if (/\.svg$/i.test(name)) return true;
  return !(IMAGE.test(name) || VIDEO.test(name) || AUDIO.test(name) || BINARY.test(name) || /\.pdf$/i.test(name));
}

export function fmtSize(n) {
  if (!Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

let latestOpen = 0;

/** 先确认实际文件和面板权限，再决定在哪打开。「放大」始终打开大图层。 */
export async function openReplyFile(key, p, { enlarge = false } = {}) {
  const url = fileUrl(key, p);
  const request = ++latestOpen;
  const isChannelView = S.view === "channel";
  const cwd = S.convs.get(key)?.cwd;
  const current = () =>
    request === latestOpen && (isChannelView ? S.view === "channel" : S.current === key && !S.view && S.convs.get(key)?.cwd === cwd);
  let info;
  try {
    info = await api(`${url}&stat=1`);
  } catch (err) {
    if (current()) toast(err.message);
    return;
  }
  if (!current()) return;
  if (!isChannelView && !enlarge && info.workspacePath && S.user?.files) {
    return openWorkspaceFile(info.workspacePath, current);
  }
  const body = h("div", { class: "fv-body" }, h("div", { class: "fv-loading" }, starsLoader("lg")));
  const title = h("div", { class: "fv-title" }, h("div", { class: "fv-name" }, info.name), h("div", { class: "fv-sub" }, [info.path, fmtSize(info.size)].filter(Boolean).join(" · ")));
  const actions = h("div", { class: "fv-actions" });
  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    close();
  };
  const overlay = h(
    "div",
    { class: "file-viewer", onclick: (e) => e.target === overlay && close() },
    h(
      "div",
      { class: "fv-panel" },
      h("div", { class: "fv-head" }, title, actions, h("button", { class: "icon-btn", title: "关闭", onclick: close }, icon("x"))),
      body,
    ),
  );
  document.body.append(overlay);
  document.addEventListener("keydown", onKey);

  await renderFileView({ info, url, page: htmlUrl(key, p), body, actions, alive: () => overlay.isConnected });
  if (!isChannelView && enlarge && info.workspacePath && S.user?.files && overlay.isConnected) {
    actions.prepend(h("button", { class: "btn ghost", onclick: () => {
      close();
      if (current()) void openWorkspaceFile(info.workspacePath, current);
    } }, "在工作区打开"));
  }
}

/**
 * 按类型把文件画进 body，操作按钮放进 actions。预览弹层和工作区面板共用。
 * url：文件地址（已经带着 ?path=）；page：网页放进沙箱显示的地址；alive：容器还在不在，异步读完时用
 */
export async function renderFileView({ info, url, page, body, actions, alive, hit }) {
  const download = h("a", { class: "btn", href: `${url}&download=1`, download: info.name }, "下载");
  const newTab = h("a", { class: "btn ghost", href: url, target: "_blank", rel: "noopener" }, "新标签页打开");
  const name = info.name;
  const media = IMAGE.test(name) || VIDEO.test(name) || AUDIO.test(name) || /\.pdf$/i.test(name);
  actions.replaceChildren(...(media ? [newTab, download] : [download]));

  if (hit) {
    const view = await textView(url, info, download, true, hit);
    if (alive()) body.replaceChildren(...view);
    return;
  }
  if (IMAGE.test(name)) {
    const img = h("img", { class: "fv-img", src: url, alt: name });
    img.onerror = () => body.replaceChildren(notPreviewable("图片打不开", download));
    return body.replaceChildren(img);
  }
  if (/\.pdf$/i.test(name)) return body.replaceChildren(h("iframe", { class: "fv-frame", src: url, title: name }));
  if (VIDEO.test(name)) return body.replaceChildren(h("video", { class: "fv-media", src: url, controls: true, playsinline: true, preload: "metadata" }));
  if (AUDIO.test(name)) return body.replaceChildren(h("audio", { class: "fv-audio", src: url, controls: true, preload: "metadata" }));
  if (BINARY.test(name)) return body.replaceChildren(notPreviewable("这种文件不能在网页里预览", download));
  if (info.size === 0) return body.replaceChildren(notPreviewable("空文件", null));

  let revision = 0;
  const showText = async (source = false) => {
    const current = ++revision;
    const view = await textView(url, info, download, source);
    if (current === revision && alive()) body.replaceChildren(...view);
  };
  // 网页：放进沙箱里显示出来，也能切到源码
  if (HTML.test(name) && info.size <= HTML_MAX) {
    const frame = h("iframe", { class: "fv-frame fv-html", src: page, sandbox: "allow-scripts", referrerpolicy: "no-referrer", title: name });
    const toggle = h(
      "button",
      {
        class: "btn ghost",
        onclick: () => {
          const toSource = toggle.textContent === "源码";
          toggle.textContent = toSource ? "预览" : "源码";
          if (toSource) void showText(true);
          else {
            revision++;
            body.replaceChildren(frame);
          }
        },
      },
      "源码",
    );
    actions.replaceChildren(toggle, h("a", { class: "btn ghost", href: page, target: "_blank", rel: "noopener" }, "新标签页打开"), download);
    return body.replaceChildren(frame);
  }
  // 表格：默认显示成表，也能切到源码
  if (CSV.test(name)) {
    let source = false;
    const toggle = h(
      "button",
      {
        class: "btn ghost",
        onclick: async () => {
          source = !source;
          toggle.textContent = source ? "表格" : "源码";
          await showText(source);
        },
      },
      "源码",
    );
    actions.prepend(toggle);
  }
  await showText();
}

/** 文字显示成预览：Markdown 渲染、CSV 画表。别的文件没有预览，返回 null。编辑时看没保存的内容也用这个 */
export function textPreview(name, text, { cut = false } = {}) {
  if (MARKDOWN.test(name)) return h("div", { class: "fv-doc" }, renderMarkdown(text));
  if (CSV.test(name)) return csvTable(name, text, cut);
  return null;
}

function csvTable(name, text, cut) {
  const { rows, more } = parseCsv(text, { delimiter: csvDelimiter(name, text), cut, maxRows: CSV_MAX_ROWS + 1 });
  if (!rows.length) return h("div", { class: "fv-empty" }, "表格是空的");
  const columns = Math.max(...rows.map((row) => row.length));
  const shown = rows.slice(1, CSV_MAX_ROWS + 1);
  const hasMore = more || rows.length > CSV_MAX_ROWS + 1;
  const cell = (tag, value) => {
    // 内容一律当文字，表格里的 HTML、公式都不执行
    const text = value ?? "";
    return h(tag, text.length > 40 ? { title: text } : {}, text);
  };
  const fillRow = (row) => Array.from({ length: columns }, (_, i) => row[i]);
  return h(
    "div",
    { class: "fv-csv" },
    hasMore ? h("div", { class: "fv-cut" }, `只显示前 ${shown.length} 行，完整内容请下载或看源码`) : null,
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, h("th", { class: "fv-csv-no" }, ""), fillRow(rows[0]).map((v) => cell("th", v)))),
      h(
        "tbody",
        {},
        shown.map((row, i) => h("tr", {}, h("td", { class: "fv-csv-no" }, i + 1), fillRow(row).map((v) => cell("td", v)))),
      ),
    ),
  );
}

/** 当文本显示：太大只读开头，有 NUL 字节的是二进制。返回要放进 body 的节点 */
async function textView(url, info, download, source = false, hit) {
  let buf;
  try {
    const res = await fetch(url, { credentials: "same-origin", headers: info.size > TEXT_MAX ? { Range: `bytes=0-${TEXT_MAX - 1}` } : {} });
    if (!res.ok) throw new Error(`读取失败（${res.status}）`);
    buf = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    return [notPreviewable(err.message, download)];
  }
  if (buf.subarray(0, 8192).includes(0)) return [notPreviewable("这个文件不是文本，不能在网页里预览", download)];
  const text = new TextDecoder("utf-8").decode(buf);
  const truncated = info.size > buf.length;
  const cut = truncated ? h("div", { class: "fv-cut" }, `文件有 ${fmtSize(info.size)}，这里只显示前 ${fmtSize(buf.length)}，完整内容请下载`) : null;
  const view = (source ? null : textPreview(info.name, text, { cut: truncated })) ?? sourcePreview(text, info.name, hit);
  return cut ? [cut, view] : [view];
}

function notPreviewable(message, download) {
  return h("div", { class: "fv-empty" }, h("div", {}, message), download ? download.cloneNode(true) : null);
}
