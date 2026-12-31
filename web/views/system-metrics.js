import { fill, h, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { activeStageServer, fetchRemoteMetrics, getFederationState, HOME, isAllMode, isStageOnly, shownHere, stageServerInfo } from "../lib/shell.js";
import { relTime } from "../lib/time.js";
import { usageRingSvg } from "../lib/usage-ring.js";
import { isAdmin, S, ui } from "../state.js";

// ---------- 侧栏底部 & 设置页的设备资源监控（仅管理员） ----------
// 服务端按需采样（有请求才开 2 秒定时器，闲置 30 秒自动停采并重置基线）。
// 前端只在管理员登录、页面可见且当前实例位于前台（含多服务器 iframe）时拉取：
//   - 侧栏底部：每 8 秒刷新一次，支持自由勾选要常驻显示的指标（全部取消即关闭侧栏显示）；
//   - 设置 → 服务维护页「设备资源」卡片：每 3 秒刷新一次，展示完整明细与曲线，关闭页面或权限失效后自动停拉。

const SIDEBAR_POLL_MS = 8_000;
const DETAIL_POLL_MS = 3_000;
const SVG_NS = "http://www.w3.org/2000/svg";

export const METRIC_ITEMS = [
  { id: "cpu", label: "CPU", name: "CPU 使用率", defaultOn: true },
  { id: "mem", label: "内存", name: "内存使用率", defaultOn: true },
  { id: "disk", label: "磁盘", name: "工作区磁盘使用率", defaultOn: false },
  { id: "load", label: "负载", name: "系统负载（Load Avg）", defaultOn: false },
  { id: "process", label: "进程", name: "agent-loft 进程内存（RSS）", defaultOn: false },
];

const DEFAULT_SIDEBAR_PREFS = Object.fromEntries(METRIC_ITEMS.map((m) => [m.id, m.defaultOn]));

const metricsState = {
  data: null,
  at: 0,
  loading: false,
  authBlocked: false,
  sidebarTimer: 0,
  onOpenDetail: null,
};
/** 融合模式下按远端服务器缓存的设备资源：serverId -> { data, at, loading, authBlocked } */
const remoteMetrics = new Map();

function currentMetricsTarget() {
  if (isAllMode()) {
    const serverId = activeStageServer();
    return { serverId, server: stageServerInfo(), remote: serverId !== HOME };
  }
  return { serverId: HOME, server: null, remote: false };
}

function remoteMetricsEntry(serverId) {
  let entry = remoteMetrics.get(serverId);
  if (!entry) remoteMetrics.set(serverId, (entry = { data: null, at: 0, loading: false, authBlocked: false }));
  return entry;
}

function legacyPrefKey() {
  return `loft.sysmetrics.sidebar.${S.user?.id ?? ""}`;
}

function itemsPrefKey() {
  return `loft.sysmetrics.items.${S.user?.id ?? ""}`;
}

function isPageActive() {
  if (isStageOnly()) return false;
  return document.visibilityState === "visible" && (shownHere() || isAllMode());
}

export function sidebarMetricPrefs() {
  const prefs = { ...DEFAULT_SIDEBAR_PREFS };
  try {
    const raw = localStorage.getItem(itemsPrefKey());
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        for (const item of METRIC_ITEMS) {
          if (typeof parsed[item.id] === "boolean") prefs[item.id] = parsed[item.id];
        }
        return prefs;
      }
    }
    if (localStorage.getItem(legacyPrefKey()) === "0") {
      for (const item of METRIC_ITEMS) prefs[item.id] = false;
    }
  } catch {
    // 忽略存储限制或损坏数据，使用默认项
  }
  return prefs;
}

export function setSidebarMetricPref(id, enabled) {
  const next = { ...sidebarMetricPrefs(), [id]: !!enabled };
  try {
    localStorage.setItem(itemsPrefKey(), JSON.stringify(next));
  } catch {
    // 忽略存储限制
  }
  if (isSidebarMetricsEnabled()) {
    if (metricsState.data) {
      renderSidebarMetrics();
      if (!metricsState.sidebarTimer && isPageActive()) scheduleSidebarPoll();
    } else {
      startSidebarMetrics(metricsState.onOpenDetail);
    }
  } else {
    stopSidebarMetrics();
    renderSidebarMetrics();
  }
}

export function isSidebarMetricsEnabled() {
  if (!isAdmin() || metricsState.authBlocked) return false;
  const prefs = sidebarMetricPrefs();
  return METRIC_ITEMS.some((m) => prefs[m.id]);
}

/** 协调侧栏底部容器的显隐：额度和设备资源任意一个可见即显示底栏 */
export function syncSideBottom() {
  if (!ui.sideBottom) return;
  const hasQuota = !!ui.quota && !ui.quota.hidden && ui.quota.childElementCount > 0;
  const hasMetrics = !!ui.sysMetrics && !ui.sysMetrics.hidden && ui.sysMetrics.childElementCount > 0;
  ui.sideBottom.hidden = !hasQuota && !hasMetrics;
}

export function metricLevel(percent) {
  const p = Number(percent) || 0;
  return p >= 90 ? "danger" : p >= 75 ? "warn" : "";
}

function loadLevel(load1m, cores) {
  const n = Number(load1m);
  const c = Math.max(1, Number(cores) || 1);
  if (!Number.isFinite(n)) return "";
  const ratio = n / c;
  return ratio >= 1 ? "danger" : ratio >= 0.75 ? "warn" : "";
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = n / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function formatCompactBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0B";
  if (n < 1024) return `${Math.round(n)}B`;
  const units = ["K", "M", "G", "T"];
  let val = n / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(0) : val.toFixed(1)}${units[idx]}`;
}

function platformLabel(platform) {
  if (platform === "linux") return "Linux";
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  return platform || "未知系统";
}

function memSourceLabel(source) {
  if (source === "cgroup") return "容器限额";
  if (source === "proc") return "MemAvailable";
  if (source === "vm_stat") return "vm_stat";
  return "系统估算";
}

/** 权限撤销、退出登录或收到 401/403 时清空缓存、隐藏底栏并停止轮询 */
function revokeMetricsAccess() {
  metricsState.authBlocked = true;
  metricsState.data = null;
  metricsState.at = 0;
  stopSidebarMetrics();
  renderSidebarMetrics();
}

async function fetchSidebarMetrics(target = currentMetricsTarget()) {
  if (target.remote) {
    const entry = remoteMetricsEntry(target.serverId);
    if (entry.authBlocked) return null;
    if (entry.loading) return entry.data;
    entry.loading = true;
    try {
      const res = await fetchRemoteMetrics(target.serverId);
      if (res.status === 401 || res.status === 403) {
        entry.authBlocked = true;
        entry.data = null;
        entry.at = 0;
      } else if (res.ok && res.data) {
        entry.data = res.data;
        entry.at = Date.now();
      }
      if (currentMetricsTarget().serverId === target.serverId) renderSidebarMetrics();
      return entry.data;
    } finally {
      entry.loading = false;
    }
  }
  return fetchMetrics();
}

async function fetchMetrics() {
  if (!isAdmin() || metricsState.authBlocked) {
    revokeMetricsAccess();
    const err = new Error("仅管理员可查看设备资源");
    err.status = 403;
    throw err;
  }
  if (metricsState.loading) return metricsState.data;
  metricsState.loading = true;
  try {
    const data = await api("/api/system/metrics");
    if (!isAdmin() || metricsState.authBlocked) {
      revokeMetricsAccess();
      return null;
    }
    metricsState.data = data;
    metricsState.at = Date.now();
    renderSidebarMetrics();
    return data;
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) revokeMetricsAccess();
    throw err;
  } finally {
    metricsState.loading = false;
  }
}

function metricRingChip(mark, title, percent, tooltip) {
  return h(
    "span",
    {
      class: "usage-ring-chip",
      "data-metric": mark,
      title: tooltip,
    },
    usageRingSvg({ mark, title, first: percent, size: 22 }),
  );
}

function buildSidebarRings(data, prefs) {
  const rings = [];
  const ariaParts = [];

  if (prefs.cpu) {
    const pct = Math.round(data.cpu?.percent ?? 0);
    const cores = data.cpu?.cores ? ` · ${data.cpu.cores} 核` : "";
    rings.push(metricRingChip("cpu", "CPU", pct, `CPU ${pct}%${cores}`));
    ariaParts.push(`CPU ${pct}%`);
  }
  if (prefs.mem) {
    const pct = Math.round(data.memory?.percent ?? 0);
    const detail = data.memory?.totalBytes ? ` · ${formatBytes(data.memory.usedBytes)} / ${formatBytes(data.memory.totalBytes)}` : "";
    rings.push(metricRingChip("mem", "内存", pct, `内存 ${pct}%${detail}`));
    ariaParts.push(`内存 ${pct}%`);
  }
  if (prefs.disk && data.disk) {
    const pct = Math.round(data.disk.percent ?? 0);
    const detail = data.disk.totalBytes ? ` · ${formatBytes(data.disk.usedBytes)} / ${formatBytes(data.disk.totalBytes)}` : "";
    rings.push(metricRingChip("disk", "磁盘", pct, `磁盘 ${pct}%${detail}`));
    ariaParts.push(`磁盘 ${pct}%`);
  }
  if (prefs.load && Array.isArray(data.cpu?.loadAvg)) {
    const load1 = Number(data.cpu.loadAvg[0] ?? 0);
    const cores = Math.max(1, Number(data.cpu?.cores) || 1);
    const pct = Math.round(Math.min(100, (load1 / cores) * 100));
    rings.push(metricRingChip("load", "负载", pct, `系统负载 ${load1.toFixed(2)}（${cores} 核）`));
    ariaParts.push(`负载 ${load1.toFixed(2)}`);
  }
  if (prefs.process && data.process) {
    const rss = formatCompactBytes(data.process.rssBytes);
    const total = Number(data.memory?.totalBytes) || 0;
    const pct = total > 0 ? Math.round(Math.min(100, Math.max(2, (data.process.rssBytes / total) * 100))) : 15;
    rings.push(metricRingChip("process", "进程", pct, `服务进程 RSS ${formatBytes(data.process.rssBytes)}`));
    ariaParts.push(`进程 ${rss}`);
  }
  return { rings, ariaLabel: ariaParts.length ? `设备资源 ${ariaParts.join("，")}，点击查看详情` : "设备资源，点击查看详情" };
}

export function renderSidebarMetrics() {
  if (!ui.sysMetrics) return;
  const target = currentMetricsTarget();
  const prefs = sidebarMetricPrefs();
  const anyPrefOn = METRIC_ITEMS.some((m) => prefs[m.id]);
  const entry = target.remote ? remoteMetrics.get(target.serverId) : metricsState;
  const enabled = target.remote ? (anyPrefOn && !entry?.authBlocked) : isSidebarMetricsEnabled();
  const data = entry?.data;
  const updatedAt = entry?.at ?? 0;
  if (!enabled || !data) {
    ui.sysMetrics.hidden = true;
    fill(ui.sysMetrics);
    syncSideBottom();
    return;
  }

  const { rings, ariaLabel } = buildSidebarRings(data, prefs);
  if (rings.length === 0) {
    ui.sysMetrics.hidden = true;
    fill(ui.sysMetrics);
    syncSideBottom();
    return;
  }

  ui.sysMetrics.hidden = false;

  const cpuPct = Math.round(data.cpu?.percent ?? 0);
  const memPct = Math.round(data.memory?.percent ?? 0);
  const cpuLevel = metricLevel(data.cpu?.percent);
  const memLevel = metricLevel(data.memory?.percent);
  const loadText = Array.isArray(data.cpu?.loadAvg) ? data.cpu.loadAvg.map((v) => Number(v).toFixed(1)).join(" / ") : null;

  const metricTipRow = (mark, label, detail, valueText, pctForRing, level = "") =>
    h(
      "div",
      { class: "qt-metric-row" },
      h("span", { class: "qt-metric-ring", "aria-hidden": "true" }, usageRingSvg({ mark, title: label, first: pctForRing, size: 20 })),
      h("span", { class: "qt-name" }, label),
      h("span", { class: "qt-reset" }, detail),
      h("span", { class: `qt-pct ${level}`.trim() }, valueText),
    );

  const tipRows = [
    metricTipRow("cpu", "CPU", loadText ? `${data.cpu?.cores ?? 0} 核 · 负载 ${loadText}` : `${data.cpu?.cores ?? 0} 核`, `${cpuPct}%`, cpuPct, cpuLevel),
    metricTipRow("mem", "内存", `${formatBytes(data.memory?.usedBytes)} / ${formatBytes(data.memory?.totalBytes)}`, `${memPct}%`, memPct, memLevel),
  ];
  if (data.disk) {
    const diskPct = Math.round(data.disk.percent ?? 0);
    const diskLevel = metricLevel(data.disk.percent);
    tipRows.push(
      metricTipRow("disk", "磁盘", `${formatBytes(data.disk.usedBytes)} / ${formatBytes(data.disk.totalBytes)}`, `${diskPct}%`, diskPct, diskLevel),
    );
  }
  if (data.process) {
    const total = Number(data.memory?.totalBytes) || 0;
    const procPct = total > 0 ? Math.round(Math.min(100, Math.max(2, (data.process.rssBytes / total) * 100))) : 15;
    tipRows.push(
      metricTipRow("process", "服务进程", "RSS", formatBytes(data.process.rssBytes), procPct),
    );
  }

  const serverName = target.server?.name;
  const tipTitle = serverName ? (data.hostname && data.hostname !== serverName ? `${serverName} (${data.hostname})` : serverName) : (data.hostname || "当前设备");
  const footPrefix = serverName ? `${serverName} · ` : "";
  const tip = h(
    "div",
    { class: "quota-tip", id: "sys-metrics-detail", role: "tooltip" },
    h(
      "div",
      { class: "qt-agent" },
      h(
        "div",
        { class: "qt-head" },
        h("b", {}, tipTitle),
        h("span", { class: "qt-plan" }, `${platformLabel(data.platform)} · ${data.cpu?.cores ?? 0} 核`),
      ),
      tipRows,
    ),
    h("div", { class: "qt-foot" }, `${footPrefix}${relTime(updatedAt)}更新 · 点击查看详情`),
  );

  fill(
    ui.sysMetrics,
    h(
      "button",
      {
        class: "quota-btn usage-ring-strip",
        "aria-label": `${footPrefix}${ariaLabel}`,
        "aria-describedby": "sys-metrics-detail",
        onclick: (e) => {
          e.currentTarget?.blur?.();
          metricsState.onOpenDetail?.(target.serverId);
        },
      },
      rings,
    ),
    tip,
  );
  syncSideBottom();
}

function canPollSidebar() {
  if (!ui.sysMetrics?.isConnected) return false;
  const target = currentMetricsTarget();
  const anyPrefOn = METRIC_ITEMS.some((m) => sidebarMetricPrefs()[m.id]);
  if (target.remote) return anyPrefOn && !remoteMetricsEntry(target.serverId).authBlocked;
  return isSidebarMetricsEnabled() && !metricsState.authBlocked;
}

function scheduleSidebarPoll() {
  clearTimeout(metricsState.sidebarTimer);
  metricsState.sidebarTimer = 0;
  if (!canPollSidebar() || !isPageActive()) return;
  metricsState.sidebarTimer = setTimeout(() => {
    metricsState.sidebarTimer = 0;
    if (!canPollSidebar() || !isPageActive()) return;
    void fetchSidebarMetrics()
      .catch(() => {})
      .finally(() => {
        if (canPollSidebar() && isPageActive()) scheduleSidebarPoll();
      });
  }, SIDEBAR_POLL_MS);
}

export function stopSidebarMetrics(clearCache = false) {
  clearTimeout(metricsState.sidebarTimer);
  metricsState.sidebarTimer = 0;
  if (clearCache) {
    metricsState.data = null;
    metricsState.at = 0;
    remoteMetrics.clear();
  }
}

export function startSidebarMetrics(onOpenDetail) {
  if (typeof onOpenDetail === "function") metricsState.onOpenDetail = onOpenDetail;
  stopSidebarMetrics();
  metricsState.authBlocked = false;
  if (!canPollSidebar()) {
    renderSidebarMetrics();
    return;
  }
  if (!isPageActive()) return;
  void fetchSidebarMetrics()
    .catch(() => {})
    .finally(() => {
      if (canPollSidebar() && isPageActive()) scheduleSidebarPoll();
    });
}

function handleActiveChange() {
  renderSidebarMetrics();
  if (!isPageActive()) {
    stopSidebarMetrics();
    return;
  }
  if (!canPollSidebar()) return;
  const target = currentMetricsTarget();
  const at = target.remote ? remoteMetricsEntry(target.serverId).at : metricsState.at;
  if (Date.now() - at >= SIDEBAR_POLL_MS) {
    void fetchSidebarMetrics(target)
      .catch(() => {})
      .finally(() => {
        if (canPollSidebar() && isPageActive()) scheduleSidebarPoll();
      });
  } else {
    scheduleSidebarPoll();
  }
}

document.addEventListener("visibilitychange", handleActiveChange);
document.addEventListener("aim:shell-active", handleActiveChange);
document.addEventListener("aim:federation", () => {
  const target = currentMetricsTarget();
  if (!target.remote) return;
  const entry = remoteMetricsEntry(target.serverId);
  if (!entry.at && !entry.loading && !entry.authBlocked && getFederationState(target.serverId).status === "ready") {
    handleActiveChange();
  }
});

// ---------- 设置 → 服务维护页「设备资源」卡片 ----------

function sparklineSvg(points, key, level) {
  const width = 220;
  const height = 38;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("class", `metrics-spark ${level}`.trim());
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("preserveAspectRatio", "none");

  const values = (points ?? []).map((p) => Math.max(0, Math.min(100, Number(p?.[key]) || 0)));
  if (values.length < 2) {
    const y = values.length === 1 ? height - 3 - (values[0] / 100) * (height - 6) : height - 3;
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", "0");
    line.setAttribute("y1", y.toFixed(1));
    line.setAttribute("x2", String(width));
    line.setAttribute("y2", y.toFixed(1));
    line.setAttribute("class", "metrics-spark-line");
    svg.append(line);
    return svg;
  }

  const padY = 3;
  const innerH = height - padY * 2;
  const stepX = width / (values.length - 1);
  const coords = values.map((v, i) => [+(i * stepX).toFixed(1), +(height - padY - (v / 100) * innerH).toFixed(1)]);
  const linePath = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x},${y}`).join(" ");
  const areaPath = `${linePath} L${width},${height} L0,${height} Z`;

  const area = document.createElementNS(SVG_NS, "path");
  area.setAttribute("d", areaPath);
  area.setAttribute("class", "metrics-spark-area");

  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", linePath);
  path.setAttribute("class", "metrics-spark-line");

  svg.append(area, path);
  return svg;
}

export function createMetricsSection() {
  // 头部与侧栏显示勾选控件只创建一次，定时刷新仅替换 body 内容，避免交互控件丢失键盘焦点
  const hostTag = h("span", { class: "status-tag", hidden: true });
  const refreshBtn = h("button", { class: "btn small" }, "刷新");
  const head = h(
    "div",
    { class: "metrics-head" },
    h("h4", {}, "设备资源"),
    hostTag,
    h("span", { class: "grow" }),
    refreshBtn,
  );

  const initialPrefs = sidebarMetricPrefs();
  const itemCheckboxes = new Map();
  const pickerLabels = METRIC_ITEMS.map((item) => {
    const input = h("input", {
      type: "checkbox",
      checked: initialPrefs[item.id],
      onchange: () => setSidebarMetricPref(item.id, input.checked),
    });
    itemCheckboxes.set(item.id, input);
    return h("label", { class: "metrics-toggle", title: item.name }, input, item.label);
  });
  const pickerRow = h(
    "div",
    { class: "metrics-picker" },
    h("span", { class: "metrics-picker-label" }, "侧栏常驻显示"),
    h("div", { class: "metrics-picker-items" }, pickerLabels),
    h("span", { class: "metrics-picker-hint" }, "全部取消即隐藏侧栏，悬停仍看完整明细"),
  );

  const body = h("div", { class: "metrics-body" }, h("div", { class: "muted" }, "正在采集设备资源…"));
  const section = h("div", { class: "section metrics-section", "data-section": "metrics" }, head, body, pickerRow);

  let timer = 0;
  let fetching = false;
  let stopped = false;
  let errorMsg = null;

  const stopDetail = () => {
    stopped = true;
    clearTimeout(timer);
    timer = 0;
    document.removeEventListener("visibilitychange", onDetailActive);
    document.removeEventListener("aim:shell-active", onDetailActive);
  };

  const render = () => {
    const data = metricsState.data;
    const blocked = !isAdmin() || metricsState.authBlocked;
    const prefs = sidebarMetricPrefs();
    for (const item of METRIC_ITEMS) {
      const input = itemCheckboxes.get(item.id);
      if (!input) continue;
      input.checked = prefs[item.id];
      const unsupported = (item.id === "load" && data && !Array.isArray(data.cpu?.loadAvg)) || (item.id === "disk" && data && !data.disk);
      input.disabled = blocked || unsupported;
    }
    refreshBtn.disabled = fetching || blocked;
    refreshBtn.textContent = fetching ? "刷新中…" : "刷新";

    if (data) {
      hostTag.hidden = false;
      hostTag.textContent = `${data.hostname} · ${platformLabel(data.platform)} ${data.arch}`;
    } else {
      hostTag.hidden = true;
      hostTag.textContent = "";
    }

    if (!data) {
      fill(
        body,
        errorMsg
          ? h("div", { class: "error-text" }, errorMsg)
          : h("div", { class: "muted" }, "正在采集设备资源…"),
      );
      return;
    }

    const cpuPct = Number(data.cpu?.percent ?? 0);
    const memPct = Number(data.memory?.percent ?? 0);
    const cpuLevel = metricLevel(cpuPct);
    const memLevel = metricLevel(memPct);
    const loadText = Array.isArray(data.cpu?.loadAvg) ? data.cpu.loadAvg.map((v) => Number(v).toFixed(2)).join(" / ") : "当前系统不支持";

    const cpuCard = h(
      "div",
      { class: `metrics-card ${cpuLevel}`.trim() },
      h(
        "div",
        { class: "metrics-card-top" },
        h("span", { class: "metrics-card-title" }, "CPU 使用率"),
        h("strong", { class: "metrics-card-val" }, `${cpuPct.toFixed(1)}%`),
      ),
      h("div", { class: "metrics-bar" }, h("i", { style: { width: `${Math.max(1, Math.min(100, cpuPct))}%` } })),
      sparklineSvg(data.history, "cpuPercent", cpuLevel),
      h(
        "div",
        { class: "metrics-card-meta" },
        h("span", {}, `${data.cpu?.cores ?? 0} 核`),
        h("span", {}, `负载 ${loadText}`),
      ),
      data.cpu?.model ? h("div", { class: "metrics-card-sub", title: data.cpu.model }, data.cpu.model) : null,
    );

    const memCard = h(
      "div",
      { class: `metrics-card ${memLevel}`.trim() },
      h(
        "div",
        { class: "metrics-card-top" },
        h("span", { class: "metrics-card-title" }, "内存使用率"),
        h("strong", { class: "metrics-card-val" }, `${memPct.toFixed(1)}%`),
      ),
      h("div", { class: "metrics-bar" }, h("i", { style: { width: `${Math.max(1, Math.min(100, memPct))}%` } })),
      sparklineSvg(data.history, "memPercent", memLevel),
      h(
        "div",
        { class: "metrics-card-meta" },
        h("span", {}, `已用 ${formatBytes(data.memory?.usedBytes)} / ${formatBytes(data.memory?.totalBytes)}`),
        h("span", {}, `可用 ${formatBytes(data.memory?.availableBytes)}`),
      ),
      h("div", { class: "metrics-card-sub" }, `统计口径：${memSourceLabel(data.memory?.source)}`),
    );

    const footerItems = [];
    if (data.process) {
      footerItems.push(
        h(
          "div",
          { class: "metrics-kv" },
          h("span", { class: "metrics-k" }, "agent-loft 进程"),
          h("span", { class: "metrics-v" }, `RSS ${formatBytes(data.process.rssBytes)} · 堆 ${formatBytes(data.process.heapUsedBytes)}`),
        ),
      );
    }
    if (data.disk) {
      const diskLevel = metricLevel(data.disk.percent);
      footerItems.push(
        h(
          "div",
          { class: "metrics-kv" },
          h("span", { class: "metrics-k" }, "工作区磁盘"),
          h(
            "span",
            { class: `metrics-v ${diskLevel}`.trim(), title: data.disk.path },
            `已用 ${formatBytes(data.disk.usedBytes)} / ${formatBytes(data.disk.totalBytes)}（可用 ${formatBytes(data.disk.availableBytes)}，${data.disk.percent.toFixed(1)}%）`,
          ),
        ),
      );
    }

    fill(
      body,
      h("div", { class: "metrics-grid" }, cpuCard, memCard),
      footerItems.length ? h("div", { class: "metrics-foot" }, footerItems) : null,
      errorMsg ? h("div", { class: "error-text" }, errorMsg) : null,
    );
  };

  const scheduleNext = () => {
    clearTimeout(timer);
    timer = 0;
    if (stopped || metricsState.authBlocked || !isAdmin()) return;
    if (!section.isConnected) {
      stopDetail();
      return;
    }
    if (!isPageActive()) return;
    timer = setTimeout(() => {
      timer = 0;
      if (stopped || metricsState.authBlocked || !isAdmin()) return;
      if (!section.isConnected) {
        stopDetail();
        return;
      }
      if (isPageActive()) void poll(false);
    }, DETAIL_POLL_MS);
  };

  const poll = async (manual) => {
    if (stopped || fetching || metricsState.authBlocked || !isAdmin()) return;
    if (!section.isConnected) {
      stopDetail();
      return;
    }
    if (!manual && !isPageActive()) return;
    fetching = true;
    if (manual) render();
    try {
      await fetchMetrics();
      errorMsg = null;
    } catch (err) {
      errorMsg = err?.message || "获取设备资源失败";
      if (err?.status === 401 || err?.status === 403) stopDetail();
    } finally {
      fetching = false;
      if (section.isConnected) {
        render();
        if (!stopped && !metricsState.authBlocked && isAdmin()) scheduleNext();
      } else {
        stopDetail();
      }
    }
  };

  const onDetailActive = () => {
    if (!section.isConnected) {
      stopDetail();
      return;
    }
    if (!isPageActive()) {
      clearTimeout(timer);
      timer = 0;
      return;
    }
    if (!stopped && !metricsState.authBlocked && isAdmin()) void poll(false);
  };

  refreshBtn.onclick = () => void poll(true);
  document.addEventListener("visibilitychange", onDetailActive);
  document.addEventListener("aim:shell-active", onDetailActive);

  if (metricsState.data) render();
  queueMicrotask(() => {
    if (section.isConnected) void poll(false);
    else stopDetail();
  });

  return section;
}
