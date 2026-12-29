// 方案 A+ 核心纯逻辑：单一目录源（如新加坡主服）→ 本机桌面端自动本地置换。
// 零 Electron / DOM 依赖，便于 100% 单元测试与离线缓存持久化。

const VALID_ID = /^[\w-]{1,40}$/;

function normalizeOrigin(raw) {
  try {
    const u = new URL(String(raw ?? "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * 规范化来自中心服 `/api/servers/directory` 或 `/api/bootstrap` 的目录载荷。
 * @param {any} raw
 * @param {{ hubName?: string, hubIcon?: string }} [fallback]
 * @returns {{ self: { id: "home", name: string, icon: string, instanceId?: string }, list: { id: string, name: string, icon: string, url: string }[] } | null}
 */
export function normalizeDirectoryPayload(raw, fallback = {}) {
  if (!raw || typeof raw !== "object") return null;
  const selfRaw = raw.self && typeof raw.self === "object" ? raw.self : null;
  const listRaw = Array.isArray(raw.list) ? raw.list : null;
  if (!selfRaw && !listRaw) return null;

  const self = {
    id: "home",
    name: String(selfRaw?.name ?? fallback.hubName ?? "").trim() || "中心服",
    icon: String(selfRaw?.icon ?? fallback.hubIcon ?? "").trim(),
    ...(typeof selfRaw?.instanceId === "string" && selfRaw.instanceId ? { instanceId: selfRaw.instanceId } : {}),
  };

  const seenId = new Set(["home", "all"]);
  const seenUrl = new Set();
  const list = [];
  for (const item of listRaw ?? []) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id ?? "").trim();
    const url = normalizeOrigin(item.url);
    if (!VALID_ID.test(id) || seenId.has(id) || !url || seenUrl.has(url)) continue;
    seenId.add(id);
    seenUrl.add(url);
    list.push({
      id,
      name: String(item.name ?? "").trim() || new URL(url).hostname,
      icon: String(item.icon ?? "").trim(),
      url,
    });
  }
  return { self, list };
}

const GENERIC_LOCAL_NAMES = new Set(["本机", "localhost", "local", "this", "home"]);

/**
 * 确定中心目录中哪一条对应当前本机服务端：
 * 优先级：用户明确指定 > 进程自证探针 (self-probe) > instanceId 精确匹配 > URL 相同 > 非通用名称唯一同名匹配。
 * 注意：manualLocalMatchId === "__none__" 表示用户明确声明「本机不在目录里」，此时不再自动匹配。
 *
 * @param {{
 *   directory?: { list?: { id: string, name?: string, url: string, instanceId?: string }[] } | null,
 *   localServer?: { name?: string, url: string } | null,
 *   localInstanceId?: string | null,
 *   probedMatchId?: string | null,
 *   manualLocalMatchId?: string | null,
 * }} args
 * @returns {{ id: string | null, source: "manual" | "none-manual" | "probe" | "instance" | "url" | "name" | null }}
 */
export function resolveLocalMatch({ directory, localServer, localInstanceId, probedMatchId, manualLocalMatchId } = {}) {
  const list = Array.isArray(directory?.list) ? directory.list : [];
  if (manualLocalMatchId === "__none__") return { id: null, source: "none-manual" };
  if (manualLocalMatchId && list.some((s) => s.id === manualLocalMatchId)) {
    return { id: manualLocalMatchId, source: "manual" };
  }
  if (probedMatchId && list.some((s) => s.id === probedMatchId)) {
    return { id: probedMatchId, source: "probe" };
  }
  if (localInstanceId) {
    const byInstance = list.find((s) => s.instanceId && s.instanceId === localInstanceId);
    if (byInstance) return { id: byInstance.id, source: "instance" };
  }
  if (localServer?.url) {
    const localOrigin = normalizeOrigin(localServer.url);
    const byUrl = localOrigin && list.find((s) => normalizeOrigin(s.url) === localOrigin);
    if (byUrl) return { id: byUrl.id, source: "url" };
  }
  const localName = String(localServer?.name ?? "").trim().toLowerCase();
  if (localName && !GENERIC_LOCAL_NAMES.has(localName)) {
    const matches = list.filter((s) => String(s.name ?? "").trim().toLowerCase() === localName);
    if (matches.length === 1) return { id: matches[0].id, source: "name" };
  }
  return { id: null, source: null };
}

/**
 * 将中心服目录转置为本机桌面端外壳所需的 ShellInfo：
 * - `self`：始终是本机（id: "home"），若在中心目录中匹配到了本机条目，沿用中心目录中的名称与图标以保持视觉一致；
 * - `list`：首位放入中心服本身（稳定 id `hub_<hubId>`），其后依次放入目录中除本机和中心服外的全部其余服务器。
 * - 即使首次尚未拉回目录缓存（directory == null），也始终先包含中心服本身，确保用户可在窗口内直接点进去登录。
 *
 * @param {{
 *   localServer: { id: string, name: string, icon?: string, url: string },
 *   hubServer: { id: string, name: string, icon?: string, url: string },
 *   directory?: { self?: { name?: string, icon?: string }, list?: { id: string, name: string, icon?: string, url: string }[] } | null,
 *   localMatchId?: string | null,
 * }} args
 * @returns {{ self: { id: "home", name: string, icon: string }, list: { id: string, name: string, icon: string, url: string }[] } | null}
 */
export function transposeDirectory({ localServer, hubServer, directory, localMatchId } = {}) {
  if (!localServer || !hubServer) return null;
  const localOrigin = normalizeOrigin(localServer.url);
  const hubOrigin = normalizeOrigin(hubServer.url);
  if (!localOrigin || !hubOrigin || localOrigin === hubOrigin) return null;

  const rawList = Array.isArray(directory?.list) ? directory.list : [];
  const matched = localMatchId ? rawList.find((s) => s.id === localMatchId) : null;

  const self = {
    id: "home",
    name: String(matched?.name || localServer.name || "本机").trim(),
    icon: String(matched?.icon ?? localServer.icon ?? "").trim(),
  };

  const hubEntryId = `hub_${String(hubServer.id).replace(/[^\w-]/g, "").slice(0, 32) || "main"}`;
  const hubEntry = {
    id: hubEntryId,
    name: String(directory?.self?.name || hubServer.name || new URL(hubOrigin).hostname).trim(),
    icon: String(directory?.self?.icon ?? hubServer.icon ?? "").trim(),
    url: hubOrigin,
  };

  const list = [hubEntry];
  const seenUrls = new Set([localOrigin, hubOrigin]);
  const seenIds = new Set(["home", "all", hubEntryId]);

  for (const item of rawList) {
    if (!item || item.id === localMatchId) continue;
    const origin = normalizeOrigin(item.url);
    if (!origin || seenUrls.has(origin)) continue;
    let id = String(item.id ?? "").trim();
    if (!VALID_ID.test(id) || seenIds.has(id)) continue;
    seenUrls.add(origin);
    seenIds.add(id);
    list.push({
      id,
      name: String(item.name ?? "").trim() || new URL(origin).hostname,
      icon: String(item.icon ?? "").trim(),
      url: origin,
    });
  }

  return { self, list };
}

/**
 * 合并同步目录与本机服务端自配目录（同步目录优先，以 URL 与 ID 去重）。
 */
export function mergeShellDirectories(synced, base) {
  if (!synced?.list?.length) return base ?? null;
  if (!base?.list?.length) return synced;

  const list = [...synced.list];
  const seenUrls = new Set(list.map((s) => normalizeOrigin(s.url)).filter(Boolean));
  const seenIds = new Set(["home", "all", ...list.map((s) => s.id)]);

  for (const item of base.list) {
    const origin = normalizeOrigin(item.url);
    if (!origin || seenUrls.has(origin) || seenIds.has(item.id)) continue;
    seenUrls.add(origin);
    seenIds.add(item.id);
    list.push({ id: item.id, name: item.name, icon: item.icon ?? "", url: origin });
  }
  return { self: synced.self, list };
}

/**
 * 组合桌面端需要监控的完整服务器清单（主入口 + 自动从主入口同步的远端服务器）：
 * - 首位始终是当前主入口（source: "primary"）；
 * - 随后按顺序合并主入口自身 `/api/servers/directory` 与（若启用方案 A+）中心转置目录中的远端服务器（source: "directory"）；
 * - 按 URL 去重；若旧持久化列表 `storedServers` 里已有同 URL 的配置，复用其 id 与凭证字段，保留老用户勾选与证书信任。
 *
 * @param {{
 *   primary: { id: string, name: string, icon?: string, url: string, certFingerprint?: string, authDomains?: string[], serviceToken?: { clientId: string, secret: string } } | null,
 *   primaryDirectory?: { self?: { name?: string, icon?: string }, list?: { id: string, name: string, icon?: string, url: string }[] } | null,
 *   syncedDirectory?: { self?: { name?: string, icon?: string }, list?: { id: string, name: string, icon?: string, url: string }[] } | null,
 *   storedServers?: { id: string, name: string, icon?: string, url: string, certFingerprint?: string, authDomains?: string[], serviceToken?: { clientId: string, secret: string } }[],
 *   hubServer?: { id: string, name: string, icon?: string, url: string, certFingerprint?: string, authDomains?: string[], serviceToken?: { clientId: string, secret: string } } | null,
 * }} args
 */
export function buildMonitoredServers({ primary, primaryDirectory = null, syncedDirectory = null, storedServers = [], hubServer = null } = {}) {
  if (!primary) return [];
  const primaryOrigin = normalizeOrigin(primary.url);
  if (!primaryOrigin) return [];

  const storedByUrl = new Map();
  for (const s of storedServers) {
    const o = normalizeOrigin(s?.url);
    if (o && !storedByUrl.has(o)) storedByUrl.set(o, s);
  }

  const out = [
    {
      ...primary,
      url: primaryOrigin,
      source: "primary",
      isPrimary: true,
      remoteId: null,
    },
  ];
  const seenUrls = new Set([primaryOrigin]);
  const seenIds = new Set([primary.id]);

  const appendRemote = (item, fallbackSource = "directory") => {
    const origin = normalizeOrigin(item?.url);
    if (!origin || seenUrls.has(origin)) return;
    seenUrls.add(origin);
    const stored = storedByUrl.get(origin);
    const remoteId = typeof item?.id === "string" && VALID_ID.test(item.id) ? item.id : null;
    let id = stored?.id ?? (remoteId ? `dir_${remoteId}` : `dir_${out.length}`);
    if (seenIds.has(id)) {
      let n = 2;
      while (seenIds.has(`${id}_${n}`)) n++;
      id = `${id}_${n}`;
    }
    seenIds.add(id);
    out.push({
      id,
      name: String(item?.name || stored?.name || new URL(origin).hostname).trim(),
      icon: String(item?.icon ?? stored?.icon ?? "").trim() || undefined,
      url: origin,
      ...(stored?.certFingerprint ? { certFingerprint: stored.certFingerprint } : {}),
      ...(stored?.authDomains?.length ? { authDomains: stored.authDomains } : {}),
      ...(stored?.serviceToken ? { serviceToken: stored.serviceToken } : {}),
      source: fallbackSource,
      isPrimary: false,
      remoteId,
    });
  };

  // 方案 A+ 同步目录优先，其次主入口自身的服务器目录
  for (const item of syncedDirectory?.list ?? []) appendRemote(item, "directory");
  for (const item of primaryDirectory?.list ?? []) appendRemote(item, "directory");

  // 若启用了中心目录源但尚未拉回列表，仍保证中心服可见，方便登录/查看状态
  if (hubServer && hubServer.id !== primary.id) {
    appendRemote(
      { id: hubServer.id, name: hubServer.name, icon: hubServer.icon, url: hubServer.url },
      "hub",
    );
  }

  return out;
}
