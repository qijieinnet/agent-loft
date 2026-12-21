// 只有已登录且有其他机台的外层工作台才请求预缓存。只拦截顶层入口和明确带指纹的静态文件。
// 不缓存 API、用户会话、授权页或被嵌页面。完整保留入口响应的 CSP 和其他安全头。
const SHELL_CACHE = "loft-shell-v1";
const STATIC = /^\/v\/[a-f0-9]{12}\/(?:[\w-]+\/)?[\w.-]+\.(?:js|css)$/;
let updating;

async function shellPaths(page) {
  if (!page.ok || page.redirected || !page.headers.get("content-type")?.includes("text/html") ||
      !page.headers.get("content-security-policy")) return;
  const html = await page.clone().text();
  const token = /src="\/v\/([a-f0-9]{12})\/(?:dist\/)?app\.js"/.exec(html)?.[1];
  const manifest = /<meta name="loft-shell" content="([^"]+)"/.exec(html)?.[1]?.split(" ");
  const hasApp = manifest?.some(f => f === "app.js" || f === "dist/app.js");
  const hasCss = manifest?.some(f => f === "css/bundle.css" || f === "css/base.css");
  if (!token || !hasApp || !hasCss) return;
  const paths = new Set(manifest.map(file => "/v/" + token + "/" + file));
  if ([...paths].some(path => !STATIC.test(path))) return;
  return paths;
}

async function cacheShell() {
  const page = await fetch("/", { cache: "no-store", redirect: "error" });
  const paths = await shellPaths(page);
  if (!paths) return;
  const cache = await caches.open(SHELL_CACHE);
  const existing = await cache.keys();
  const missing = new Set(paths);
  for (const req of existing) missing.delete(new URL(req.url).pathname);
  // 整批成功后才替换入口。升级中断、反代登录页或部分资源 404 都保留上个可用版本。
  const jobs = missing.values();
  async function download() {
    for (const path of jobs) {
      const file = await fetch(path, { redirect: "error" });
      const mime = path.endsWith(".js") ? "javascript" : "text/css";
      if (!file.ok || !file.headers.get("content-type")?.includes(mime) ||
          !file.headers.get("cache-control")?.includes("immutable")) throw new Error("无效的静态资源");
      await cache.put(path, file);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(6, missing.size) }, download));
  } catch {
    // 有一个文件失败就停止领取后续任务，已完整下载的文件下次继续复用。
    missing.clear();
    return;
  }
  await cache.put("/", page);
  await Promise.all(existing.filter(req => {
    const { pathname } = new URL(req.url);
    return pathname !== "/" && !paths.has(pathname);
  }).map(req => cache.delete(req)));
}

self.addEventListener("message", event => {
  if (event.data?.type !== "cache-shell" || !event.source?.url || event.source.frameType === "nested") return;
  const source = new URL(event.source.url);
  if (source.origin !== self.location.origin || source.pathname !== "/") return;
  updating ??= cacheShell().catch(() => {}).finally(() => { updating = null; });
  event.waitUntil(updating.then(() => event.source.postMessage({ type: "shell-cache-checked" })));
});

async function serveShell(request, navigation) {
  const cached = await caches.match(navigation ? "/" : request, { cacheName: SHELL_CACHE }).catch(() => null);
  if (!cached) return fetch(request);
  // 手动刷新时优先取回新版本和 frame-src。入口离线时仍保留本地退路。
  if (navigation && (request.cache === "reload" || request.cache === "no-cache")) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const fresh = await fetch(request, { signal: controller.signal });
      if (await shellPaths(fresh)) return fresh;
    } catch {
      // 网络断开。
    } finally {
      clearTimeout(timer);
    }
  }
  return cached;
}

self.addEventListener("fetch", event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  const navigation = req.mode === "navigate" && req.destination === "document" &&
    url.pathname === "/" && [...url.searchParams.keys()].every(key => key === "srv");
  if (navigation || (!url.search && STATIC.test(url.pathname))) event.respondWith(serveShell(req, navigation));
});
