// Windows 底部任务栏贴边状态条的位置与尺寸计算（纯函数，便于单测）。

const ITEM_WIDTH = 28;
const ITEM_GAP = 4;
const PAD_X = 8;
const MIN_HEIGHT = 30;
const MAX_HEIGHT = 40;
const EDGE_MARGIN = 10;
const DEFAULT_RIGHT_RESERVE = 260;

/** 按圆环数量计算贴边状态条宽度 */
export function computeWinWidgetSize(count, display) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n === 0) return { width: 0, height: 0 };
  const bounds = display?.bounds ?? { x: 0, y: 0, width: 1920, height: 1080 };
  const workArea = display?.workArea ?? bounds;
  const bottomBarHeight = bounds.y + bounds.height - (workArea.y + workArea.height);
  const height = bottomBarHeight >= 24
    ? Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, bottomBarHeight - 8))
    : 34;
  const width = PAD_X * 2 + n * ITEM_WIDTH + Math.max(0, n - 1) * ITEM_GAP;
  return { width, height };
}

/**
 * 计算 Windows 任务栏贴边状态条的目标屏幕坐标：
 * - 常规底部任务栏（Win10/11）：垂直居中贴合在任务栏高度内，可选左下角或右下角（右下角尽量避让系统托盘区）；
 * - 任务栏自动隐藏或不在底部：紧贴工作区左下角或右下角底部边缘。
 * @param {{
 *   count: number,
 *   corner: "bottom-left" | "bottom-right",
 *   display: { bounds: Electron.Rectangle, workArea: Electron.Rectangle },
 *   trayBounds?: Electron.Rectangle | null,
 * }} params
 */
export function computeWinWidgetBounds({ count, corner = "bottom-left", display, trayBounds = null }) {
  const { width, height } = computeWinWidgetSize(count, display);
  if (!width || !height || !display?.bounds || !display?.workArea) return null;

  const { bounds, workArea } = display;
  const bottomBarHeight = bounds.y + bounds.height - (workArea.y + workArea.height);
  const hasBottomTaskbar = bottomBarHeight >= 24;

  const minX = bounds.x + EDGE_MARGIN;
  const maxX = Math.max(minX, bounds.x + bounds.width - width - EDGE_MARGIN);

  let x;
  if (corner === "bottom-right") {
    if (hasBottomTaskbar) {
      const trayValid =
        trayBounds &&
        trayBounds.width > 0 &&
        trayBounds.height > 0 &&
        trayBounds.x >= bounds.x + bounds.width / 2 &&
        trayBounds.x <= bounds.x + bounds.width;
      const desired = trayValid
        ? trayBounds.x - width - 16
        : bounds.x + bounds.width - DEFAULT_RIGHT_RESERVE - width;
      x = Math.min(maxX, Math.max(minX, Math.round(desired)));
    } else {
      x = Math.max(workArea.x + EDGE_MARGIN, workArea.x + workArea.width - width - EDGE_MARGIN);
    }
  } else {
    x = hasBottomTaskbar ? minX : workArea.x + EDGE_MARGIN;
  }

  const y = hasBottomTaskbar
    ? workArea.y + workArea.height + Math.round((bottomBarHeight - height) / 2)
    : workArea.y + workArea.height - height - EDGE_MARGIN;

  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** 生成用于托盘悬停提示与无障碍标签的简洁描述 */
export function describeTrayBar(bar, serversById = new Map()) {
  if (!bar) return "Agent Loft";
  if (bar.kind === "metric") {
    let serverId = bar.serverId ?? "";
    if (!serverId && typeof bar.key === "string") {
      try {
        const parsed = JSON.parse(bar.key);
        if (Array.isArray(parsed) && parsed[0] === "metric") serverId = String(parsed[1] ?? "");
      } catch {
        // 忽略非法 key
      }
    }
    const serverName = serverId ? serversById.get(serverId)?.name : "";
    const metricLabel = { cpu: "CPU", mem: "内存", disk: "磁盘" }[bar.metric] ?? bar.metric;
    const prefix = serverName ? `${serverName} · ` : "";
    return `${prefix}${metricLabel} ${Math.round(bar.ring)}%`;
  }
  const agentLabel = { claude: "Claude", codex: "Codex", agy: "Antigravity" }[bar.agent] ?? bar.agent;
  if ("ring" in bar) return `${agentLabel} ${Math.round(bar.ring)}%`;
  return `${agentLabel} 5h ${Math.round(bar.top)}% · 7d ${Math.round(bar.bottom)}%`;
}
