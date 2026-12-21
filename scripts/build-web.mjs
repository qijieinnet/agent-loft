// 将前端工作台 JS 按入口 + 按需懒加载块打包到 web/dist/（esbuild splitting ESM）：
// - 入口位于 web/dist/app.js（与 web/lib/、web/views/ 同为一级子目录，所有 ../vendor/、../vendor-built/、
//   ../workbuddy.png 等 import.meta.url 相对路径自动保持一致，无需任何路径改写）；
// - 同步生成 web/dist/manifest.json 记录源码哈希；开发时若直接改了 web/ 源码而未重新构建，
//   服务端会自动检测到哈希变化并无缝回退到原始非打包 ESM，兼顾零构建开发体验与生产极致加载速度。
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const webRoot = path.join(root, "web");
const distDir = path.join(webRoot, "dist");

async function listJsSources(dir, base = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (e.isDirectory()) {
      if (rel === "dist" || rel === "vendor" || rel === "vendor-built") continue;
      out.push(...(await listJsSources(full, base)));
    } else if (e.isFile() && /^(?:(?:lib|views|settings)\/[\w-]+\.js|(?:app|state)\.js)$/.test(rel) && !rel.endsWith("-worker.js")) {
      out.push(rel);
    }
  }
  return out.sort();
}

export async function computeWebSourceHash(targetWebRoot = webRoot) {
  const files = await listJsSources(targetWebRoot);
  const hash = createHash("sha256");
  for (const rel of files) {
    const content = await fs.readFile(path.join(targetWebRoot, rel));
    hash.update(rel).update("\0").update(content).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

await fs.rm(distDir, { recursive: true, force: true });
await fs.mkdir(distDir, { recursive: true });

const sourceHash = await computeWebSourceHash(webRoot);
const result = await build({
  entryPoints: [path.join(webRoot, "app.js")],
  outdir: distDir,
  bundle: true,
  splitting: true,
  minify: true,
  format: "esm",
  target: "es2020",
  chunkNames: "chunk-[hash]",
  legalComments: "none",
  external: ["../vendor/*", "../vendor-built/*", "./vendor/*", "./vendor-built/*"],
  metafile: true,
  logLevel: "info",
});

const outputs = result.metafile?.outputs ?? {};
const entryKey = Object.keys(outputs).find((k) => k.endsWith("/app.js") || k === "web/dist/app.js");
const entryMeta = entryKey ? outputs[entryKey] : null;
const relFromWeb = (p) => path.relative(webRoot, path.resolve(root, p)).split(path.sep).join("/");

const preloads = [];
const visited = new Set();
function collectStaticImports(outputKey) {
  if (!outputKey || visited.has(outputKey)) return;
  visited.add(outputKey);
  const meta = outputs[outputKey];
  for (const imp of meta?.imports ?? []) {
    if (imp.kind !== "import-statement") continue;
    const target = imp.external
      ? imp.path.replace(/^\.\.\//, "")
      : relFromWeb(imp.path);
    if (/^(?:dist|vendor)\/[\w.-]+\.js$/.test(target) && !preloads.includes(target)) {
      preloads.push(target);
    }
    if (!imp.external) collectStaticImports(imp.path);
  }
}
collectStaticImports(entryKey);

const chunks = Object.keys(outputs)
  .map(relFromWeb)
  .filter((f) => /^dist\/[\w.-]+\.js$/.test(f))
  .sort();

const manifest = {
  sourceHash,
  entry: "dist/app.js",
  preloads: preloads.sort(),
  chunks,
};

await fs.writeFile(path.join(distDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`Built web bundle: entry=${manifest.entry}, chunks=${chunks.length}, preloads=${preloads.length}, hash=${sourceHash}`);
