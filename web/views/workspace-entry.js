// 工作区面板的入口：顶栏上的分支标记、更多菜单操作和 Git 状态的刷新。首屏就加载，所以只放这点；
// 面板本身（views/workspace.js）第一次打开时才加载。
import { h, icon, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { S, ui } from "../state.js";

/** 当前会话的 Git 状态：null = 还不知道；{ repo: false } = 不是仓库；出错时带 error */
export const git = { status: null };

const narrow = () => matchMedia("(max-width: 768px)").matches;
const allowed = () => !!S.user?.files;
const OPEN_KEY = "aim.wsOpen";

let panel = null;
let panelSelection = 0;

/** 文件、终端与 Bot 抽屉共用右侧空间。异步加载结束时，只执行当前对话的最后一次选择。 */
export function selectRightPanel() {
  if (ui.botDrawer) ui.botDrawer.hidden = true;
  document.querySelector(".top-bot-btn")?.classList.remove("active");
  const selection = ++panelSelection;
  const key = S.current;
  const token = S.loadToken;
  return () => selection === panelSelection && key === S.current && token === S.loadToken && !S.view && !ui.settings;
}

function loadPanel() {
  panel ??= import("./workspace.js").catch((err) => {
    panel = null;
    toast(`工作区面板加载失败，刷新页面再试：${err.message}`);
    throw err;
  });
  return panel;
}

async function withWorkspace(open) {
  const current = selectRightPanel();
  const workspace = await loadPanel();
  if (current() && allowed()) return open(workspace);
}

/** 面板开着的话记下来，下次进来接着开（手机上不记：全屏挡住对话） */
export function rememberOpen(open) {
  if (narrow()) return;
  if (open) localStorage.setItem(OPEN_KEY, "1");
  else localStorage.removeItem(OPEN_KEY);
}

// ---------- 顶栏 ----------

const chipText = h("span", { class: "top-git-name" });
const chipCount = h("span", { class: "top-git-count" });
const chip = h("button", { class: "top-git", hidden: true, onclick: () => void openWorkspace("changes") }, icon("fork"), chipText, chipCount);
const addedCount = h("span", { class: "ws-add" });
const removedCount = h("span", { class: "ws-del" });
export const workspaceStats = h("span", { class: "ws-stat top-file-stat", hidden: true }, addedCount, removedCount);

function renderChip() {
  const s = git.status;
  const c = S.current ? S.convs.get(S.current) : null;
  const wt = c?.worktree;
  const stats = s?.repo ? s.stats : null;
  workspaceStats.hidden = !stats || !(stats.added || stats.removed);
  addedCount.textContent = `+${stats?.added ?? 0}`;
  removedCount.textContent = `−${stats?.removed ?? 0}`;
  workspaceStats.title = `新增 ${stats?.added ?? 0} 行，删除 ${stats?.removed ?? 0} 行`;
  chip.hidden = !s?.repo;
  chip.classList.toggle("is-worktree", !!wt);
  if (!s?.repo) return;
  const name = s.branch ?? s.head ?? "未知";
  chipText.textContent = name;
  chipCount.textContent = s.files.length ? String(s.files.length) : "";
  chipCount.hidden = !s.files.length;
  const sync = [s.ahead ? `领先 ${s.ahead}` : "", s.behind ? `落后 ${s.behind}` : ""].filter(Boolean).join("，");
  chip.title = [
    wt ? `隔离工作树${wt.baseBranch ? `（基于 ${wt.baseBranch}）` : ""}` : "",
    s.branch ? `当前分支：${s.branch}` : `分离头指针：${s.head}`,
    sync,
    s.files.length ? `${s.files.length} 个文件有改动` : "没有改动",
  ].filter(Boolean).join("\n");
}

/** 顶栏的分支标记。每次重画顶栏用的是同一个元素，状态不用重新画 */
export function workspaceButtons() {
  return allowed() ? [chip] : [];
}

/** 更多菜单里的「文件」：展开或折叠工作区面板。 */
export async function toggleWorkspace() {
  return withWorkspace((workspace) => workspace.togglePanel());
}

// ---------- 状态 ----------

let seq = 0;
export async function refreshGit() {
  const key = S.current;
  const token = ++seq;
  if (!key || !allowed()) {
    git.status = null;
  } else {
    try {
      const status = await api(`/api/conversations/${encodeURIComponent(key)}/git-status`);
      if (token !== seq) return;
      git.status = status;
    } catch (err) {
      if (token !== seq) return;
      git.status = { repo: false, error: err.message };
    }
  }
  renderChip();
  document.dispatchEvent(new Event("aim:git"));
}

let lastId = null;
let restored = false;

/** 顶栏每次重画时对一下：换了会话、换了工作目录就重新拉；面板跟着显示 / 藏起来 */
export function syncWorkspace() {
  if (!allowed()) return;
  const c = S.current ? S.convs.get(S.current) : null;
  const id = S.current && !S.view ? `${S.current}\n${c?.cwd ?? ""}` : null;
  if (id !== lastId) {
    lastId = id;
    git.status = null;
    renderChip();
    if (id) void refreshGit();
    void panel?.then((m) => m.syncPanel());
  }
  if (id && !restored) {
    restored = true;
    if (!narrow() && localStorage.getItem(OPEN_KEY) === "1") void openWorkspace();
  }
}

// VS Code 的仓库搜索快捷键，在当前会话里也能从聊天直接进入。
window.addEventListener("keydown", event => {
  if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.code !== "KeyF") return;
  if (!S.current || S.view || !allowed() || !git.status?.repo || document.querySelector(".dialog-overlay, .modal, .file-viewer")) return;
  event.preventDefault();
  event.stopPropagation();
  void openWorkspace("search");
}, true);

/** 从别处打开工作区页签 */
export async function openWorkspace(tab) {
  return withWorkspace((workspace) => workspace.showPanel(tab));
}

export async function openWorkspaceFile(rel, current) {
  return withWorkspace((workspace) => current() && workspace.openFile(rel, current));
}

/** 打开某一轮的改动：path 给了就直接看这个文件的 diff */
export async function openTurnChanges(changes, path) {
  return withWorkspace((workspace) => workspace.openTurn(changes, path));
}

/** 这个账号能不能使用工作区面板 */
export const canSeeChanges = allowed;

// 一轮结束、切回这个窗口：文件可能变了
document.addEventListener("aim:turn-done", () => void refreshGit());
let lastFocus = 0;
addEventListener("focus", () => {
  if (!lastId || Date.now() - lastFocus < 5000) return;
  lastFocus = Date.now();
  void refreshGit();
});
