import { fill, h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { usageRingSvg } from "../lib/usage-ring.js";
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
const barModeKey = () => `loft.quota.barMode.${S.user?.id ?? ""}`;
function compactPrefs() {
  try { return JSON.parse(localStorage.getItem(preferenceKey())) || {}; } catch { return {}; }
}
export function quotaBarMode() {
  try {
    return localStorage.getItem(barModeKey()) === "used" ? "used" : "remaining";
  } catch {
    return "remaining";
  }
}
function setQuotaBarMode(mode) {
  try {
    localStorage.setItem(barModeKey(), mode === "used" ? "used" : "remaining");
  } catch {
    // 忽略存储限制
  }
  ui.quota?.classList.add("tip-instant");
  renderQuota();
  setTimeout(() => ui.quota?.classList.remove("tip-instant"), 250);
}
const windowKey = (q, w) => JSON.stringify([q.agent, w.id ?? w.short]);
const selected = (prefs, q, w, i) => prefs[windowKey(q, w)] ?? (i < 2);

function windowSlot(w) {
  for (const s of [w.id, w.short]) {
    const text = String(s ?? "").trim();
    if (/(?:^|[-_\s])5h$/i.test(text)) return "5h";
    if (/(?:^|[-_\s])(7d|weekly)$/i.test(text)) return "7d";
  }
  return null;
}

function agyGroup(w) {
  const id = String(w.id ?? "").trim();
  const short = String(w.short ?? "").trim();
  if (/^gemini(?:[-_\s]|$)/i.test(id) || /^G(?:\s|$)/i.test(short)) return "gemini";
  if (/^3p(?:[-_\s]|$)/i.test(id) || /^3P(?:\s|$)/i.test(short)) return "3p";
  return "other";
}

function displayPct(usedPercent, mode) {
  const used = Math.max(0, Math.min(100, Math.round(Number(usedPercent) || 0)));
  return mode === "used" ? used : 100 - used;
}

function buildRingSpecs(q, windows, mode) {
  const buckets = new Map();
  const order = q.agent === "agy" ? ["gemini", "3p", "other"] : ["default"];
  for (const w of windows) {
    const group = q.agent === "agy" ? agyGroup(w) : "default";
    if (!buckets.has(group)) buckets.set(group, []);
    buckets.get(group).push(w);
  }
  const rings = [];
  for (const group of order) {
    const list = buckets.get(group);
    if (!list?.length) continue;
    const w5h = list.find((w) => windowSlot(w) === "5h");
    const w7d = list.find((w) => windowSlot(w) === "7d");
    const groupTitle = q.agent === "agy"
      ? (group === "gemini" ? `${q.label} · Gemini` : group === "3p" ? `${q.label} · 第三方` : q.label)
      : q.label;
    if (w5h && w7d) {
      rings.push({
        agent: q.agent,
        group,
        title: groupTitle,
        first: displayPct(w5h.percent, mode),
        second: displayPct(w7d.percent, mode),
        windows: [w5h, w7d],
        level: quotaLevel(Math.max(w5h.percent, w7d.percent)),
      });
      for (const rest of list.filter((w) => w !== w5h && w !== w7d)) {
        rings.push({
          agent: q.agent,
          group,
          title: `${groupTitle} · ${rest.short || rest.label}`,
          first: displayPct(rest.percent, mode),
          second: null,
          windows: [rest],
          level: quotaLevel(rest.percent),
        });
      }
    } else if (list.length === 1) {
      const only = list[0];
      rings.push({
        agent: q.agent,
        group,
        title: groupTitle,
        first: displayPct(only.percent, mode),
        second: null,
        windows: [only],
        level: quotaLevel(only.percent),
      });
    } else {
      rings.push({
        agent: q.agent,
        group,
        title: groupTitle,
        first: displayPct(list[0].percent, mode),
        second: displayPct(list[1].percent, mode),
        windows: list.slice(0, 2),
        level: quotaLevel(Math.max(list[0].percent, list[1].percent)),
      });
    }
  }
  return rings;
}

function detailRingForAgent(q, mode) {
  const all = q.windows ?? [];
  if (!all.length) return { mark: q.agent, title: q.label, first: 0, second: null };
  const preferred = q.agent === "agy" ? (all.filter((w) => agyGroup(w) === "gemini").length ? all.filter((w) => agyGroup(w) === "gemini") : all) : all;
  const w5h = preferred.find((w) => windowSlot(w) === "5h");
  const w7d = preferred.find((w) => windowSlot(w) === "7d");
  if (w5h && w7d) {
    return { mark: q.agent, title: q.label, first: displayPct(w5h.percent, mode), second: displayPct(w7d.percent, mode) };
  }
  if (preferred.length >= 2) {
    return { mark: q.agent, title: q.label, first: displayPct(preferred[0].percent, mode), second: displayPct(preferred[1].percent, mode) };
  }
  return { mark: q.agent, title: q.label, first: displayPct(preferred[0].percent, mode), second: null };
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
    h("p", { class: "muted" }, "选择常驻显示的额度圆环。悬停或聚焦可查看全部明细。"), box);
}

export function renderQuota() {
  const target = currentQuotaTarget();
  const list = availableQuotas(target);
  const prefs = compactPrefs();
  const mode = quotaBarMode();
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
  const modeLabel = mode === "used" ? "已用" : "剩余";
  const ringNodes = [];
  for (const q of list) {
    const windows = q.windows.filter((w, i) => selected(prefs, q, w, i));
    for (const ring of buildRingSpecs(q, windows, mode)) {
      const tipText = [
        `${ring.title} · ${modeLabel}`,
        ...ring.windows.map((w) => `${w.label} ${displayPct(w.percent, mode)}%${w.resetsAt ? ` · ${resetText(w.resetsAt)}重置` : ""}`),
      ].join("\n");
      ringNodes.push(
        h(
          "span",
          {
            class: `usage-ring-chip${q.reached ? " reached" : ""}`,
            "data-agent": ring.agent,
            "data-group": ring.group,
            title: tipText,
          },
          usageRingSvg({ mark: ring.agent, title: q.label, first: ring.first, second: ring.second, size: 22 }),
        ),
      );
    }
  }

  const serverPrefix = target.server ? `${target.server.name} · ` : "";
  const modeSwitch = h(
    "div",
    { class: "qt-mode-seg", role: "group", "aria-label": "额度显示方式" },
    h(
      "button",
      {
        type: "button",
        class: `qt-mode-btn${mode === "remaining" ? " active" : ""}`,
        "aria-pressed": String(mode === "remaining"),
        onclick: (e) => {
          e.stopPropagation();
          e.currentTarget?.blur?.();
          if (mode !== "remaining") setQuotaBarMode("remaining");
        },
      },
      "剩余",
    ),
    h(
      "button",
      {
        type: "button",
        class: `qt-mode-btn${mode === "used" ? " active" : ""}`,
        "aria-pressed": String(mode === "used"),
        onclick: (e) => {
          e.stopPropagation();
          e.currentTarget?.blur?.();
          if (mode !== "used") setQuotaBarMode("used");
        },
      },
      "已用",
    ),
  );

  const tip = h(
    "div",
    { class: "quota-tip", id: "quota-detail", role: "tooltip" },
    h(
      "div",
      { class: "qt-toolbar" },
      h("span", { class: "qt-toolbar-title" }, target.server ? `${target.server.name} · 额度显示` : "额度显示"),
      modeSwitch,
    ),
    list.map((q) => {
      const detailRing = detailRingForAgent(q, mode);
      return h(
        "div",
        { class: "qt-agent qt-ring-agent" },
        h("span", { class: "qt-ring-icon", "aria-hidden": "true" }, usageRingSvg({ ...detailRing, size: 26 })),
        h(
          "div",
          { class: "qt-ring-body" },
          h(
            "div",
            { class: "qt-head" },
            h("b", {}, q.label),
            q.plan ? h("span", { class: "qt-plan" }, q.plan) : null,
          ),
          q.windows.map((w) => {
            const pctVal = displayPct(w.percent, mode);
            return h(
              "div",
              { class: "qt-row" },
              h("span", { class: "qt-name" }, w.label),
              w.resetsAt ? h("span", { class: "qt-reset" }, `${resetText(w.resetsAt)} 重置`) : h("span", { class: "qt-reset" }),
              h("span", { class: `qt-pct ${quotaLevel(w.percent)}`.trim() }, `${pctVal}%`),
            );
          }),
          q.extra ? h("div", { class: "qt-extra" }, q.extra) : null,
          q.reached ? h("div", { class: "qt-extra danger" }, "已达上限，等窗口重置后才能继续") : null,
        ),
      );
    }),
    h("div", { class: "qt-foot" }, `${serverPrefix}${relTime(updatedAt)}更新 · 点击刷新`),
  );

  fill(
    ui.quota,
    h(
      "button",
      {
        class: `quota-btn usage-ring-strip${ringNodes.length ? "" : " is-empty-fallback"}`,
        "aria-label": `${serverPrefix}订阅额度，点击刷新`,
        "aria-describedby": "quota-detail",
        onclick: () => void loadQuota(target.serverId),
      },
      ringNodes.length ? ringNodes : h("span", { class: "usage-ring-fallback" }, "额度"),
    ),
    tip,
  );
  syncSideBottom();
}
