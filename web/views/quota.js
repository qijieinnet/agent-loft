import { agentIcon, fill, h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { desktop, desktopQuota, S, ui } from "../state.js";
import { activeStageServer, fetchRemoteQuota, getFederationState, HOME, isAllMode, isStageOnly, stageServerInfo } from "../lib/shell.js";
import { syncSideBottom } from "./system-metrics.js";

// ---------- 侧栏底部的账号额度 ----------
// 服务端不主动查：只有前端请求 /api/quota 时才去问各 agent，结果缓存 60 秒
// （60 秒内再请求直接返回缓存；Claude 要临时拉一个 CLI 进程才问得到，不能太勤）。
// 前端什么时候请求：
//   - 打开页面拉一次；
//   - 空闲时每隔 S.quotaRefreshMin 分钟（设置 → Agent → 账号额度，默认 10，0 = 不自动刷新），只在页面可见时；
//   - 有会话跑完一轮：10 秒后拉；若那时服务端缓存还没过期，就推迟到过期之后，保证拿到新数据；
//   - 切回前台：距上次超过一个刷新间隔就拉；
//   - 点一下额度区域：立刻拉（可能拿到 60 秒内的缓存）。
// 设置 → Agent 里关了「查询额度」（S.quotaEnabled）：以上全都不做，侧栏也不显示额度。
// 在桌面端里（desktopQuota）以上全都不做：桌面端统一去查（同一个账号的多台服务器只问一台），
// 查好推过来；点一下额度区域是请桌面端去刷新。

export const quotaState = { data: null, at: 0, loading: false, timer: 0, idle: 0 };
/** 融合模式下按远端服务器缓存的额度：serverId -> { data, at, loading } */
const remoteQuotas = new Map();
const QUOTA_SERVER_CACHE = 60_000;
const quotaInterval = () => (S.quotaEnabled ? (S.quotaRefreshMin ?? 10) * 60_000 : 0);

function currentQuotaTarget() {
  if (isAllMode()) {
    const serverId = activeStageServer();
    return { serverId, server: stageServerInfo(), remote: serverId !== HOME };
  }
  return { serverId: HOME, server: null, remote: false };
}

function remoteQuotaEntry(serverId) {
  let entry = remoteQuotas.get(serverId);
  if (!entry) remoteQuotas.set(serverId, (entry = { data: null, at: 0, loading: false }));
  return entry;
}

export async function loadQuota(targetId = currentQuotaTarget().serverId) {
  // Guest 处于融合模式隐藏侧栏时，由外壳按需拉取，避免重复轮询。
  if (isStageOnly()) return;
  if (targetId !== HOME && isAllMode()) {
    const summary = getFederationState(targetId).summary;
    const entry = remoteQuotaEntry(targetId);
    if (summary && summary.quotaEnabled === false) {
      entry.data = null;
      if (currentQuotaTarget().serverId === targetId) renderQuota();
      return;
    }
    if (entry.loading) return;
    entry.loading = true;
    if (currentQuotaTarget().serverId === targetId) ui.quota?.classList.add("loading");
    try {
      const res = await fetchRemoteQuota(targetId);
      if (res.ok && Array.isArray(res.data?.quotas)) {
        entry.data = res.data.quotas;
        entry.at = Date.now();
      }
    } catch {
      // 保留旧数据
    } finally {
      entry.loading = false;
      if (currentQuotaTarget().serverId === targetId) {
        ui.quota?.classList.remove("loading");
        renderQuota();
      }
    }
    return;
  }
  if (!S.quotaEnabled) {
    quotaState.data = null;
    renderQuota();
    return;
  }
  if (desktopQuota) {
    ui.quota?.classList.add("loading");
    desktop.refreshQuota();
    return;
  }
  if (quotaState.loading) return;
  quotaState.loading = true;
  if (!currentQuotaTarget().remote) ui.quota?.classList.add("loading");
  try {
    const data = await api("/api/quota");
    quotaState.data = data.quotas;
    quotaState.at = Date.now();
    desktop?.setQuota(data.quotas);
  } catch {
    // 保留旧数据
  } finally {
    quotaState.loading = false;
    if (!currentQuotaTarget().remote) ui.quota?.classList.remove("loading");
    renderQuota();
    scheduleIdleQuota();
  }
}

/** 桌面端推来的额度。查失败（error）时保留旧数据 */
export function applyDesktopQuota(payload) {
  if (Array.isArray(payload?.quotas) && !payload.error) {
    quotaState.data = payload.quotas;
    quotaState.at = payload.at || Date.now();
  }
  ui.quota?.classList.remove("loading");
  renderQuota();
}

/** 空闲定时：每次拉完重新计时，所以刚因为跑完一轮拉过，就不会紧接着又拉 */
export function scheduleIdleQuota() {
  clearTimeout(quotaState.idle);
  if (desktopQuota || !quotaInterval()) return;
  quotaState.idle = setTimeout(() => {
    // 页面不可见就先不拉，等切回来再说
    if (document.visibilityState === "visible") void loadQuota();
  }, quotaInterval());
}

/** 一轮跑完：10 秒后拉；服务端缓存那时还没过期就推迟到过期之后 */
export function scheduleQuota() {
  // 桌面端里：它从页面报的运行数看出跑完了一轮，自己会去查
  if (desktopQuota || !S.quotaEnabled) return;
  const wait = Math.max(10_000, quotaState.at + QUOTA_SERVER_CACHE + 1000 - Date.now());
  clearTimeout(quotaState.timer);
  quotaState.timer = setTimeout(() => void loadQuota(), wait);
}

document.addEventListener("visibilitychange", () => {
  if (desktopQuota || document.visibilityState !== "visible" || !ui.quota || !quotaInterval()) return;
  const target = currentQuotaTarget();
  const at = target.remote ? remoteQuotaEntry(target.serverId).at : quotaState.at;
  if (Date.now() - at >= quotaInterval()) void loadQuota(target.serverId);
});

function syncStageQuota() {
  if (!ui.quota) return;
  const target = currentQuotaTarget();
  renderQuota();
  if (target.remote) {
    const entry = remoteQuotaEntry(target.serverId);
    if (!entry.loading && (!entry.at || Date.now() - entry.at >= QUOTA_SERVER_CACHE)) {
      void loadQuota(target.serverId);
    }
  }
}

document.addEventListener("aim:shell-active", syncStageQuota);
document.addEventListener("aim:federation", () => {
  const target = currentQuotaTarget();
  if (!target.remote) return;
  const entry = remoteQuotaEntry(target.serverId);
  if (!entry.at && !entry.loading && getFederationState(target.serverId).status === "ready") {
    void loadQuota(target.serverId);
  }
});

/** 重置时间：今天只写时分，明天带「明天」，再往后带日期。 */
function resetText(at) {
  if (at <= Date.now()) return "即将重置";
  const d = new Date(at);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - today.getTime()) / 86400_000);
  if (days <= 0) return time;
  if (days === 1) return `明天 ${time}`;
  const year = d.getFullYear() === today.getFullYear() ? "" : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${time}`;
}

function quotaLevel(p) {
  return p >= 90 ? "danger" : p >= 75 ? "warn" : "";
}

function availableQuotas(target = currentQuotaTarget()) {
  if (target.remote) {
    const summary = getFederationState(target.serverId).summary;
    if (summary && summary.quotaEnabled === false) return [];
    const agents = summary?.agents ?? [];
    const data = remoteQuotas.get(target.serverId)?.data ?? [];
    return data.filter((q) => q.agent !== "agy" || agents.some((a) => a.id === "agy" && a.enabled && a.allowed !== false));
  }
  if (!S.quotaEnabled) return [];
  return (quotaState.data ?? []).filter(q => q.agent !== "agy" || S.agents.some(a => a.id === "agy" && a.enabled && a.allowed));
}

const preferenceKey = () => `loft.quota.compact.${S.user?.id ?? ""}`;
function compactPrefs() {
  try { return JSON.parse(localStorage.getItem(preferenceKey())) || {}; } catch { return {}; }
}
const windowKey = (q, w) => JSON.stringify([q.agent, w.id ?? w.short]);
const selected = (prefs, q, w, i) => prefs[windowKey(q, w)] ?? (i < 2);

function agyGroup(w) {
  const id = String(w.id ?? "").trim();
  const short = String(w.short ?? "").trim();
  if (/^gemini(?:[-_\s]|$)/i.test(id) || /^G(?:\s|$)/i.test(short)) return "gemini";
  if (/^3p(?:[-_\s]|$)/i.test(id) || /^3P(?:\s|$)/i.test(short)) return "3p";
  return "other";
}

function compactLabel(agent, w) {
  if (agent !== "agy") return w.short;
  return String(w.short ?? "").replace(/^(?:G|3P)\s+/i, "").trim() || w.short;
}

function compactRows(q, windows) {
  const chunks = (arr) => {
    const out = [];
    for (let i = 0; i < arr.length; i += 2) out.push(arr.slice(i, i + 2));
    return out;
  };
  if (q.agent !== "agy") return chunks(windows);
  const gemini = [];
  const thirdParty = [];
  const other = [];
  for (const w of windows) {
    const g = agyGroup(w);
    if (g === "gemini") gemini.push(w);
    else if (g === "3p") thirdParty.push(w);
    else other.push(w);
  }
  return [...chunks(gemini), ...chunks(thirdParty), ...chunks(other)];
}

function updatePicker(box, list, prefs) {
  const signature = JSON.stringify(list.map(q => [q.agent, q.label, q.windows.map(w => [w.id, w.short, w.label])]));
  if (box.dataset.windows === signature) return;
  box.dataset.windows = signature;
  fill(box, list.some(q => q.windows.length) ? list.map(q => q.windows.map((w, i) => {
    const input = h("input", { type: "checkbox", checked: selected(prefs, q, w, i), onchange: () => {
      localStorage.setItem(preferenceKey(), JSON.stringify({ ...compactPrefs(), [windowKey(q, w)]: input.checked }));
      renderQuota();
    } });
    return h("label", { class: "check" }, input, `${q.label} · ${w.label}`);
  })) : h("small", {}, S.quotaEnabled ? "尚未读到可显示的额度" : "服务器已关闭额度查询"));
}

export function compactQuotaSettings() {
  const box = h("div", { id: "quota-compact-settings" });
  updatePicker(box, availableQuotas({ serverId: HOME, server: null, remote: false }), compactPrefs());
  return h("div", { class: "section" }, h("h4", {}, "侧边栏快捷显示"),
    h("p", { class: "muted" }, "选择常驻显示的额度。悬停或用键盘聚焦时可查看全部明细。"), box);
}

export function renderQuota() {
  const target = currentQuotaTarget();
  const list = availableQuotas(target);
  const prefs = compactPrefs();
  const picker = document.getElementById("quota-compact-settings");
  if (picker) updatePicker(picker, availableQuotas({ serverId: HOME, server: null, remote: false }), prefs);
  if (!ui.quota) return;
  ui.quota.hidden = list.length === 0;
  if (list.length === 0) {
    fill(ui.quota);
    syncSideBottom();
    return;
  }
  const updatedAt = target.remote ? (remoteQuotas.get(target.serverId)?.at ?? 0) : quotaState.at;
  const rows = [];
  for (const q of list) {
    const windows = q.windows.filter((w, i) => selected(prefs, q, w, i));
    compactRows(q, windows).forEach((rowWindows, rowIndex) => {
      rows.push(h("div", { class: `quota-row${q.reached ? " reached" : ""}` },
        rowIndex === 0 ? agentIcon(q.agent, "agent-icon quota-icon") : h("span", { class: "quota-icon quota-icon-spacer", "aria-hidden": "true" }),
        rowWindows.map(w => h("span", { class: `quota-cell ${quotaLevel(w.percent)}` },
          h("span", { class: "q-label" }, compactLabel(q.agent, w)),
          h("span", { class: "q-bar" }, h("i", { style: { width: `${Math.max(2, Math.min(100, w.percent))}%` } })),
          h("span", { class: "q-pct" }, `${Math.round(w.percent)}%`)))));
    });
  }
  const serverPrefix = target.server ? `${target.server.name} · ` : "";
  const tip = h(
    "div",
    { class: "quota-tip", id: "quota-detail", role: "tooltip" },
    list.map((q) =>
      h(
        "div",
        { class: "qt-agent" },
        h("div", { class: "qt-head" }, agentIcon(q.agent), h("b", {}, q.label), q.plan ? h("span", { class: "qt-plan" }, q.plan) : null),
        q.windows.map((w) =>
          h(
            "div",
            { class: "qt-row" },
            h("span", { class: "qt-name" }, w.label),
            h("span", { class: `qt-pct ${quotaLevel(w.percent)}` }, `已用 ${Math.round(w.percent)}%`),
            w.resetsAt ? h("span", { class: "qt-reset" }, resetText(w.resetsAt)) : null,
          ),
        ),
        q.extra ? h("div", { class: "qt-extra" }, q.extra) : null,
        q.reached ? h("div", { class: "qt-extra danger" }, "已达上限，等窗口重置后才能继续") : null,
      ),
    ),
    h("div", { class: "qt-foot" }, `${serverPrefix}${relTime(updatedAt)}更新 · 点击刷新`),
  );
  fill(ui.quota, h("button", { class: "quota-btn", "aria-label": `${serverPrefix}订阅额度，点击刷新`, "aria-describedby": "quota-detail", onclick: () => void loadQuota(target.serverId) }, rows.length ? rows : "额度"), tip);
  syncSideBottom();
}
