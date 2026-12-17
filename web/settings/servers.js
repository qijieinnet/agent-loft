import { fill, h, icon, toast } from "../lib/dom.js";
import { desktop, framed } from "../state.js";
import { offlineReady } from "../lib/shell-cache.js";
import { canFrame, openForAuth } from "../lib/shell.js";
import { markDirty, saveButton, saveConfig, settingsLink } from "./common.js";

// ---------- 设置 → 服务器 ----------
// 左上角切换到别的 agent-loft（lib/shell.js、服务端 core/servers.ts）。两件事：
//   - 这台能切到哪几台（这台当外壳）；
//   - 允许哪些地址把这台嵌进去（这台被别人切过来）。

const HINT =
  "在工作台左上角打开另一台服务器。每台服务器单独登录，直接连接自己的服务端。" +
  "几台要在同一个主域名下（比如 mac.example.com、nas.example.com），都要用 HTTPS；对方还要允许这台嵌入：加好后点「授权」，在打开的页面里确认。";

export function serversTab(cfg, panel) {
  fill(panel, listSection(cfg), embeddersSection(cfg));
}

async function updateCacheStatus() {
  const status = document.querySelector(".srv-cache-status");
  if (status) status.textContent = await offlineReady()
    ? "本设备已缓存启动页面和服务器列表，入口离线时仍可切换。"
    : "离线入口尚未就绪，请保持联网并允许本地存储。";
}

navigator.serviceWorker?.addEventListener("message", event => {
  if (event.data?.type === "shell-cache-checked") void updateCacheStatus();
});
document.addEventListener("aim:shell-cache", updateCacheStatus);

/** 这台能切到哪几台 */
function listSection(cfg) {
  const box = h("div", { class: "section", "data-form": "" });
  const selfIcon = h("input", { class: "srv-emoji", "aria-label": "本机图标", value: cfg.servers.selfIcon, placeholder: "🖥️", maxlength: 16 });
  const selfName = h("input", { "aria-label": "本机名称", value: cfg.servers.selfName, placeholder: "空着用主机名" });
  const rows = h("div", { class: "srv-rows" });
  const list = cfg.servers.list.map((s) => ({ ...s }));
  if (list.length && !desktop && !framed) requestAnimationFrame(updateCacheStatus);
  const opened = new Set();
  const records = new WeakMap();

  const render = () => {
    for (const el of rows.children) {
      if (el.open) opened.add(records.get(el));
      else opened.delete(records.get(el));
    }
    fill(
      rows,
      list.length === 0
        ? h("div", { class: "muted" }, "还没有加别的服务器")
        : list.map((s, i) => {
            let saved = cfg.servers.list.find((x) => x.id === s.id && x.url === s.url);
            const authorize = h("button", {
              class: "btn small",
              disabled: !saved,
              title: saved ? "在新标签页打开那台，允许这台嵌入" : "先保存",
              onclick: () => saved && openForAuth(saved),
            }, "授权");
            const summary = h("summary", {}, s.name || s.url || "新服务器");
            const syncTitle = () => { summary.textContent = s.name.trim() || s.url.trim() || "新服务器"; };
            const em = h("input", { class: "srv-emoji", "aria-label": "服务器图标", value: s.icon, placeholder: "🗄️", maxlength: 16, oninput: () => (s.icon = em.value) });
            const name = h("input", { "aria-label": "服务器名称", value: s.name, placeholder: "名称", oninput: () => { s.name = name.value; syncTitle(); } });
            const url = h("input", {
              "aria-label": "服务器地址", value: s.url,
              placeholder: "https://nas.example.com",
              autocapitalize: "off",
              spellcheck: "false",
              oninput: () => {
                s.url = url.value;
                syncTitle();
                saved = cfg.servers.list.find((x) => x.id === s.id && x.url === s.url);
                authorize.disabled = !saved;
                authorize.title = saved ? "在新标签页打开那台，允许这台嵌入" : "先保存";
              },
            });
            const move = (d) => () => {
              [list[i], list[i + d]] = [list[i + d], list[i]];
              markDirty(box);
              render();
              rows.children[i + d].querySelector("summary").focus();
            };
            const details = h(
              "details",
              { class: "srv-edit", open: opened.has(s) },
              summary,
              h("div", { class: "srv-edit-fields" }, em, name, url),
              h(
                "div",
                { class: "srv-edit-actions" },
                h("button", { class: "btn small", disabled: i === 0, title: "上移", "aria-label": "上移服务器", onclick: move(-1) }, "↑"),
                h("button", { class: "btn small", disabled: i === list.length - 1, title: "下移", "aria-label": "下移服务器", onclick: move(1) }, "↓"),
                // 没保存的地址先别去授权：那边确认后会通知这边重新加载，这边得已经有它
                authorize,
                h(
                  "button",
                  {
                    class: "icon-btn",
                    title: "移除",
                    onclick: () => {
                      list.splice(i, 1);
                      markDirty(box);
                      render();
                    },
                  },
                  icon("trash"),
                ),
              ),
            );
            records.set(details, s);
            return details;
          }),
    );
  };
  render();

  const add = h(
    "button",
    {
      class: "btn",
      onclick: () => {
        const server = { id: "", name: "", icon: "", url: "" };
        list.push(server);
        opened.add(server);
        markDirty(box);
        render();
        rows.querySelectorAll(".srv-edit-fields input:nth-child(3)")[list.length - 1]?.focus();
      },
    },
    icon("plus"),
    "添加服务器",
  );

  const save = async () => {
    const clean = list.filter((s) => s.url.trim() || s.name.trim());
    if (clean.some((s) => !s.url.trim())) {
      toast("有一台没填地址");
      return false;
    }
    const ok = await saveConfig(cfg, { servers: { selfName: selfName.value, selfIcon: selfIcon.value, list: clean } });
    if (!ok) return false;
    // 新加的地址要刷新页面才嵌得进来（页面的 CSP 是加载时按旧列表出的）
    if (cfg.servers.list.some((s) => !canFrame(s.url))) {
      toast("服务器已保存。请先保存其他修改，再刷新页面以使用新地址。", 6000);
    }
    box.replaceWith(listSection(cfg));
    return true;
  };

  fill(
    box,
    h("h4", {}, "切换服务器"),
    h("div", { class: "muted" }, HINT),
    list.length && !desktop && !framed ? h("small", { class: "srv-cache-status", role: "status" }) : null,
    h("div", { class: "settings-related" }, "需要同步数据？", settingsLink("links", "设置跨实例同步")),
    h("div", { class: "field", role: "group", "aria-label": "这台服务器" }, h("span", {}, "这台"),
      h("div", { class: "srv-edit-fields self" }, selfIcon, selfName), h("small", {}, "左上角列表里这台的图标（一个 emoji）和名字")),
    h("div", { class: "field" }, h("span", {}, "其他服务器"), rows),
    h("div", { class: "row" }, add, saveButton(save, "保存服务器列表")),
  );
  return box;
}

/** 允许哪些地址把这台嵌进去 */
function embeddersSection(cfg) {
  const box = h("div", { class: "section", "data-section": "embed", "data-form": "" });
  let list = [...cfg.servers.embedders];
  const rows = h("div", {});
  const input = h("input", { class: "input grow", "aria-label": "允许嵌入的地址", placeholder: "https://loft.example.com", autocapitalize: "off", spellcheck: "false" });

  const render = () => {
    fill(
      rows,
      list.length === 0
        ? h("div", { class: "muted" }, "还没有")
        : list.map((origin, i) =>
            h(
              "div",
              { class: "list-item" },
              h("div", { class: "grow" }, h("div", { class: "t" }, origin)),
              h(
                "button",
                {
                  class: "btn small",
                  onclick: () => {
                    list.splice(i, 1);
                    markDirty(box);
                    render();
                  },
                },
                "移除",
              ),
            ),
          ),
    );
  };
  render();

  const addOne = () => {
    const v = input.value.trim();
    if (!v) return;
    let origin;
    try {
      const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(v) ? v : `https://${v}`);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
          url.pathname !== "/" || url.search || url.hash) throw new Error();
      origin = url.origin;
    } catch {
      toast("只填服务器域名和端口，请移除路径、参数和账号密码");
      input.focus();
      return false;
    }
    if (!list.includes(origin)) list.push(origin);
    input.value = "";
    markDirty(box);
    render();
    return true;
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      addOne();
    }
  });

  const save = async () => {
    if (input.value.trim() && !addOne()) return false;
    const ok = await saveConfig(cfg, { servers: { embedders: list } });
    if (ok) box.replaceWith(embeddersSection(cfg));
    return ok;
  };

  fill(
    box,
    h("h4", {}, "允许被嵌入"),
    h(
      "div",
      { class: "muted" },
      `别的 agent-loft 要在左上角切到这台，得先允许它嵌入这台的页面。一般不用手填：在那边加上这台（${location.origin}）后点「授权」，在打开的页面里确认就行。切过来时照样要登录这台的账号。`,
    ),
    rows,
    h("div", { class: "row" }, input, h("button", { class: "btn", onclick: addOne }, "添加"), saveButton(save, "保存嵌入授权")),
  );
  return box;
}
