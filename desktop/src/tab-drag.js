// 标签在原窗口里保持指针捕获。主进程按窗口内容区的屏幕坐标找到落点，
// 预览窗口不接收鼠标、不抢焦点，松手时才真正移动服务器视图。
import { BrowserWindow } from "electron";
import { dropTarget } from "./tab-layout.js";
import { store } from "./store.js";

function previewFor(id) {
  const server = store.server(id);
  const name = [server.icon, server.name].filter(Boolean).join(" ").replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  const preview = new BrowserWindow({
    width: 184, height: 36, frame: false, transparent: true, show: false, focusable: false,
    resizable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
  });
  preview.setIgnoreMouseEvents(true);
  const html = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>
      body { margin: 2px; padding: 0 12px; border-radius: 9px; background: #2774e5; color: white;
        font: 500 13px/32px system-ui; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    </style>${name}`;
  void preview.loadURL("data:text/html;charset=utf-8;base64," + Buffer.from(html).toString("base64")).catch(() => {});
  return preview;
}

export function createTabDrag(windows, barHeight, moveTab) {
  let drag = null;

  function indicate(target) {
    const previous = drag.target;
    if (previous && previous.group !== target?.group && !previous.group.shellView.webContents.isDestroyed()) {
      previous.group.shellView.webContents.send("shell:tab-marker", null);
    }
    if (target && (previous?.group !== target.group || previous.marker !== target.marker)) {
      target.group.shellView.webContents.send("shell:tab-marker", target.marker);
    }
    drag.target = target;
  }

  function cancel(group) {
    if (!drag || (group && drag.source !== group && drag.target?.group !== group)) return;
    indicate(null);
    if (drag.preview && !drag.preview.isDestroyed()) drag.preview.destroy();
    drag = null;
  }

  function handle(source, phase, id, x, y) {
    // 失焦、关闭或重载会在主进程取消拖动，之后到达的移动和松手事件必须忽略。
    if (phase === "start") {
      cancel();
      if (source.tabs.has(id)) drag = { source, id, preview: null, target: null };
      return;
    }
    if (drag?.source !== source || drag.id !== id) return;
    if (phase === "cancel") return cancel();
    if (phase === "inside") {
      indicate(null);
      drag.preview?.hide();
      return;
    }
    if (!source.tabs.has(id) || !Number.isFinite(x) || !Number.isFinite(y)) return cancel(source);
    if (phase !== "move" && phase !== "drop") return;
    const origin = source.win.getContentBounds();
    const zoom = source.shellView.webContents.getZoomFactor();
    const point = { x: Math.round(origin.x + x * zoom), y: Math.round(origin.y + y * zoom) };
    const candidates = windows
      .filter(({ win }) => !win.isDestroyed() && win.isVisible() && !win.isMinimized())
      .map(group => ({
        group, bounds: group.win.getBounds(), content: group.win.getContentBounds(),
        zoom: group.shellView.webContents.getZoomFactor(),
      }));
    const target = dropTarget(candidates, point, barHeight);
    if (phase === "drop") {
      cancel();
      if (target?.group !== source) moveTab(source, id, target?.group, target?.slot, point);
      return;
    }
    // 指针在标签栏边缘反复进出时只创建一次预览窗口。
    drag.preview ??= previewFor(id);
    drag.preview.setPosition(point.x + 10, point.y + 12);
    if (!drag.preview.isVisible()) drag.preview.showInactive();
    indicate(target);
  }

  return { handle, cancel };
}
