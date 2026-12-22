// 只保存用户有权看到的机台目录。登录态、推送密钥和 bootstrap 的其他字段不落盘。
// localStorage 中的账号标记同步失效，即使 IndexedDB 清理失败也不再读取上一个账号的目录。
const OWNER = "aim.shell.owner";
const STORE = "directory";
const CACHE = "loft-shell-v1";
export const LAST = "aim.server";
export const LAST_STAGE = "aim.server.stage";

function directory(info) {
  if (info?.self?.id !== "home" || !Array.isArray(info.list) || !info.list.length || info.list.length > 12) return null;
  const label = ({ id, name, icon }) => ({ id, name: String(name), icon: String(icon ?? "") });
  const list = [];
  const ids = new Set(["home"]);
  const urls = new Set([location.origin]);
  for (const server of info.list) {
    const { id, url } = server;
    if (typeof id !== "string" || !/^[\w-]{1,40}$/.test(id) || ids.has(id) || urls.has(url) ||
        !/^https?:\/\//.test(url) || new URL(url).origin !== url) return null;
    ids.add(id);
    urls.add(url);
    list.push({ ...label(server), url });
  }
  return { self: label(info.self), list };
}

function transact(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("agent-loft-shell", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("等待其他页面关闭数据库"));
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction(STORE, mode);
        const request = action(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export function cachedOwner() {
  return localStorage.getItem(OWNER);
}

export async function readDirectory() {
  try {
    const owner = cachedOwner();
    if (!owner) return null;
    const record = await transact("readonly", store => store.get("active"));
    if (record?.owner === owner && cachedOwner() === owner) return directory(record.info);
  } catch {
    // 存储不可用、版本不兼容或内容损坏时，继续正常联网启动。
  }
  return null;
}

/** 只有目录、可启动的完整快照和当前页面的控制器都在时，才提示可离线切换。 */
export async function offlineReady() {
  try {
    if (!navigator.serviceWorker?.controller) return false;
    const [info, cache] = await Promise.all([readDirectory(), caches.open(CACHE)]);
    if (!info) return false;
    const page = await cache.match("/");
    if (!page) return false;
    // 目录更新和资源更新各自异步完成。只有快照允许嵌入当前列表，且所有启动资源仍在，才算就绪。
    const policy = page.headers.get("content-security-policy");
    const origins = policy?.match(/(?:^|;)\s*frame-src\s+([^;]+)/)?.[1].split(/\s+/);
    if (!origins || info.list.some(s => !origins.includes(s.url))) return false;
    const doc = new DOMParser().parseFromString(await page.text(), "text/html");
    const base = doc.querySelector('script[type="module"][src]')?.getAttribute("src")?.match(/^(\/v\/[a-f0-9]{12}\/)(?:dist\/)?app\.js$/)?.[1];
    const files = doc.querySelector('meta[name="loft-shell"]')?.content.split(" ");
    if (!base || !files?.some(file => file === "app.js" || file === "dist/app.js")) return false;
    const saved = new Set((await cache.keys()).map(req => new URL(req.url).pathname));
    return files.every(file => saved.has(base + file));
  } catch {
    return false;
  }
}

export function clearDirectory() {
  if (!cachedOwner()) return Promise.resolve();
  localStorage.removeItem(OWNER);
  localStorage.removeItem(LAST);
  localStorage.removeItem(LAST_STAGE);
  void window.caches?.delete(CACHE).catch(() => {});
  return transact("readwrite", store => store.delete("active")).catch(() => {});
}

// 从只处理推送的旧 Worker 升级时，ready 可能先返回旧实例。
navigator.serviceWorker?.addEventListener("controllerchange", () => {
  if (window.parent === window && cachedOwner()) {
    navigator.serviceWorker.controller?.postMessage({ type: "cache-shell" });
  }
});

export function saveDirectory(owner, info) {
  if (!owner || !info?.list?.length) return clearDirectory();
  try {
    const safe = directory(info);
    if (!safe) return clearDirectory();
    localStorage.setItem(OWNER, owner);
    void transact("readwrite", store => store.put({ owner, info: safe }, "active")).then(() => {
      document.dispatchEvent(new Event("aim:shell-cache"));
    }).catch(() => {
      if (cachedOwner() === owner) localStorage.removeItem(OWNER);
    });
    if (navigator.standalone || matchMedia("(display-mode: standalone)").matches) {
      void navigator.storage?.persist?.().catch(() => {});
    }
    void navigator.serviceWorker?.ready.then(reg => {
      if (cachedOwner() === owner) reg.active?.postMessage({ type: "cache-shell" });
    }).catch(() => {});
  } catch {
    // 缓存写入失败不影响当前工作台。
  }
}
