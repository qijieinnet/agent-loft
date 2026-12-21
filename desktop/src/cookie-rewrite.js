// 桌面端跨站 iframe 响应头适配（纯函数，无 Electron 依赖，可直接单测）：
// 1. Cookie 适配：主入口（如 http://127.0.0.1:8800）通过 Web 融合模式嵌入远端 HTTPS 服务器
//    （如 https://agents.fewero.com）时，Chromium 会拦截跨站 iframe 的 SameSite=Lax 及未显式声明
//    SameSite 的 Cookie（如部分 Cloudflare Access 网关 Cookie）。此处对非主入口 HTTPS 响应自动
//    补齐为 SameSite=None; Secure。
// 2. 嵌入放行（方案 A+）：仅对桌面端已授权目录内的远端服务器，自动放行被本机主入口嵌入
//    （改写主入口 frame-src 与远端 frame-ancestors / X-Frame-Options），免去逐台修改 embedders。

function patchCookieForCrossSite(cookie) {
  if (typeof cookie !== "string" || !cookie.trim()) return null;
  if (/;\s*SameSite=Strict\b/i.test(cookie)) return null;
  if (/;\s*SameSite=None\b/i.test(cookie)) {
    if (/;\s*Secure\b/i.test(cookie)) return null;
    return `${cookie}; Secure`;
  }
  let patched;
  if (/;\s*SameSite=Lax\b/i.test(cookie)) {
    patched = cookie.replace(/;\s*SameSite=Lax\b/i, "; SameSite=None");
  } else if (/;\s*SameSite=/i.test(cookie)) {
    return null;
  } else {
    // 未显式声明 SameSite 时，现代 Chromium 默认按 Lax 拦截跨站 iframe
    patched = `${cookie}; SameSite=None`;
  }
  if (!/;\s*Secure\b/i.test(patched)) patched += "; Secure";
  return patched;
}

export function rewriteCrossSiteCookieHeaders(urlString, ownOrigin, responseHeaders) {
  if (!responseHeaders || !urlString || !ownOrigin) return null;
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.origin === ownOrigin) return null;

  let changed = false;
  const next = { ...responseHeaders };
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() !== "set-cookie") continue;
    const raw = next[key];
    const list = Array.isArray(raw) ? raw : [raw];
    const updated = list.map((cookie) => {
      const patched = patchCookieForCrossSite(cookie);
      if (patched == null) return cookie;
      changed = true;
      return patched;
    });
    next[key] = Array.isArray(raw) ? updated : updated[0];
  }
  return changed ? next : null;
}

function patchCspDirective(csp, directive, additions) {
  if (typeof csp !== "string" || !additions.length) return null;
  const parts = csp.split(";").map((p) => p.trim()).filter(Boolean);
  let matched = false;
  let changed = false;
  const updated = parts.map((part) => {
    const tokens = part.split(/\s+/);
    if (tokens[0].toLowerCase() !== directive) return part;
    matched = true;
    let values = tokens.slice(1);
    if (values.length === 1 && values[0].toLowerCase() === "'none'") values = [];
    const seen = new Set(values);
    let localChanged = false;
    for (const add of additions) {
      if (!seen.has(add)) {
        values.push(add);
        seen.add(add);
        localChanged = true;
      }
    }
    if (!localChanged) return part;
    changed = true;
    return `${tokens[0]} ${values.join(" ")}`;
  });
  if (!matched || !changed) return null;
  return updated.join("; ");
}

/**
 * 综合改写桌面端主入口与授权远端服务器的响应头：
 * - 主入口响应：若启用了跨服目录同步（allowFrameSchemes 或 allowedRemoteOrigins 非空），放宽 frame-src
 *   以允许本机页面无需刷新即可加载所有授权远端服务器。
 * - 授权远端响应：去掉 X-Frame-Options、在 CSP frame-ancestors 中追加 ownOrigin、并对 HTTPS Cookie 做跨站适配。
 * - 其他非主入口 HTTPS 响应：仅执行跨站 Cookie 适配（不放行 frame-ancestors，保护第三方页面安全）。
 *
 * @param {string} urlString
 * @param {string} ownOrigin
 * @param {Record<string, string | string[]>} responseHeaders
 * @param {{ allowedRemoteOrigins?: Set<string> | string[], allowDynamicRemoteFrames?: boolean }} [options]
 */
export function rewriteEmbedHeaders(urlString, ownOrigin, responseHeaders, options = {}) {
  if (!responseHeaders || !urlString || !ownOrigin) return null;
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }
  const allowed = options.allowedRemoteOrigins instanceof Set
    ? options.allowedRemoteOrigins
    : new Set(options.allowedRemoteOrigins ?? []);
  const allowDynamic = !!options.allowDynamicRemoteFrames;

  let next = responseHeaders;
  let changed = false;
  const ensureCopy = () => {
    if (next === responseHeaders) next = { ...responseHeaders };
    return next;
  };

  // 1. 主入口响应：在 CSP frame-src 中补充已授权远端 origin（或开启目录同步时放行 https: 及已知 http 远端）
  if (url.origin === ownOrigin) {
    const additions = [];
    if (allowDynamic) additions.push("https:");
    for (const origin of allowed) {
      if (origin && origin !== ownOrigin) additions.push(origin);
    }
    if (additions.length) {
      for (const key of Object.keys(responseHeaders)) {
        if (key.toLowerCase() !== "content-security-policy") continue;
        const raw = responseHeaders[key];
        const list = Array.isArray(raw) ? raw : [raw];
        const patched = list.map((v) => {
          const out = patchCspDirective(v, "frame-src", additions);
          if (out == null) return v;
          changed = true;
          return out;
        });
        if (changed) ensureCopy()[key] = Array.isArray(raw) ? patched : patched[0];
      }
    }
    return changed ? next : null;
  }

  // 2. 远端 HTTPS 跨站 Cookie 适配
  const cookiePatched = rewriteCrossSiteCookieHeaders(urlString, ownOrigin, responseHeaders);
  if (cookiePatched) {
    next = cookiePatched;
    changed = true;
  }

  // 3. 仅对已授权目录内的远端服务器放行被 ownOrigin 嵌入
  if (allowed.has(url.origin)) {
    for (const key of Object.keys(next)) {
      const lower = key.toLowerCase();
      if (lower === "x-frame-options") {
        ensureCopy();
        delete next[key];
        changed = true;
      } else if (lower === "content-security-policy") {
        const raw = next[key];
        const list = Array.isArray(raw) ? raw : [raw];
        let cspChanged = false;
        const patched = list.map((v) => {
          const out = patchCspDirective(v, "frame-ancestors", [ownOrigin]);
          if (out == null) return v;
          cspChanged = true;
          return out;
        });
        if (cspChanged) {
          ensureCopy()[key] = Array.isArray(raw) ? patched : patched[0];
          changed = true;
        }
      }
    }
  }

  return changed ? next : null;
}
