// 每个用户的界面偏好，跟着账号走（换手机、换浏览器、桌面端都一样）。
// 包括定时任务时区、侧栏菜单和项目分组顺序。
import path from "node:path";
import { dataDir, readJson, writeJsonAtomic } from "../home.js";

export type SidebarNavItem = { id: string; visible: boolean };
const NAV_IDS = ["new", "search", "tasks", "library", "memos", "remote", "settings"];
export type MemoSourcePrefs = { stars: string[]; recent: string[] };
type Prefs = { taskTimeZone?: string; dirOrder?: string[]; botItemOrder?: string[]; sidebarNav?: SidebarNavItem[]; expertOrder?: string[]; memoPrefs?: Record<string, MemoSourcePrefs> };

const prefsPath = path.join(dataDir, "ui-prefs.json");
let cache: Record<string, Prefs> | null = null;

function load(): Record<string, Prefs> {
  if (!cache) {
    const raw = readJson<unknown>(prefsPath, {});
    cache = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, Prefs>) : {};
  }
  return cache;
}

function save(): void {
  writeJsonAtomic(prefsPath, cache ?? {});
}

export function storedTaskTimeZone(userId: string): string | undefined {
  return load()[userId]?.taskTimeZone;
}

export function saveTaskTimeZone(userId: string, tz: string): void {
  const all = load();
  all[userId] = { ...all[userId], taskTimeZone: tz };
  save();
}

const MAX_DIRS = 2000;

function cleanDirs(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((d): d is string => typeof d === "string" && d.length > 0 && d.length < 4096))].slice(0, MAX_DIRS);
}

/** 分组顺序：项目用目录路径，飞书用 feishu:<机器人 id>。沿用旧字段，兼容已有项目排序。 */
export function getDirOrder(userId: string): string[] | undefined {
  return load()[userId]?.dirOrder;
}

/** 整份换掉（拖拽、置顶、按活跃重排） */
export function setDirOrder(userId: string, order: unknown): string[] {
  const all = load();
  const dirOrder = cleanDirs(order);
  all[userId] = { ...all[userId], dirOrder };
  save();
  return dirOrder;
}

/** 新分组接在最后。只追加没有的，不动已有的名次 —— 别的设备同时在拖也不会被盖掉 */
export function appendDirOrder(userId: string, dirs: unknown): string[] {
  const all = load();
  const cur = all[userId]?.dirOrder ?? [];
  const add = cleanDirs(dirs).filter((d) => !cur.includes(d));
  if (add.length === 0 && all[userId]?.dirOrder) return cur;
  // Bot 和「最近」首次出现时沿用侧栏默认位置；已有位置时保留用户排序。
  const top = ["bots", "recent"].filter((id) => add.includes(id));
  const dirOrder = [...top, ...cur, ...add.filter((id) => !top.includes(id))].slice(0, MAX_DIRS);
  all[userId] = { ...all[userId], dirOrder };
  save();
  return dirOrder;
}

/** Bot 和群组的侧栏混排顺序，仅影响当前账号。 */
export function getBotItemOrder(userId: string): string[] {
  return load()[userId]?.botItemOrder ?? [];
}

export function setBotItemOrder(userId: string, order: string[]): string[] {
  const all = load();
  const botItemOrder = [...new Set(order)];
  all[userId] = { ...all[userId], botItemOrder };
  save();
  return botItemOrder;
}

/** 新菜单接在最后；老配置首次引入「新建」时默认置顶，未配置过的菜单沿用默认显示方式。 */
function cleanSidebarNav(value: unknown): SidebarNavItem[] {
  const items: SidebarNavItem[] = [];
  const seen = new Set<string>();
  const saved = Array.isArray(value) ? value : [];
  const oldHub = saved.find(it => it?.id === "assistants");
  const oldSettings = saved.find(it => it?.id === "settings");
  const useHub = oldHub && (!oldSettings || (oldSettings.visible === false && oldHub.visible !== false));
  for (const entry of saved) {
    if (useHub && entry?.id === "settings") continue;
    const item = useHub && entry === oldHub ? { ...entry, id: "settings" } : entry;
    if (!item || typeof item !== "object" || !NAV_IDS.includes(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push({ id: item.id, visible: item.visible !== false });
  }
  if (!seen.has("new")) {
    seen.add("new");
    items.unshift({ id: "new", visible: true });
  }
  for (const id of NAV_IDS) if (!seen.has(id)) items.push({ id, visible: true });
  return items;
}

export function getSidebarNav(userId: string): SidebarNavItem[] {
  return cleanSidebarNav(load()[userId]?.sidebarNav);
}

export function setSidebarNav(userId: string, value: unknown): SidebarNavItem[] {
  const all = load();
  const sidebarNav = cleanSidebarNav(value);
  all[userId] = { ...all[userId], sidebarNav };
  save();
  return sidebarNav;
}

/** 内置、自建和共享专家的混合顺序，只影响当前账号的展示。 */
export function getExpertOrder(userId: string): string[] {
  return load()[userId]?.expertOrder ?? [];
}

export function setExpertOrder(userId: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 2000 || value.some((id) => typeof id !== "string" || !id || id.length > 100)) throw new Error("专家顺序必须是专家 ID 列表");
  const expertOrder = [...new Set(value as string[])];
  const all = load();
  all[userId] = { ...all[userId], expertOrder };
  save();
  return expertOrder;
}

function cleanMemoPaths(list: unknown, max: number): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((p): p is string => typeof p === "string" && p.length > 0 && p.length <= 3000))].slice(0, max);
}

export function getMemoPrefs(userId: string, sourceId?: string): Record<string, MemoSourcePrefs> | MemoSourcePrefs {
  const map = load()[userId]?.memoPrefs ?? {};
  if (sourceId !== undefined) {
    const entry = map[sourceId];
    return { stars: [...(entry?.stars ?? [])], recent: [...(entry?.recent ?? [])] };
  }
  return map;
}

export function setMemoPrefs(userId: string, sourceId: string, patch: { stars?: unknown; recent?: unknown }): MemoSourcePrefs {
  if (!sourceId || sourceId.length > 128) throw new Error("笔记库标识无效");
  const all = load();
  const prevMap = all[userId]?.memoPrefs ?? {};
  const prev = prevMap[sourceId] ?? { stars: [], recent: [] };
  const next: MemoSourcePrefs = {
    stars: patch.stars !== undefined ? cleanMemoPaths(patch.stars, 200) : prev.stars,
    recent: patch.recent !== undefined ? cleanMemoPaths(patch.recent, 50) : prev.recent,
  };
  const nextMap = { ...prevMap, [sourceId]: next };
  const keys = Object.keys(nextMap);
  if (keys.length > 64) {
    for (const oldKey of keys.slice(0, keys.length - 64)) delete nextMap[oldKey];
  }
  all[userId] = { ...all[userId], memoPrefs: nextMap };
  save();
  return next;
}

export function deleteUiPrefs(userId: string): void {
  const all = load();
  if (!(userId in all)) return;
  delete all[userId];
  save();
}

export function resetUiPrefsForTest(): void {
  cache = null;
}
