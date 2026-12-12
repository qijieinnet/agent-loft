// Reusable UI for cross-device sync of built-in local memo vaults (used in both Memo view and Settings).
import { api } from "../lib/api.js";
import { fill, h, toast } from "../lib/dom.js";
import { createUnifiedDiff } from "../lib/text-diff.js";
import { relTime } from "../lib/time.js";
import { ui } from "../state.js";
import { renderDiff } from "./diff-view.js";

const BASE = "/api/account/memos/sync";
const post = (action, data = {}) => api(BASE + "/" + action, { method: "POST", body: data });
const row = (...children) => h("div", { class: "row" }, ...children);
const hint = (text) => h("div", { class: "muted" }, text);

async function run(button, task) {
  const dialog = button.closest("dialog");
  if (button.disabled) return;
  button.disabled = true;
  try {
    await task();
  } catch (err) {
    if (dialog?.open) {
      dialog.querySelector(".memo-sync-error")?.remove();
      const alert = h("div", { class: "error-text memo-sync-error", role: "alert" }, err.message);
      dialog.querySelector(".modal-body").prepend(alert);
      alert.scrollIntoView({ block: "nearest" });
    } else toast(err.message);
  } finally {
    button.disabled = false;
  }
}

function btn(label, task, style = "") {
  const el = h("button", { type: "button", class: "btn " + style }, label);
  el.onclick = () => run(el, task);
  return el;
}

function goLinks(section = "") {
  if (ui.settings) {
    void ui.settings.follow(section ? `links/${section}` : "links");
  } else {
    document.dispatchEvent(new CustomEvent("aim:open-settings", { detail: section ? `links/${section}` : "links" }));
  }
}

function conflictCard(c, refresh) {
  const resolve = (label, choice, text, style = "small") =>
    btn(
      label,
      async () => {
        await post("resolve", { id: c.id, choice, text: text?.() });
        toast(choice === "copy" ? "已保留本机副本" : "已处理，正在核对同步结果");
        await refresh();
      },
      style,
    );
  const title = h("h4", {}, c.vaultName + (c.relPath ? " / " + c.relPath : " · 笔记库冲突"));
  if (!c.relPath)
    return h(
      "div",
      { class: "sync-group memo-conflict-card" },
      title,
      c.remoteHash === null
        ? [hint("中转已删除这个库。本机还有未同步的内容，已暂停删除。"), resolve("保留为独立本机库", "copy")]
        : [
            hint(c.localHash === null ? "本机删除后发现中转还有修改，已阻止删除。" : "两端库名称有变化，文件仍保留。"),
            resolve("恢复中转库「" + (c.remoteText || c.vaultName) + "」", "remote"),
          ],
    );
  const local = c.localHash !== null,
    remote = c.remoteHash !== null;
  const draft = h("textarea", { class: "input memo-merge-text", rows: 6 });
  const diff = h("div", { class: "memo-diff-box" });
  if (c.isText) {
    const unified = createUnifiedDiff(c.remoteText ?? "", c.localText ?? "", {
      oldLabel: "中转版本",
      newLabel: "本机版本",
    });
    if (unified) diff.append(renderDiff(unified, { path: c.relPath, mode: "unified" }).el);
    draft.value = c.localText ?? "";
  }
  return h(
    "div",
    { class: "sync-group memo-conflict-card", "data-form": "" },
    title,
    hint(
      relTime(c.createdAt) +
        " · " +
        (!local ? "本机已删除，中转有修改" : !remote ? "中转已删除，本机有修改" : "两端内容不同"),
    ),
    c.isText ? diff : hint("二进制文件，请选择版本。"),
    c.isText && local && remote ? h("label", {}, "手动合并正文", draft) : null,
    row(
      resolve(local ? "保留本机版本" : "确认删除中转文件", "local"),
      resolve(remote ? "采用中转版本" : "确认删除本机文件", "remote"),
      local && remote ? resolve("保留两者（另存副本）", "copy", undefined, "small primary") : null,
      c.isText && local && remote ? resolve("保存合并正文", "merged", () => draft.value) : null,
    ),
  );
}

function summary(state) {
  if (state.progress) return "同步中 · 已提交 " + state.progress.sent + " 项，已检查 " + state.progress.received + " 项";
  const issues = [
    state.error && "同步失败",
    state.pending && "待发送 " + state.pending,
    state.conflicts.length && "冲突 " + state.conflicts.length,
    state.skipped.length && "跳过 " + state.skipped.length,
  ].filter(Boolean);
  if (issues.length) return issues.join(" · ");
  if (state.mode === "relay") return state.lastScan ? "本机检查完成" : "等待首次检查";
  if (state.routes.every((r) => r.keys?.length === 0)) return "未选择笔记库";
  return state.lastSync ? "已与中转同步" : "等待首次同步";
}

function preview(container, state, linkId, data, focusId, refresh) {
  const route = state.routes.find((r) => r.linkId === linkId);
  const focus = state.localVaults.find((v) => v.id === focusId)?.syncKey;
  const all = new Map();
  for (const v of data.local) all.set(v.key, { local: v });
  for (const v of data.remote) all.set(v.key, { ...all.get(v.key), remote: v });
  const choices = [],
    bindings = [];
  const rows = [];
  const counter = h("div", { class: "muted", "aria-live": "polite" });
  const confirm = btn(
    linkId ? "确认同步范围" : "确认中转范围",
    async () => {
      const keys = choices.filter((c) => c.box.checked && !c.box.disabled).map((c) => c.key);
      const reuse = bindings.filter((b) => b.box.checked).map(({ local, remote }) => ({ local, remote }));
      await post(linkId ? "connect" : "relay", { linkId, keys, reuse });
      await refresh();
    },
    "primary",
  );
  function changed() {
    for (const b of bindings) {
      const target = choices.find((c) => c.key === b.remote);
      const source = choices.find((c) => c.key === b.local);
      b.box.disabled = !target.box.checked || target.box.disabled || source.locked;
      if (b.box.disabled) b.box.checked = false;
      if (b.box.checked) source.box.checked = false;
      source.box.disabled = source.locked || b.box.checked;
    }
    const checked = choices.filter((c) => c.box.checked && !c.box.disabled);
    counter.textContent =
      "已选 " +
      checked.length +
      " 个库" +
      (linkId
        ? " · 上传 " +
          checked.filter((c) => c.direction === "上传").length +
          " · 下载 " +
          checked.filter((c) => c.direction === "下载").length +
          " · 双向 " +
          checked.filter((c) => c.direction === "双向").length
        : "");
    confirm.disabled = !!linkId && !route && !checked.length;
  }
  for (const [key, { local, remote }] of all) {
    const v = local || remote;
    const direction = !linkId ? "中转" : local && remote ? "双向" : local ? "上传" : "下载";
    const locked = state.routes.some((r) => r.linkId !== linkId && (!r.keys || r.keys.includes(key)));
    const collision = [...all].some(([k, item]) => k !== key && (item.local || item.remote).name === v.name);
    const checked =
      !locked && (route ? !route.keys || route.keys.includes(key) : focus ? key === focus && !collision : !collision);
    const box = h("input", { type: "checkbox", checked, disabled: locked, onchange: changed });
    choices.push({ box, key, direction, locked });
    const stats = (label, item) =>
      label + " " + item.files + " 个文件" + (item.skipped ? "，跳过 " + item.skipped + " 项" : "");
    rows.push(
      h(
        "label",
        { class: "memo-sync-choice" },
        box,
        h(
          "span",
          {},
          h("strong", {}, v.name),
          hint(
            [locked ? "使用其他通道" : direction, local && stats("本机", local), remote && stats("中转", remote)]
              .filter(Boolean)
              .join(" · "),
          ),
          collision ? hint("同名独立库 · " + key.slice(0, 8) + " · 不会自动合并") : null,
        ),
      ),
    );
    if (remote && !local && collision && !locked) {
      const matches = data.local.filter((l) => l.reusable && l.name === v.name);
      if (matches.length === 1 && data.remote.filter((r) => r.name === v.name).length === 1) {
        const reuse = h("input", { type: "checkbox", onchange: changed });
        bindings.push({ box: reuse, local: matches[0].key, remote: key });
        rows.push(h("label", { class: "memo-sync-choice" }, reuse, "下载到同名本机空库，保留本机权限设置"));
      }
    }
  }
  changed();
  const fields = h("div", { class: "memo-fields", "data-form": "" });
  fill(container, fields);
  fill(
    fields,
    h("h4", {}, linkId ? "同步预览 · " + state.links.find((l) => l.id === linkId)?.name : "选择本机参与中转的库"),
    hint("取消勾选会停止该库同步，两端已有文件都会保留。以后新建的本机库需单独勾选。"),
    linkId
      ? hint("同名库请核对方向。新下载的库默认关闭智能体访问。")
      : hint("已授权的客户端可以上传新库，其他客户端需自行选择下载。"),
    rows.length ? rows : hint("当前没有本地库。"),
    counter,
    row(btn("返回", refresh), confirm),
  );
}

export async function renderMemoSyncPanel(container, { onSynced, focusId, onNavigate, preferredLink } = {}) {
  const options = { onSynced, focusId, onNavigate };
  const ticket = Symbol();
  container.memoTicket = ticket;
  const refresh = async () => {
    if (container.memoTicket !== ticket) return;
    await renderMemoSyncPanel(container, options);
    onSynced?.();
  };
  const links = (section) => {
    onNavigate?.();
    goLinks(section);
  };
  try {
    const state = await api(BASE);
    if (container.memoTicket !== ticket) return;
    const parts = [];
    const group = (...children) => parts.push(h("div", { class: "sync-group" }, ...children));
    const relay = state.mode === "relay";
    let choosing = false;
    const plan = async (id) => {
      const data = await post("preview", { linkId: id });
      if (container.memoTicket !== ticket) return;
      choosing = true;
      preview(container, state, id, data, focusId, refresh);
    };
    const time = (at) => (at ? relTime(at) : "暂无");
    if (state.mode !== "off") {
      group(
        h("h4", {}, relay ? "本实例作为中转" : "本机与中转双向同步"),
        h("div", { role: "status" }, summary(state)),
        hint(
          relay
            ? "上次本机检查 " + time(state.lastScan) + " · 已授权 " + state.peers.length + " 台"
            : "上次成功通信 " + time(state.lastSync),
        ),
        state.error ? h("div", { class: "error-text", role: "alert" }, state.error) : null,
        row(
          btn(
            relay ? "检查本机变更" : "立即同步",
            async () => {
              try {
                await post("now");
                toast(summary(await api(BASE)));
              } finally {
                await refresh();
              }
            },
            "primary",
          ),
          btn("刷新状态", refresh),
        ),
        ...state.routes.map((r) => {
          const name = state.links.find((l) => l.id === r.linkId)?.name || "本机";
          const names = r.keys?.map((k) => state.localVaults.find((v) => v.syncKey === k)?.name || k.slice(0, 8));
          return hint(
            name +
              " · " +
              (names ? names.join("、") || "未选择" : "全部本地库，含后续新建的库") +
              (r.linkId ? " · 上次成功 " + time(r.lastSync) : ""),
          );
        }),
      );
      if (relay)
        group(
          ...state.peers.map((p) =>
            h(
              "div",
              {},
              h("strong", {}, p.name || p.device.slice(0, 8)),
              hint(
                p.pushed || p.pulled
                  ? "最近推送 " + time(p.pushed) + " · 最近拉取 " + time(p.pulled) + " · 已确认进度 " + (p.cursor ?? 0)
                  : "已授权，尚未收到备忘录同步请求",
              ),
            ),
          ),
          row(
            btn("管理配对与权限", () => links("inbound")),
            btn("调整中转范围", () => plan("")),
          ),
        );
      if (state.skipped.length)
        group(
          h("h4", {}, "已跳过的文件"),
          ...state.skipped.map((x) =>
            hint((state.localVaults.find((v) => v.syncKey === x.vaultKey)?.name || "") + " / " + x.path + " · " + x.reason),
          ),
        );
      for (const c of state.conflicts) parts.push(conflictCard(c, refresh));
    }
    if (!relay) {
      const picker = h("div", { class: "memo-fields" });
      const draw = (items, errors = []) => {
        fill(
          picker,
          ...errors.map((e) => h("div", { class: "error-text", role: "alert" }, e)),
          items.length
            ? items.map((l) =>
                h(
                  "div",
                  { class: "memo-sync-link" },
                  h(
                    "div",
                    {},
                    h("strong", {}, l.name, l.id === preferredLink ? " · 刚刚配对" : null),
                    hint(l.url),
                    !l.authorized ? hint("请在中转的「实例通道」中授权备忘录同步") : null,
                  ),
                  l.authorized
                    ? btn(
                        state.routes.some((r) => r.linkId === l.id) ? "调整同步范围" : "选择笔记库",
                        () => plan(l.id),
                        "small primary",
                      )
                    : null,
                ),
              )
            : hint("请先在中转生成配对码，再到「实例通道」添加通道。"),
        );
      };
      const update = async () => {
        const { errors } = await post("refresh");
        const next = await api(BASE);
        state.links = next.links;
        draw(next.links, errors);
      };
      group(
        h("h4", {}, "选择中转服务器"),
        picker,
        row(
          btn("刷新通道权限", update),
          btn("管理实例通道", () => links("outbound")),
        ),
      );
      draw(state.links);
      if (state.links.length && !state.progress) void update().catch((e) => draw(state.links, [e.message]));
    }
    if (state.mode === "off")
      group(
        h("h4", {}, "让其他实例连接本机"),
        hint("先设置中转范围，再生成带备忘录权限的配对码。"),
        row(
          btn("设为备忘录中转", () => plan("")),
          btn("管理配对码", () => links("inbound")),
        ),
      );
    group(
      hint(
        "仅同步内置本地库，包含目录和回收站。清空回收站会同步到其他实例。单文件上限 12 MiB。WebDAV 和 S3 直接使用远端存储。",
      ),
    );
    if (state.mode !== "off") {
      // Inline confirmation stays accessible inside the native memo dialog.
      const reset = h("div", { class: "sync-group" });
      const prompt = () =>
        fill(
          reset,
          h("strong", {}, "重置备忘录同步模式？"),
          hint("停止所有库的同步并清除进度和冲突记录。本地文件与配对通道保留。"),
          row(
            btn("取消", collapse),
            btn(
              "确认重置",
              async () => {
                await post("reset");
                await refresh();
              },
              "danger-fill",
            ),
          ),
        );
      const collapse = () => fill(reset, row(btn("重置同步模式", prompt, "danger")));
      collapse();
      parts.push(reset);
    }
    fill(container, ...parts);
    if (state.progress && !state.conflicts.length)
      setTimeout(() => {
        if (container.isConnected && !choosing) void refresh();
      }, 1200);
  } catch (e) {
    if (container.memoTicket === ticket)
      fill(container, h("div", { role: "alert", class: "error-text" }, e.message), btn("重试", refresh));
  }
}
