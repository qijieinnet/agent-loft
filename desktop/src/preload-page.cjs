// 注入到服务器页面（agent-loft 的 Web 界面）里的桥。页面检测到 window.agentLoftDesktop
// 就把系统通知、待处理数交给桌面端；v6+ 全窗口桌面端由 Web 端接管多服务器融合与红绿灯避让。
// 只暴露这几个受控函数，页面拿不到 Node / ipcRenderer。
const { contextBridge, ipcRenderer } = require("electron");

let openHandler = null;
ipcRenderer.on("page:open", (_e, key, extra) => openHandler?.(key, extra));

let quotaHandler = null;
ipcRenderer.on("page:quota-update", (_e, payload) => quotaHandler?.(payload));

let fullscreenState = false;
let fullscreenHandler = null;
ipcRenderer.on("page:fullscreen", (_e, on) => {
  fullscreenState = !!on;
  fullscreenHandler?.(fullscreenState);
});

let serversHandler = null;
ipcRenderer.on("page:servers", (_e, payload) => serversHandler?.(payload));

contextBridge.exposeInMainWorld("agentLoftDesktop", {
  /**
   * 2：额度由桌面端查；3：「更多」交给桌面端；4：「更多」回到页面里；5：服务器设置回到页面里；
   * 6：无顶栏全窗口模式，Web 端接管多服务器融合切换与 macOS 红绿灯避让。
   */
  version: 6,
  platform: process.platform,
  frameless: true,
  webServers: true,
  get fullscreen() {
    return fullscreenState;
  },
  /** 监听窗口进入/退出全屏（macOS 用于自动收起/恢复红绿灯安全区） */
  onFullscreen: (handler) => {
    fullscreenHandler = typeof handler === "function" ? handler : null;
    if (fullscreenHandler) ipcRenderer.send("page:fullscreen-want");
  },
  /** 监听桌面端同步并本地置换后的服务器目录（方案 A+） */
  onServers: (handler) => {
    serversHandler = typeof handler === "function" ? handler : null;
    if (serversHandler) ipcRenderer.send("page:servers-want");
  },
  /** 远端 iframe 在主窗口内完成报到/登录时通知桌面端按需刷新同步目录 */
  remoteReady: (url) => ipcRenderer.send("page:remote-ready", String(url ?? "")),
  /** @param {{ key: string, server?: string, serverName?: string, title: string, body: string, tag: string }} notice */
  notify: (notice) => ipcRenderer.send("page:notify", notice),
  /** @param {{ server?: string, tag: string }} notice */
  clearNotice: (notice) => ipcRenderer.send("page:notify-clear", notice),
  /** @param {{ pending: { id: string, key: string, title: string, conv: string }[], busy: number }} state */
  setState: (state) => ipcRenderer.send("page:state", state),
  /** 老版本页面自己查了额度报上来用的 */
  setQuota: (quotas) => ipcRenderer.send("page:quota", quotas),
  /** 兼容老版本 Web 页面的额度推送接口 */
  onQuota: (handler) => {
    quotaHandler = typeof handler === "function" ? handler : null;
    if (quotaHandler) ipcRenderer.send("page:quota-want");
  },
  refreshQuota: () => ipcRenderer.send("page:quota-refresh"),
  /** 页面上把服务端端口改了：请桌面端把这台服务器的地址换成新的（只换端口）并重新打开 */
  serverMoved: (url) => ipcRenderer.send("page:moved", String(url)),
  /** 点了通知 / 菜单栏里的待处理项时，跳到对应服务器和会话。重复注册只保留最后一个。 */
  onOpen: (handler) => {
    openHandler = typeof handler === "function" ? handler : null;
  },
});
