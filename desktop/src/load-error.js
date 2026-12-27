// 桌面端页面 / 授权弹窗加载失败的可读错误页与重试处理（无 Electron 依赖，便于单测）。

export const LOCAL_NETWORK_PRIVACY_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork";

const HTML_ESCAPE = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch]);
}

export function normalizeErrorName(message) {
  return String(message ?? "").trim().replace(/^net::/i, "");
}

/** macOS 上 -109 / ERR_ADDRESS_UNREACHABLE 通常是系统「本地网络」权限未授予 */
export function isLocalNetworkError({ code, message, platform = process.platform } = {}) {
  if (platform !== "darwin") return false;
  const errorName = normalizeErrorName(message);
  return Number(code) === -109 || errorName === "ERR_ADDRESS_UNREACHABLE";
}

export function isLoopbackUrl(url) {
  try {
    const { hostname } = new URL(url);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

/** 把 Chromium 的 did-fail-load 错误码转成用户可读的原因与引导信息 */
export function describeLoadFailure({ code, message, url = "", platform = process.platform } = {}) {
  const num = Number(code);
  const errorName = normalizeErrorName(message);
  if (isLocalNetworkError({ code: num, message: errorName, platform }) && !isLoopbackUrl(url)) {
    return {
      title: "需要「本地网络」权限",
      reason: "macOS 阻止了局域网连接，开启权限后重试即可恢复。",
      localNetwork: true,
      code: num,
      errorName: errorName || "ERR_ADDRESS_UNREACHABLE",
      hintSteps: ["系统设置", "隐私与安全性", "本地网络", "开启 Agent Loft"],
    };
  }
  if (num === -109 || errorName === "ERR_ADDRESS_UNREACHABLE") {
    return {
      title: "无法访问该地址",
      reason: "当前网络无法到达目标地址，请确认设备与服务器处于同一可达网络。",
      localNetwork: false,
      code: num,
      errorName: errorName || "ERR_ADDRESS_UNREACHABLE",
      hintSteps: [],
    };
  }
  if (num === -102 || errorName === "ERR_CONNECTION_REFUSED") {
    return {
      title: "连接被拒绝",
      reason: "目标端口未响应，请确认服务端已启动且端口地址正确。",
      localNetwork: false,
      code: num,
      errorName: errorName || "ERR_CONNECTION_REFUSED",
      hintSteps: [],
    };
  }
  if (num === -105 || errorName === "ERR_NAME_NOT_RESOLVED") {
    return {
      title: "域名无法解析",
      reason: "找不到该域名对应的地址，请检查拼写或当前 DNS 设置。",
      localNetwork: false,
      code: num,
      errorName: errorName || "ERR_NAME_NOT_RESOLVED",
      hintSteps: [],
    };
  }
  if (num === -118 || num === -7 || errorName === "ERR_CONNECTION_TIMED_OUT" || errorName === "ERR_TIMED_OUT") {
    return {
      title: "连接超时",
      reason: "服务器长时间未响应，请检查网络连通性或稍后重试。",
      localNetwork: false,
      code: num,
      errorName: errorName || "ERR_CONNECTION_TIMED_OUT",
      hintSteps: [],
    };
  }
  if (num === -106 || errorName === "ERR_INTERNET_DISCONNECTED") {
    return {
      title: "网络已断开",
      reason: "当前设备未连接到网络，恢复网络后重试即可。",
      localNetwork: false,
      code: num,
      errorName: errorName || "ERR_INTERNET_DISCONNECTED",
      hintSteps: [],
    };
  }
  if ((num <= -200 && num >= -299) || errorName.startsWith("ERR_CERT_")) {
    return {
      title: "证书不受信任",
      reason: "HTTPS 证书校验未通过，请检查服务器证书配置。",
      localNetwork: false,
      code: num,
      errorName: errorName || "ERR_CERT_AUTHORITY_INVALID",
      hintSteps: [],
    };
  }
  return {
    title: "页面加载失败",
    reason: "连接服务器时发生错误，请检查地址和网络后重试。",
    localNetwork: false,
    code: Number.isFinite(num) ? num : 0,
    errorName,
    hintSteps: [],
  };
}

function isNavigableHttpUrl(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function formatDisplayUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete("allow-embed");
    const qs = u.searchParams.toString();
    const pathPart = u.pathname === "/" && !qs ? "" : u.pathname;
    return `${u.origin}${pathPart}${qs ? `?${qs}` : ""}`;
  } catch {
    return String(rawUrl ?? "");
  }
}

/** 生成与桌面端浅/深色风格一致的自包含错误页（供授权弹窗和独立窗口使用） */
export function renderLoadErrorHtml({ url = "", code, message, platform = process.platform, kind = "auth-popup", serverName = "" } = {}) {
  const info = describeLoadFailure({ code, message, url, platform });
  const displayUrl = formatDisplayUrl(url);
  const heading = info.localNetwork
    ? info.title
    : kind === "auth-popup"
      ? `授权页${info.title}`
      : serverName
        ? `连不上「${serverName}」`
        : info.title;
  const codeBadge = [Number.isFinite(info.code) && info.code !== 0 ? String(info.code) : "", info.errorName].filter(Boolean).join(" · ");
  const iconSvg = info.localNetwork
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.6-2.9 8.6-7 10-4.1-1.4-7-5.4-7-10V6l7-3Z"/><path d="M9.5 12.5a3.5 3.5 0 0 1 5 0"/><path d="M7.5 10.5a6.3 6.3 0 0 1 9 0"/><circle cx="12" cy="15.2" r="1" fill="currentColor" stroke="none"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><circle cx="12" cy="16.2" r="0.9" fill="currentColor" stroke="none"/></svg>';

  const stepsHtml = info.localNetwork
    ? `<div class="guide-card" aria-label="权限开启路径">
        <div class="steps">
          <span class="step">系统设置</span>
          <span class="chev" aria-hidden="true">›</span>
          <span class="step">隐私与安全性</span>
          <span class="chev" aria-hidden="true">›</span>
          <span class="step">本地网络</span>
          <span class="chev" aria-hidden="true">›</span>
          <span class="step toggle-step"><span>Agent Loft</span><span class="mini-switch" aria-hidden="true"><i></i></span></span>
        </div>
      </div>`
    : "";

  const settingsBtn = info.localNetwork
    ? '<button type="button" class="btn" id="open-settings">打开本地网络设置</button>'
    : "";
  const closeBtn = kind === "auth-popup"
    ? '<button type="button" class="btn ghost" id="close-win">关闭</button>'
    : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(heading)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --fg: #1d1d1f;
      --fg-2: #6e6e73;
      --bg: #fafafa;
      --card: #ffffff;
      --chip: #f3f4f6;
      --line: rgba(0, 0, 0, 0.09);
      --hover: rgba(0, 0, 0, 0.05);
      --accent: #2f7cf6;
      --warn: #e8900c;
      --bad: #e5484d;
      --ok: #22a55a;
      --font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --fg: #f5f5f7;
        --fg-2: #a1a1a6;
        --bg: #18181a;
        --card: #222225;
        --chip: #2c2c30;
        --line: rgba(255, 255, 255, 0.11);
        --hover: rgba(255, 255, 255, 0.07);
        --accent: #4b8ef8;
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      height: 100%;
      background: var(--bg);
      color: var(--fg);
      font: 13.5px/1.5 var(--font);
      -webkit-font-smoothing: antialiased;
    }
    body {
      display: grid;
      place-items: center;
      padding: 28px 20px;
    }
    .box {
      width: 100%;
      max-width: 480px;
      text-align: center;
    }
    .icon {
      width: 56px;
      height: 56px;
      margin: 0 auto 16px;
      border-radius: 16px;
      display: grid;
      place-items: center;
      color: ${info.localNetwork ? "var(--warn)" : "var(--bad)"};
      background: color-mix(in srgb, ${info.localNetwork ? "var(--warn)" : "var(--bad)"} 13%, transparent);
    }
    .icon svg { width: 28px; height: 28px; }
    h1 {
      margin: 0;
      font-size: 19px;
      font-weight: 650;
      letter-spacing: -0.015em;
    }
    .reason {
      margin: 8px 0 0;
      color: var(--fg-2);
    }
    .meta {
      margin: 14px auto 0;
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 6px 8px;
      max-width: 100%;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      max-width: 100%;
      padding: 3px 10px;
      border-radius: 8px;
      background: var(--chip);
      border: 1px solid var(--line);
      color: var(--fg-2);
      font: 11.5px/1.4 ui-monospace, "SF Mono", Menlo, monospace;
      word-break: break-all;
    }
    .pill.code {
      color: ${info.localNetwork ? "var(--warn)" : "var(--bad)"};
      background: color-mix(in srgb, ${info.localNetwork ? "var(--warn)" : "var(--bad)"} 10%, transparent);
      border-color: transparent;
      flex: none;
    }
    .guide-card {
      margin: 18px auto 0;
      padding: 12px 14px;
      border-radius: 12px;
      background: var(--card);
      border: 1px solid var(--line);
    }
    .steps {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    .step {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 9px;
      border-radius: 7px;
      background: var(--chip);
      font-size: 12px;
      font-weight: 500;
      color: var(--fg);
    }
    .toggle-step {
      background: color-mix(in srgb, var(--ok) 12%, transparent);
      color: var(--fg);
    }
    .mini-switch {
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      width: 24px;
      height: 14px;
      padding: 2px;
      border-radius: 999px;
      background: var(--ok);
    }
    .mini-switch i {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: #fff;
      display: block;
    }
    .chev {
      color: var(--fg-2);
      font-size: 13px;
      opacity: 0.7;
    }
    .actions {
      margin-top: 22px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 8px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 32px;
      padding: 0 14px;
      border-radius: 8px;
      font: 500 13px/1 var(--font);
      color: var(--fg);
      background: var(--card);
      border: 1px solid var(--line);
      cursor: pointer;
    }
    .btn:hover:not(:disabled) { background: var(--hover); }
    .btn.primary {
      background: var(--accent);
      border-color: transparent;
      color: #fff;
    }
    .btn.primary:hover:not(:disabled) { filter: brightness(1.08); }
    .btn.ghost {
      background: transparent;
      color: var(--fg-2);
    }
    .btn:disabled { opacity: 0.65; cursor: default; }
    .spin {
      width: 13px;
      height: 13px;
      border: 2px solid currentColor;
      border-right-color: transparent;
      border-radius: 50%;
      display: none;
      animation: rot 0.7s linear infinite;
    }
    .btn.loading .spin { display: inline-block; }
    @keyframes rot { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <main class="box">
    <div class="icon" aria-hidden="true">${iconSvg}</div>
    <h1>${escapeHtml(heading)}</h1>
    <p class="reason">${escapeHtml(info.reason)}</p>
    <div class="meta">
      ${displayUrl ? `<span class="pill" title="${escapeHtml(url)}">${escapeHtml(displayUrl)}</span>` : ""}
      ${codeBadge ? `<span class="pill code">${escapeHtml(codeBadge)}</span>` : ""}
    </div>
    ${stepsHtml}
    <div class="actions">
      <button type="button" class="btn primary" id="retry"><span class="spin" aria-hidden="true"></span><span id="retry-label">重试</span></button>
      ${settingsBtn}
      ${closeBtn}
    </div>
  </main>
  <script>
    const retryBtn = document.getElementById("retry");
    const retryLabel = document.getElementById("retry-label");
    retryBtn?.addEventListener("click", () => {
      retryBtn.disabled = true;
      retryBtn.classList.add("loading");
      if (retryLabel) retryLabel.textContent = "正在重试…";
      location.hash = "retry-" + Date.now();
    });
    document.getElementById("open-settings")?.addEventListener("click", () => {
      location.hash = "open-local-network-" + Date.now();
    });
    document.getElementById("close-win")?.addEventListener("click", () => {
      window.close();
    });
  </script>
</body>
</html>`;
}

/**
 * 在 WebContents 上监听 did-fail-load：
 * 加载失败时渲染可读错误页（含 macOS「本地网络」权限引导）并响应页面内「重试」与「打开设置」。
 * 仅在当前确实停留在自身错误页（data:text/html）时才响应 hash 指令，避免第三方网页伪造触发。
 */
export function attachLoadErrorHandler(
  wc,
  { initialUrl = "", kind = "auth-popup", serverName = "", platform = process.platform, openLocalNetworkSettings } = {},
) {
  let retryUrl = isNavigableHttpUrl(initialUrl) ? initialUrl : "";
  let showingError = false;
  let disposed = false;

  function onStartNavigation(_e, navUrl, _isInPlace, isMainFrame) {
    if (disposed || !isMainFrame) return;
    if (isNavigableHttpUrl(navUrl)) {
      retryUrl = navUrl;
      showingError = false;
    }
  }

  function onFailLoad(_e, code, message, failedUrl, isMainFrame) {
    if (disposed || !isMainFrame || code === -3) return;
    const rawFailed = String(failedUrl ?? "");
    if (rawFailed.startsWith("data:")) return;
    if (isNavigableHttpUrl(rawFailed)) retryUrl = rawFailed;
    const targetUrl = retryUrl || rawFailed;
    showingError = true;
    const html = renderLoadErrorHtml({ url: targetUrl, code, message, platform, kind, serverName });
    if (!wc.isDestroyed()) {
      void wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
    }
  }

  function onFinishLoad() {
    if (disposed || wc.isDestroyed()) return;
    const cur = typeof wc.getURL === "function" ? String(wc.getURL() ?? "") : "";
    if (isNavigableHttpUrl(cur)) {
      retryUrl = cur;
      showingError = false;
    }
  }

  function onInPageNavigate(_e, navUrl) {
    if (disposed || !showingError || wc.isDestroyed()) return;
    const raw = String(navUrl ?? "");
    if (!raw.startsWith("data:text/html")) return;
    const hashIndex = raw.indexOf("#");
    if (hashIndex < 0) return;
    const action = raw.slice(hashIndex + 1);
    if (action === "retry" || action.startsWith("retry-")) {
      if (!isNavigableHttpUrl(retryUrl)) return;
      showingError = false;
      void wc.loadURL(retryUrl).catch(() => {});
    } else if (action === "open-local-network" || action.startsWith("open-local-network-")) {
      openLocalNetworkSettings?.();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    wc.removeListener("did-start-navigation", onStartNavigation);
    wc.removeListener("did-fail-load", onFailLoad);
    wc.removeListener("did-finish-load", onFinishLoad);
    wc.removeListener("did-navigate-in-page", onInPageNavigate);
    wc.removeListener("destroyed", dispose);
  }

  wc.on("did-start-navigation", onStartNavigation);
  wc.on("did-fail-load", onFailLoad);
  wc.on("did-finish-load", onFinishLoad);
  wc.on("did-navigate-in-page", onInPageNavigate);
  wc.once("destroyed", dispose);

  return { dispose };
}
