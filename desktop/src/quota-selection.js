// Older settings selected an agent's two main windows together.
export function expandItems(items) {
  return [...new Set(items.flatMap(key => /:(claude|codex)$/.test(key)
    ? [key + ":5h", key + ":7d"] : [key]))];
}

export function quotaChoices(servers) {
  const choices = new Map();
  const add = (agent, name, w) => {
    const id = w.id ?? w.short;
    if (!id) return;
    const key = agent + ":" + encodeURIComponent(id);
    choices.set(key, { key, agent, id, short: w.short, label: name + " · " + (w.label || w.short) });
  };
  for (const [agent, name] of [["claude", "Claude"], ["codex", "Codex"]]) {
    add(agent, name, { short: "5h", label: "5 小时" });
    add(agent, name, { short: "7d", label: "每周" });
  }
  for (const s of servers) for (const q of s.quotas ?? []) {
    for (const w of q.windows ?? []) add(q.agent, q.label || q.agent, w);
  }
  return [...choices.values()];
}

export function compactWindows(servers, items) {
  const selected = new Set(expandItems(items));
  const byKey = new Map();
  for (const s of servers) for (const q of s.quotas ?? []) for (const w of q.windows ?? []) {
    if (!Number.isFinite(w.percent)) continue;
    const id = w.id ?? w.short;
    const suffix = q.agent + ":" + encodeURIComponent(id);
    for (const scope of ["*", s.id]) {
      const key = scope + ":" + suffix;
      if (selected.has(key) && (!byKey.has(key) || byKey.get(key).percent < w.percent)) {
        byKey.set(key, { scope, agent: q.agent, name: q.label || q.agent, id, short: w.short, percent: w.percent });
      }
    }
  }
  return [...selected].map(key => byKey.get(key)).filter(Boolean);
}

function windowSlot(id, short) {
  for (const s of [id, short]) {
    const text = String(s ?? "").trim();
    if (/(?:^|[-_\s])5h$/i.test(text)) return "5h";
    if (/(?:^|[-_\s])(7d|weekly)$/i.test(text)) return "7d";
  }
  return null;
}

function windowGroup(agent, id, short) {
  const slot = windowSlot(id, short);
  if (agent === "agy") {
    const idStr = String(id ?? "").trim();
    const shortStr = String(short ?? "").trim();
    if (/^gemini(?:[-_\s]|$)/i.test(idStr) || /^G(?:\s|$)/i.test(shortStr)) return { group: "gemini", slot, order: 0 };
    if (/^3p(?:[-_\s]|$)/i.test(idStr) || /^3P(?:\s|$)/i.test(shortStr)) return { group: "3p", slot, order: 1 };
    const base = (idStr || shortStr).replace(/[-_\s](5h|7d|weekly)$/i, "");
    return { group: base || idStr || shortStr, slot, order: 2 };
  }
  if (slot) return { group: "", slot, order: 0 };
  return { group: String(id ?? short ?? ""), slot: null, order: 1 };
}

export function quotaBars(servers, items, mode = "remaining") {
  const groups = new Map();
  for (const w of compactWindows(servers, items)) {
    const used = Math.round(Math.max(0, Math.min(100, w.percent)));
    const value = mode === "used" ? used : 100 - used;
    const { group, slot, order } = windowGroup(w.agent, w.id, w.short);
    const key = JSON.stringify([w.scope, w.agent, group]);
    let entry = groups.get(key);
    if (!entry) {
      entry = { key, scope: w.scope, agent: w.agent, order };
      groups.set(key, entry);
    }
    if (slot === "5h") entry.top = value;
    else if (slot === "7d") entry.bottom = value;
    else entry.ring = value;
  }
  const list = [...groups.values()];
  // 同一范围下同时显示 Gemini 和三方额度时，Gemini 默认排在三方前面。
  const agySlots = new Map();
  list.forEach((entry, i) => {
    if (entry.agent !== "agy") return;
    const bucket = agySlots.get(entry.scope) ?? [];
    bucket.push(i);
    agySlots.set(entry.scope, bucket);
  });
  for (const indices of agySlots.values()) {
    if (indices.length < 2) continue;
    const sorted = indices.map(i => list[i]).sort((a, b) => a.order - b.order);
    indices.forEach((idx, j) => { list[idx] = sorted[j]; });
  }
  return list.map(entry => {
    if (entry.top !== undefined && entry.bottom !== undefined) {
      return { key: entry.key, agent: entry.agent, top: entry.top, bottom: entry.bottom };
    }
    return { key: entry.key, agent: entry.agent, ring: entry.ring ?? entry.bottom ?? entry.top };
  });
}
