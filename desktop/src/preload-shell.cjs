// 桌面端本地页面（独立设置/用量窗、主窗口兜底/向导页、菜单栏面板）用的桥。
const { contextBridge, ipcRenderer, webFrame } = require("electron");

contextBridge.exposeInMainWorld("loft", {
  /** darwin / win32 / linux：界面按平台换说法和样式 */
  platform: process.platform,
  zoomFactor: () => webFrame.getZoomFactor(),
  state: () => ipcRenderer.invoke("shell:state"),
  onState: (handler) => ipcRenderer.on("shell:state", (_e, state) => handler(state)),
  /** 让设置窗口滚动或弹出指定内容（如 "add" / "update"） */
  onShow: (handler) => ipcRenderer.on("shell:show", (_e, what) => handler(what)),
  call: (method, ...args) => ipcRenderer.invoke("shell:call", method, ...args),
});
