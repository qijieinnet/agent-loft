// 所有窗口共用一份服务器顺序。窗口只保存归属，设置页仍可调整完整列表。
export function tabIndex(order, members, id, slot) {
  const rest = order.filter(key => key !== id);
  const siblings = rest.filter(key => members.has(key));
  if (!Number.isInteger(slot) || slot < 0 || slot > siblings.length || !siblings.length) return -1;
  if (slot === siblings.length) return rest.indexOf(siblings.at(-1)) + 1;
  return rest.indexOf(siblings[slot]);
}

// 拖走当前标签后优先切到右邻，没有右邻时选左邻。
export function takeTab(group, order, id) {
  const tabs = order.filter(key => group.tabs.has(key));
  const i = tabs.indexOf(id);
  if (i < 0) return;
  group.tabs.delete(id);
  if (group.activeId === id) group.activeId = tabs[i + 1] ?? tabs[i - 1] ?? null;
}

// 标签栏用 CSS 像素，窗口和 WebContentsView 的布局用 DIP。
export function tabBarHeight(height, zoom) {
  return Math.max(32, Math.round(height * zoom));
}

// 从前往后做命中测试。前景窗口的内容区会遮挡后面的标签栏。
export function dropTarget(windows, point, barHeight) {
  for (const { group, bounds, content, zoom = 1 } of windows) {
    if (point.x < bounds.x || point.x >= bounds.x + bounds.width ||
        point.y < bounds.y || point.y >= bounds.y + bounds.height) continue;
    const x = (point.x - content.x) / zoom;
    const y = point.y - content.y;
    if (x < 0 || x >= content.width / zoom || y < 0 || y >= tabBarHeight(barHeight, zoom)) return null;
    const rects = group.tabRects;
    const i = rects.findIndex(rect => x < (rect.left + rect.right) / 2);
    const slot = i < 0 ? group.tabs.size : i;
    const marker = i < 0 ? rects.at(-1)?.right ?? x : rects[i].left;
    return { group, slot, marker };
  }
  return null;
}

// 在松手的显示器内打开窗口，包含左侧或上方的负坐标显示器。
export function detachedBounds(point, size, area, source) {
  // 优先露出原窗口的标签栏，让新窗口的单个标签能直接拖回。
  if (source && source.x < area.x + area.width && source.x + source.width > area.x &&
      source.y >= area.y && source.y < area.y + area.height) {
    const top = source.y + 60;
    const remaining = area.y + area.height - top;
    if (top > area.y && remaining >= 500) area = { ...area, y: top, height: remaining };
    else if (source.y - area.y >= 500) area = { ...area, height: source.y - area.y };
  }
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  const x = Math.max(area.x, Math.min(point.x - 128, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(point.y - 20, area.y + area.height - height));
  return { x, y, width, height };
}
