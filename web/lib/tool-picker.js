import { h } from "./dom.js";

// 只处理显式选择。由调用方区分继承、空列表，并决定能否保留暂不可用项。
export function checkList(items, picked, empty, { keepMissing = false, selection } = {}) {
  const ids = selection ?? new Set(picked);
  const options = [...items];
  if (keepMissing) {
    const known = new Set(items.map(item => item.id));
    for (const id of ids) if (!known.has(id)) options.push({ id, label: id + "（暂不可用，可取消）" });
  }
  const count = h("small", { class: "tool-count", "aria-live": "polite" });
  const update = () => { count.textContent = "已选 " + ids.size + " / " + options.length; };
  const rows = options.map(({ id, label, name, hint, description }) => {
    const box = h("input", { type: "checkbox", checked: ids.has(id), onchange: () => {
      if (box.checked) ids.add(id); else ids.delete(id);
      update();
    } });
    const title = [label ?? name, hint ?? description].filter(Boolean).join(" · ");
    return h("label", { class: "check-item tool-check-item", title },
      box, h("span", {}, label ?? name), hint ? h("small", {}, hint) : null);
  });
  update();
  return {
    el: h("div", { class: "tool-picker" }, rows.length ? [count, h("div", { class: "check-list" }, rows)] : h("small", { class: "muted" }, empty)),
    value: () => options.filter(item => ids.has(item.id)).map(item => item.id),
  };
}

export function machineTools(data, engine) {
  return (data.machineMcp?.[engine] ?? []).map(name => ({
    id: data.machinePrefix + name, name: name + "（本机）", description: "机器上配的 MCP，只有管理员能选",
  }));
}
