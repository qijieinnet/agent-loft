// 前端静态资源的版本前缀：/v/<指纹>/app.js（生产构建就绪时自动指向 /v/<指纹>/dist/app.js 与 /v/<指纹>/css/bundle.css）。
//
// - 生产环境：28 个独立 CSS 在服务端按 index.html 原顺序内存合并为单份 /v/<指纹>/css/bundle.css（Brotli + immutable）；
//   核心 JS 由 esbuild 打包为 dist/app.js + 按需懒加载块，并注入 <link rel="modulepreload"> 压平依赖瀑布。
// - 开发环境：若本地修改了 web/ 下的 JS 源码而未重跑 build:web，sourceHash 校验不匹配时自动回退到原始非打包 ESM，
//   改完刷新即生效，零构建心智负担。
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const VERSIONED = /^\/v\/([0-9a-f]{12})(\/.*)$/;
const CSS_LINK_RE = /<link\s+rel="stylesheet"\s+href="\/(css\/[\w-]+\.css)"\s*\/?>/g;

export type WebBundleInfo = {
  entry: string;
  preloads: string[];
  chunks: string[];
};

/** /v/<指纹>/xxx → 指纹和真正的路径；不是这个形式就 undefined */
export function parseVersioned(pathname: string): { token: string; pathname: string } | undefined {
  const m = VERSIONED.exec(pathname);
  return m ? { token: m[1]!, pathname: m[2]! } : undefined;
}

/** 按 index.html 声明的原始顺序提取所有 /css/*.css 相对路径 */
export function extractIndexCssFiles(html: string): string[] {
  const list: string[] = [];
  for (const m of html.matchAll(CSS_LINK_RE)) {
    if (m[1]) list.push(m[1]);
  }
  return list;
}

/** 按 index.html 顺序合并所有 /css/*.css 为单份 CSS，保持层叠顺序 100% 不变 */
export async function buildCssBundle(webRoot: string, indexHtml: string): Promise<string> {
  const files = extractIndexCssFiles(indexHtml);
  const parts = await Promise.all(
    files.map((rel) => fs.readFile(path.join(webRoot, rel), "utf8")),
  );
  return parts.join("\n");
}

/**
 * 页面里的样式和入口脚本写成带指纹的地址。图标、manifest、sw.js 地址要稳定，不动。
 * 传入 opts.bundleCss / opts.bundleEntry 时自动替换为合并后的单份 CSS 与打包入口，并注入 modulepreload。
 */
export function stampIndex(
  html: string,
  token: string,
  assets: string[] = [],
  opts: { bundleCss?: boolean; bundleEntry?: string; preloads?: string[] } = {},
): string {
  if (opts.bundleCss) {
    let inserted = false;
    html = html.replace(CSS_LINK_RE, () => {
      if (inserted) return "";
      inserted = true;
      return `<link rel="stylesheet" href="/v/${token}/css/bundle.css" />`;
    });
  }
  if (opts.bundleEntry) {
    html = html.replace(
      /<script\s+type="module"\s+src="\/app\.js"\s*><\/script>/,
      `<script type="module" src="/v/${token}/${opts.bundleEntry}"></script>`,
    );
  }
  const headInject: string[] = [];
  for (const rel of opts.preloads ?? []) {
    headInject.push(`<link rel="modulepreload" href="/v/${token}/${rel}" />`);
  }
  if (assets.length) {
    headInject.push(`<meta name="loft-shell" content="${assets.join(" ")}" />`);
  }
  if (headInject.length) {
    html = html.replace("</head>", `${headInject.join("")}</head>`);
  }
  return html.replace(/\b(href|src)="\/(css\/|vendor\/|app\.js)/g, `$1="/v/${token}/$2`);
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? listFiles(full) : Promise.resolve(e.isFile() ? [full] : []);
    }),
  );
  return nested.flat();
}

function isWebJsSource(rel: string): boolean {
  return /^(?:(?:lib|views|settings)\/[\w-]+\.js|(?:app|state)\.js)$/.test(rel) && !rel.endsWith("-worker.js");
}

async function computeJsSourceHash(webRoot: string, relFiles: string[]): Promise<string> {
  const sources = relFiles.filter(isWebJsSource).sort();
  const hash = createHash("sha256");
  for (const rel of sources) {
    const content = await fs.readFile(path.join(webRoot, rel));
    hash.update(rel).update("\0").update(content).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** 校验 web/dist/manifest.json 是否存在且与当前 web/ 源码完全一致；不一致时返回 null（自动降级回原始 ESM） */
async function resolveFreshBundle(webRoot: string, relFiles: string[]): Promise<WebBundleInfo | null> {
  const manifestPath = path.join(webRoot, "dist", "manifest.json");
  let raw: { sourceHash?: string; entry?: string; preloads?: string[]; chunks?: string[] };
  try {
    raw = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch {
    return null;
  }
  if (!raw?.sourceHash || !raw.entry || !Array.isArray(raw.chunks)) return null;
  const currentHash = await computeJsSourceHash(webRoot, relFiles);
  if (raw.sourceHash !== currentHash) return null;
  return {
    entry: raw.entry,
    preloads: Array.isArray(raw.preloads) ? raw.preloads : [],
    chunks: raw.chunks,
  };
}

/**
 * 指纹：程序版本 + 前端目录和 extra 里每个文件的路径、大小、修改时间。
 * 只 stat 不读内容，打开页面时算一次也不费事；开发时改了前端文件，不重启、刷新就能拿到新的。
 */
export async function webAssets(version: string, webRoot: string, extra: string[]) {
  const web = await listFiles(webRoot);
  const files = [...web, ...extra].sort();
  const stats = await Promise.all(
    files.map(async (file) => {
      const stat = await fs.stat(file).catch(() => null);
      return stat ? `${file}:${stat.size}:${stat.mtimeMs}` : `${file}:-`;
    }),
  );
  const token = createHash("sha256").update(version).update("\0").update(stats.join("\0")).digest("hex").slice(0, 12);
  const relFiles = web.map((file) => path.relative(webRoot, file).split(path.sep).join("/"));
  const bundle = await resolveFreshBundle(webRoot, relFiles);

  // 离线壳预缓存清单：打包就绪时只列单份 CSS + 打包入口与首屏静态块 + 核心 vendor，请求数从 ~100 骤降到 ~8
  const assets = bundle
    ? [...new Set([bundle.entry, ...bundle.preloads, "css/bundle.css", "vendor/marked.js", "vendor/purify.js", "vendor/hljs.js", "vendor/hljs-light.css", "vendor/hljs-dark.css"])]
    : [
        ...relFiles.filter((file) => /^(?:(?:lib|views|settings)\/[\w-]+\.js|(?:app|state)\.js)$/.test(file) && !file.endsWith("-worker.js")),
        "css/bundle.css",
        "vendor/marked.js",
        "vendor/purify.js",
        "vendor/hljs.js",
        "vendor/hljs-light.css",
        "vendor/hljs-dark.css",
      ];
  return { token, assets: assets.sort(), bundle };
}

export async function assetToken(version: string, webRoot: string, extra: string[]): Promise<string> {
  return (await webAssets(version, webRoot, extra)).token;
}
