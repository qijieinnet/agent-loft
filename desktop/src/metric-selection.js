// 设备资源始终属于单台服务器，圆环始终表示已用率。
export const METRIC_CHOICES = [
  { id: "cpu", label: "CPU", field: "cpu" },
  { id: "mem", label: "内存", field: "memory" },
  { id: "disk", label: "磁盘", field: "disk" },
];

export function canReadMetrics(s) {
  return s.status === "online" && s.isAdmin === true && !s.metricsForbidden && !s.metricsUnsupported;
}

export function metricTargets(servers, items, popoverOpen) {
  const selected = new Set(items);
  return servers.filter(s => canReadMetrics(s) &&
    (popoverOpen || METRIC_CHOICES.some(({ id }) => selected.has(s.id + ":" + id))));
}

export function metricBars(servers, items = []) {
  const byId = new Map(servers.map(s => [s.id, s]));
  const bars = [];
  for (const key of new Set(items)) {
    const [serverId, metric, extra] = key.split(":");
    const server = byId.get(serverId);
    const choice = METRIC_CHOICES.find(c => c.id === metric);
    if (serverId === "*" || extra !== undefined || !choice || !server || !canReadMetrics(server)) continue;
    const percent = server.metrics?.[choice.field]?.percent;
    if (!Number.isFinite(percent)) continue;
    bars.push({
      key: JSON.stringify(["metric", serverId, metric]),
      kind: "metric",
      metric,
      ring: Math.round(Math.max(0, Math.min(100, percent))),
    });
  }
  return bars;
}
