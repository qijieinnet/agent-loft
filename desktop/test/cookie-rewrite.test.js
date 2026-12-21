import { test } from "node:test";
import assert from "node:assert/strict";
import { rewriteCrossSiteCookieHeaders, rewriteEmbedHeaders } from "../src/cookie-rewrite.js";

test("跨站 HTTPS 响应的 SameSite=Lax Cookie 改写为 SameSite=None; Secure", () => {
  const patched = rewriteCrossSiteCookieHeaders(
    "https://nas.example.com/api/login",
    "http://127.0.0.1:8800",
    {
      "Content-Type": ["application/json"],
      "Set-Cookie": ["aim_session=abc123; HttpOnly; Path=/; SameSite=Lax"],
    },
  );
  assert.ok(patched);
  assert.deepEqual(patched["Set-Cookie"], ["aim_session=abc123; HttpOnly; Path=/; SameSite=None; Secure"]);
});

test("已有 Secure 属性时不重复追加；未声明 SameSite 的网关 Cookie 一并补齐 SameSite=None; Secure", () => {
  const patched = rewriteCrossSiteCookieHeaders(
    "https://nas.example.com/api/login",
    "https://home.example.com",
    {
      "set-cookie": [
        "aim_session=xyz; HttpOnly; Secure; SameSite=Lax",
        "CF_Authorization=tok; HttpOnly; Path=/",
      ],
    },
  );
  assert.ok(patched);
  assert.deepEqual(patched["set-cookie"], [
    "aim_session=xyz; HttpOnly; Secure; SameSite=None",
    "CF_Authorization=tok; HttpOnly; Path=/; SameSite=None; Secure",
  ]);
});

test("同源、HTTP 非加密、SameSite=Strict 或已为 SameSite=None; Secure 时原样不改写", () => {
  assert.equal(
    rewriteCrossSiteCookieHeaders("https://home.example.com/api/login", "https://home.example.com", {
      "Set-Cookie": ["aim_session=1; SameSite=Lax"],
    }),
    null,
  );
  assert.equal(
    rewriteCrossSiteCookieHeaders("http://192.168.1.10:8800/api/login", "http://127.0.0.1:8800", {
      "Set-Cookie": ["aim_session=1; SameSite=Lax"],
    }),
    null,
  );
  assert.equal(
    rewriteCrossSiteCookieHeaders("https://nas.example.com/api/login", "http://127.0.0.1:8800", {
      "Set-Cookie": ["aim_session=1; SameSite=None; Secure", "strict_tok=2; SameSite=Strict"],
    }),
    null,
  );
});

test("rewriteEmbedHeaders：本机主入口放宽 frame-src，授权远端放行 frame-ancestors 并去 X-Frame-Options", () => {
  const allowed = new Set(["https://agents.fewero.com", "https://nas.fewero.com"]);
  const localPatched = rewriteEmbedHeaders(
    "http://127.0.0.1:8800/",
    "http://127.0.0.1:8800",
    {
      "Content-Security-Policy": ["default-src 'self'; frame-src 'self'; frame-ancestors 'none'"],
    },
    { allowedRemoteOrigins: allowed, allowDynamicRemoteFrames: true },
  );
  assert.ok(localPatched);
  assert.match(localPatched["Content-Security-Policy"][0], /frame-src 'self' https: https:\/\/agents\.fewero\.com https:\/\/nas\.fewero\.com/);

  const remotePatched = rewriteEmbedHeaders(
    "https://agents.fewero.com/",
    "http://127.0.0.1:8800",
    {
      "X-Frame-Options": ["DENY"],
      "Content-Security-Policy": ["default-src 'self'; frame-ancestors 'none'"],
      "Set-Cookie": ["CF_Authorization=abc; HttpOnly; Path=/"],
    },
    { allowedRemoteOrigins: allowed },
  );
  assert.ok(remotePatched);
  assert.equal(remotePatched["X-Frame-Options"], undefined);
  assert.equal(remotePatched["Content-Security-Policy"][0], "default-src 'self'; frame-ancestors http://127.0.0.1:8800");
  assert.deepEqual(remotePatched["Set-Cookie"], ["CF_Authorization=abc; HttpOnly; Path=/; SameSite=None; Secure"]);
});

test("rewriteEmbedHeaders：非授权第三方域名绝不移除 X-Frame-Options 或放宽 frame-ancestors", () => {
  const allowed = new Set(["https://agents.fewero.com"]);
  const thirdParty = rewriteEmbedHeaders(
    "https://accounts.google.com/signin",
    "http://127.0.0.1:8800",
    {
      "X-Frame-Options": ["DENY"],
      "Content-Security-Policy": ["frame-ancestors 'none'"],
    },
    { allowedRemoteOrigins: allowed },
  );
  assert.equal(thirdParty, null);
});
