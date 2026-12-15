// 侧边设备资源详情面板：悬停在主菜单栏面板的某台服务器设备资源条上时，在旁弹出完整明细。

const $root = document.getElementById("root");
const call = (method, ...args) => window.loft.call(method, ...args);
let state = null;

function pctRow(label, percent, metaLeft, metaRight, sub) {
  if (!Number.isFinite(percent)) return null;
  const pct = Math.max(0, Math.min(100, percent));
  const level = pct >= 90 ? "bad" : pct >= 75 ? "warn" : "";
  return h(
    "div",
    { class: `detail-item ${level}`.trim() },
    h(
      "div",
      { class: "detail-line" },
      h("span", { class: "label" }, label),
      h("span", { class: "pct" }, `${Number(pct.toFixed(1))}%`),
    ),
    h("div", { class: "bar" }, h("i", { style: { width: `${Math.max(pct, pct ? 2 : 0)}%` } })),
    metaLeft || metaRight
      ? h(
          "div",
          { class: "detail-meta" },
          h("span", {}, metaLeft || ""),
          h("span", {}, metaRight || ""),
        )
      : null,
    sub ? h("div", { class: "detail-sub", title: sub }, sub) : null,
  );
}

function render() {
  if (!state?.metricDetailId) return;
  const s = state.servers.find((x) => x.id === state.metricDetailId);
  if (!s || s.status !== "online" || !s.isAdmin || !s.metrics) return;
  const { cpu, memory, disk, process } = s.metrics;
  const load =
    Array.isArray(cpu.loadAvg) && cpu.loadAvg.length === 3 && cpu.loadAvg.every(Number.isFinite)
      ? cpu.loadAvg.map((v) => v.toFixed(1)).join(" / ")
      : null;
  const rss = process?.rssBytes;
  const heap = process?.heapUsedBytes;

  fill(
    $root,
    h(
      "div",
      { class: "detail-card" },
      h(
        "div",
        { class: "detail-head" },
        serverIcon(s, "av"),
        h(
          "div",
          { class: "detail-title" },
          h("div", { class: "name" }, s.name),
          h("div", { class: "sub" }, s.metricsAt ? `设备资源 · ${agoText(s.metricsAt)}更新` : "设备资源"),
        ),
      ),
      pctRow(
        "CPU",
        cpu.percent,
        Number.isFinite(cpu.cores) ? `${cpu.cores} 核` : "",
        load ? `负载 ${load}` : "",
        cpu.model || "",
      ),
      pctRow(
        "内存",
        memory.percent,
        `已用 ${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`,
        Number.isFinite(memory.availableBytes) ? `可用 ${formatBytes(memory.availableBytes)}` : "",
      ),
      disk
        ? pctRow(
            "磁盘",
            disk.percent,
            Number.isFinite(disk.usedBytes) && Number.isFinite(disk.totalBytes)
              ? `已用 ${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`
              : "",
            Number.isFinite(disk.availableBytes) ? `可用 ${formatBytes(disk.availableBytes)}` : "",
          )
        : null,
      Number.isFinite(rss)
        ? h(
            "div",
            { class: "detail-foot" },
            h("span", {}, "服务进程"),
            h(
              "span",
              {},
              Number.isFinite(heap) ? `RSS ${formatBytes(rss)} · 堆 ${formatBytes(heap)}` : `RSS ${formatBytes(rss)}`,
            ),
          )
        : null,
    ),
  );
  requestAnimationFrame(() => void call("metricDetailResize", $root.getBoundingClientRect().height));
}

window.loft.onState((s) => {
  state = s;
  render();
});
window.loft.state().then((s) => {
  state = s;
  render();
});
setInterval(render, 30_000);
