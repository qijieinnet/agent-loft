// 用户：Web 登录的账号。
//
// 这是「信任型」多用户：账号分开的是会话列表、授权、通知和设置权限，不是安全边界 ——
// 所有 agent 都以同一个系统用户运行，谁都能让 agent 去读这台机器上的任何东西。
// 只把账号给你信任的人（README「多用户」）。
//
// 归属规则（ownedBy）：
//   - 有主的东西（Web 会话、agent 会话、推送订阅）只属于主人；
//   - 主人已经被删掉了，归管理员；
//   - 没有主的（飞书会话、终端里开的 agent 会话、升级前就有的 Web 会话）归管理员。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { dataDir, fileStamp, readJson, writeJsonAtomic } from "../home.js";
import { config } from "./config.js";
import { sql, transaction } from "./db.js";

export type Role = "admin" | "member";
export type ResourceKind = "experts" | "agents" | "servers";
/** 未设置 / null = 全部（含以后新增）；[] = 不允许使用。只限制成员。 */
export type ResourcePermissions = Partial<Record<ResourceKind, string[] | null>>;

export type User = {
  id: string;
  /** 登录名，不区分大小写，唯一 */
  name: string;
  role: Role;
  passwordHash: string;
  createdAt: number;
  disabled?: boolean;
  /** Legacy metadata retained on disk and not exposed in public user data. */
  botAccessRevision?: number;
  /** Legacy invite-only accounts must never gain workbench access on upgrade. */
  botOnly?: boolean;
  /** 成员能不能用远程控制（终端、桌面）。管理员一直能用，不看这个 */
  remote?: boolean;
  /** 成员能不能用工作区面板（浏览文件、看 Git 改动）。管理员一直能用，不看这个 */
  files?: boolean;
  /** 成员能不能在工作区面板里获取、拉取、推送（用的是服务器上的 Git 凭据）。管理员一直能用，不看这个 */
  gitRemote?: boolean;
  /** 成员能不能让智能体使用浏览器控制（agent-browser）。管理员一直能用，不看这个 */
  deviceBrowser?: boolean;
  /** 成员能不能让智能体使用电脑桌面控制（cua-driver）。管理员一直能用，不看这个 */
  deviceDesktop?: boolean;
  permissions?: ResourcePermissions;
};

export type PublicUser = Omit<User, "passwordHash" | "botAccessRevision">;

type StoreShape = { users: User[] };

const usersPath = path.join(dataDir, "users.json");
/** 登录态总要重新校验；accessChanged 只在使用权限、角色或可用账号发生变化时为 true。 */
export const userEvents = new EventEmitter<{ changed: [accessChanged: boolean] }>();

let cache: User[] | null = null;
let loadedStamp = "";

/** 上次看文件有没有变的时间：广播事件时每个连接都要查归属，别每次都 stat 一下 */
let checkedAt = 0;
const RECHECK_MS = 1000;

function load(fresh = false): User[] {
  // 终端里 agent-loft user … 会改这个文件：变了就重新读（最多晚 1 秒发现）
  const now = Date.now();
  if (!fresh && cache && cache.length > 0 && now - checkedAt < RECHECK_MS) return cache;
  checkedAt = now;
  const stamp = fileStamp(usersPath);
  if (fresh || !cache || stamp !== loadedStamp) {
    const raw = readJson<StoreShape>(usersPath, { users: [] });
    cache = Array.isArray(raw.users) ? raw.users.filter((u) => u && typeof u.id === "string" && typeof u.name === "string") : [];
    loadedStamp = stamp;
  }
  migrateLegacy(cache);
  return cache;
}

function persistUsers(list: User[]): void {
  writeJsonAtomic(usersPath, { users: list });
  cache = list;
  loadedStamp = fileStamp(usersPath);
}

function save(list: User[], accessChanged = true): void {
  persistUsers(list);
  userEvents.emit("changed", accessChanged);
}

/**
 * 升级前只有一个登录密码（config.web.passwordHash）：变成一个叫 admin 的管理员，密码不变。
 * 不改动旧字段 —— 万一回退到老版本还能照常登录；之后改密码时再把它清掉（见 setUserPassword）。
 */
function migrateLegacy(list: User[]): void {
  if (list.length > 0) return;
  let legacy = "";
  try {
    legacy = config().web.passwordHash;
  } catch {
    return;
  }
  if (!legacy) return;
  transaction(() => {
    const existing = readJson<StoreShape>(usersPath, { users: [] }).users;
    if (existing?.length) {
      list.push(...existing);
      return;
    }
    list.push({ id: newId(), name: "admin", role: "admin", passwordHash: legacy, createdAt: Date.now() });
    writeJsonAtomic(usersPath, { users: list });
    loadedStamp = fileStamp(usersPath);
    console.log("[用户] 已把原来的登录密码迁移为管理员账号 admin");
  });
}

function newId(): string {
  return `u_${crypto.randomBytes(5).toString("hex")}`;
}

function publicUser(u: User): PublicUser {
  const { passwordHash: _hidden, botAccessRevision: _revision, ...rest } = u;
  return structuredClone(rest);
}

// ---------- 密码 ----------

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, keyHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, actual);
}

/** 用户名不存在时也算一遍 scrypt，响应时间上看不出用户名对不对 */
let dummyHash: string | null = null;
const dummy = () => (dummyHash ??= hashPassword(crypto.randomBytes(12).toString("hex")));

function checkPassword(password: string): void {
  if (password.length < 8) throw new Error("密码至少 8 位");
  if (password.length > 256) throw new Error("密码太长了");
}

function checkName(name: string): string {
  const n = name.trim();
  if (!/^[\p{L}\p{N}_.@-]{1,32}$/u.test(n)) throw new Error("用户名 1～32 个字符，只能用文字、数字和 _ . @ -");
  return n;
}

// ---------- 查询 ----------

export function hasUsers(): boolean {
  return load().length > 0;
}

export function listUsers(): PublicUser[] {
  return load().map(publicUser);
}

export function getUser(id: string | undefined): User | undefined {
  if (!id) return undefined;
  return load().find((u) => u.id === id);
}

export function findUserByName(name: string): User | undefined {
  const n = name.trim().toLowerCase();
  return load().find((u) => u.name.toLowerCase() === n);
}

/** 可以登录的用户（没被停用） */
export function activeUsers(): User[] {
  return load().filter((u) => !u.disabled);
}

/** 有没有普通成员（没有的话，飞书那边什么都不用滤） */
export function hasMembers(): boolean {
  return load().some((u) => u.role !== "admin");
}

export function isAdmin(user: Pick<User, "role"> | undefined): boolean {
  return user?.role === "admin";
}

/** 能不能用远程控制（终端、桌面）：管理员能用，成员要单独开。设置里各自还有总开关 */
export function canUseRemote(user: Pick<User, "role" | "disabled" | "remote"> | undefined): boolean {
  if (!user || user.disabled) return false;
  return user.role === "admin" || user.remote === true;
}

/** 能不能用工作区面板：能看到工作目录里的所有文件，比「只看 agent 提到的文件」宽得多，成员要单独开 */
export function canUseFiles(user: Pick<User, "role" | "disabled" | "files"> | undefined): boolean {
  if (!user || user.disabled) return false;
  return user.role === "admin" || user.files === true;
}

/** 能不能在工作区面板里连远程：用的是服务器主人的 Git 身份，所以比面板本身多一道开关。成员要两个都开 */
export function canUseGitRemote(user: Pick<User, "role" | "disabled" | "files" | "gitRemote"> | undefined): boolean {
  if (!canUseFiles(user)) return false;
  return user!.role === "admin" || user!.gitRemote === true;
}

/** 能不能让智能体使用浏览器控制（agent-browser）：管理员一直能用，成员需管理员单独开通 */
export function canUseDeviceBrowser(user: Pick<User, "role" | "disabled" | "deviceBrowser"> | undefined): boolean {
  if (!user || user.disabled) return false;
  return user.role === "admin" || user.deviceBrowser === true;
}

/** 能不能让智能体使用电脑桌面控制（cua-driver）：管理员一直能用，成员需管理员单独开通 */
export function canUseDeviceDesktop(user: Pick<User, "role" | "disabled" | "deviceDesktop"> | undefined): boolean {
  if (!user || user.disabled) return false;
  return user.role === "admin" || user.deviceDesktop === true;
}

export function canUseResource(user: Pick<User, "role" | "disabled" | "permissions"> | undefined, kind: ResourceKind, id: string): boolean {
  if (!user || user.disabled) return false;
  return user.role === "admin" || user.permissions?.[kind] == null || user.permissions[kind]!.includes(id);
}

function cleanPermissions(value: unknown, current: ResourcePermissions = {}): ResourcePermissions {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("使用权限格式不对");
  const next = structuredClone(current);
  for (const [kind, ids] of Object.entries(value)) {
    if (!["experts", "agents", "servers"].includes(kind)) throw new Error("未知的使用权限");
    if (ids !== null && (!Array.isArray(ids) || ids.length > 200 || ids.some((id) => typeof id !== "string" || !/^[\w-]{1,100}$/.test(id)))) throw new Error("使用权限必须是 ID 列表或 null");
    if (kind === "agents" && ids?.some((id: string) => !["claude", "codex", "workbuddy", "pi", "dsh", "omp"].includes(id))) throw new Error("未知的内置 Agent");
    next[kind as ResourceKind] = ids === null ? null : [...new Set(ids as string[])];
  }
  return next;
}

/**
 * 升级前的登录态、推送订阅没有记是谁的：都算最早的那个管理员的（就是迁移出来的 admin）。
 */
export function legacyOwnerId(): string | undefined {
  return load()
    .filter((u) => u.role === "admin" && !u.disabled && !u.botOnly)
    .sort((a, b) => a.createdAt - b.createdAt)[0]?.id;
}

/** 归属规则，见文件开头 */
export function ownedBy(user: Pick<User, "id" | "role">, owner: string | undefined): boolean {
  if (owner) return owner === user.id || (user.role === "admin" && !getUser(owner));
  return user.role === "admin";
}

/** 管理员能看到的（飞书那边是管理员的地盘：/web 只列这些，也只能接上这些） */
export function adminVisible(owner: string | undefined): boolean {
  if (!owner) return true;
  const u = getUser(owner);
  return !u || u.role === "admin";
}

/**
 * 校验登录。name 没给、并且只有一个能登录的用户时就是他 —— 单用户时登录页和以前一样只要密码。
 */
export function verifyLogin(name: string | undefined, password: string): User | undefined {
  const active = load(true).filter(u => !u.disabled && !u.botOnly);
  const user = name?.trim() ? active.find((u) => u.name.toLowerCase() === name.trim().toLowerCase()) : active.length === 1 ? active[0] : undefined;
  const ok = verifyPassword(password, user?.passwordHash ?? dummy());
  return ok ? user : undefined;
}

// ---------- 修改 ----------

/** 改完之后至少还要有一个能登录的管理员 */
function assertAdminLeft(list: User[]): void {
  if (!list.some((u) => u.role === "admin" && !u.disabled && !u.botOnly)) throw new Error("至少要保留一个能登录的管理员");
}

export function createUser(params: {
  name: string;
  password: string;
  role?: Role;
  remote?: boolean;
  files?: boolean;
  gitRemote?: boolean;
  deviceBrowser?: boolean;
  deviceDesktop?: boolean;
  permissions?: unknown;
}): PublicUser {
  return transaction(() => {
    const list = load(true);
    const name = checkName(params.name);
    if (list.some((u) => u.name.toLowerCase() === name.toLowerCase())) throw new Error(`用户名「${name}」已经有人用了`);
    checkPassword(params.password);
    const user: User = {
      id: newId(),
      name,
      role: params.role === "admin" ? "admin" : "member",
      passwordHash: hashPassword(params.password),
      createdAt: Date.now(),
      ...(params.remote === true ? { remote: true } : {}),
      ...(params.files === true ? { files: true } : {}),
      ...(params.gitRemote === true ? { gitRemote: true } : {}),
      ...(params.deviceBrowser === true ? { deviceBrowser: true } : {}),
      ...(params.deviceDesktop === true ? { deviceDesktop: true } : {}),
      ...(params.permissions !== undefined ? { permissions: cleanPermissions(params.permissions) } : {}),
    };
    save([...list, user]);
    return publicUser(user);
  });
}

export function updateUser(
  id: string,
  patch: {
    name?: string;
    role?: Role;
    disabled?: boolean;
    password?: string;
    remote?: boolean;
    files?: boolean;
    gitRemote?: boolean;
    deviceBrowser?: boolean;
    deviceDesktop?: boolean;
    permissions?: unknown;
  },
): PublicUser {
  return transaction(() => {
    const list = load(true).map((u) => ({ ...u }));
    const user = list.find((u) => u.id === id);
    if (!user) throw new Error("用户不存在");
    if (patch.name !== undefined) {
      const name = checkName(patch.name);
      if (list.some((u) => u.id !== id && u.name.toLowerCase() === name.toLowerCase())) throw new Error(`用户名「${name}」已经有人用了`);
      user.name = name;
    }
    if (patch.role !== undefined) user.role = patch.role === "admin" ? "admin" : "member";
    if (patch.disabled !== undefined) {
      if (patch.disabled) user.disabled = true;
      else delete user.disabled;
    }
    if (patch.remote !== undefined) {
      if (patch.remote) user.remote = true;
      else delete user.remote;
    }
    if (patch.files !== undefined) {
      if (patch.files) user.files = true;
      else delete user.files;
    }
    if (patch.gitRemote !== undefined) {
      if (patch.gitRemote) user.gitRemote = true;
      else delete user.gitRemote;
    }
    if (patch.deviceBrowser !== undefined) {
      if (patch.deviceBrowser) user.deviceBrowser = true;
      else delete user.deviceBrowser;
    }
    if (patch.deviceDesktop !== undefined) {
      if (patch.deviceDesktop) user.deviceDesktop = true;
      else delete user.deviceDesktop;
    }
    if (patch.permissions !== undefined) user.permissions = cleanPermissions(patch.permissions, user.permissions);
    if (patch.password !== undefined) {
      checkPassword(patch.password);
      user.passwordHash = hashPassword(patch.password);
    }
    assertAdminLeft(list);
    if (patch.password !== undefined || patch.disabled === true) {
      sql("UPDATE device_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").run(Date.now(), id);
    }
    save(
      list,
      patch.permissions !== undefined ||
        patch.role !== undefined ||
        patch.disabled !== undefined ||
        patch.deviceBrowser !== undefined ||
        patch.deviceDesktop !== undefined,
    );
    return publicUser(user);
  });
}

export function removeUser(id: string): PublicUser {
  const removed = transaction(() => {
    const list = readAccountsFromDisk();
    const user = list.find((u) => u.id === id);
    if (!user) throw new Error("用户不存在");
    const rest = list.filter((u) => u.id !== id);
    assertAdminLeft(rest);
    sql("UPDATE device_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").run(Date.now(), id);
    persistUsers(rest);
    return publicUser(user);
  });
  userEvents.emit("changed", true);
  return removed;
}

/** Use the current on-disk account list, rather than an up-to-one-second-old process cache. */
function readAccountsFromDisk(): User[] {
  if (!fs.existsSync(usersPath)) return [];
  const store = JSON.parse(fs.readFileSync(usersPath, "utf8")) as StoreShape;
  if (!Array.isArray(store?.users) || store.users.some(u =>
    !u || typeof u.id !== "string" || !u.id || typeof u.name !== "string" || !["admin","member"].includes(u.role))) {
    throw new Error("账号清单无效，无法校验账号。");
  }
  if (store.users.length) assertAdminLeft(store.users);
  return store.users;
}

/** 测试用：换了 AGENT_LOFT_HOME 之后重新读 */
export function resetUsersForTest(): void {
  cache = null;
  loadedStamp = "";
  checkedAt = 0;
}
