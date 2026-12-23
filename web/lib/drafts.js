export const NEW_DRAFT = "new";
export const conversationDraftKey = (key) => `conv:${key}`;
export const channelDraftKey = (id, topicId) => topicId ? `channel:${id}:topic:${topicId}` : `channel:${id}`;

const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 50;
const SAVE_DELAY = 275;
const EMPTY_UPLOADS = Object.freeze([]);

function recordOf(key, data, updatedAt) {
  const text = typeof data.text === "string" ? data.text : "";
  const position = (value) => Number.isInteger(value) ? Math.min(text.length, Math.max(0, value)) : text.length;
  const selectionStart = position(data.selectionStart);
  const record = { text, selectionStart, selectionEnd: Math.max(selectionStart, position(data.selectionEnd)), updatedAt };
  if (key.startsWith("channel:")) {
    if (/^(ask|read|topic|steer:ctask_[a-f0-9]+)$/.test(data.deliveryMode ?? "")) record.deliveryMode = data.deliveryMode;
    const reply = data.replyTo;
    record.replyTo = typeof reply?.id === "string" && reply.id ? {
      id: reply.id,
      ...(typeof reply.quoteText === "string" && reply.quoteText.trim() ? { quoteText: reply.quoteText } : {}),
      authorName: typeof reply.authorName === "string" ? reply.authorName : "",
      text: typeof reply.text === "string" ? reply.text.replace(/\s+/g, " ").trim().slice(0, 70) : "",
    } : null;
    record.selectedBots = Array.isArray(data.selectedBots)
      ? [...new Set(data.selectedBots.filter((id) => typeof id === "string" && id))]
      : [];
  } else if (typeof data.quote?.text === "string" && data.quote.text.trim()) {
    record.quote = { text: data.quote.text };
    if (typeof data.quote.authorName === "string" && data.quote.authorName) record.quote.authorName = data.quote.authorName;
  }
  return text || record.quote || record.replyTo || record.selectedBots?.length ? record : null;
}

function trimRecords(records, now) {
  for (const [key, record] of records) {
    if (now - record.updatedAt > MAX_AGE) records.delete(key);
  }
  if (records.size <= MAX_RECORDS) return;
  // New inserts come last, so the latest edit wins when two timestamps are equal.
  const sorted = [...records].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  for (const [key] of sorted.slice(0, records.size - MAX_RECORDS)) records.delete(key);
}

function sameContent(previous, next) {
  if (!previous || !next) return !previous && !next;
  return previous.text === next.text
    && previous.selectionStart === next.selectionStart
    && previous.selectionEnd === next.selectionEnd
    && previous.quote?.text === next.quote?.text
    && previous.quote?.authorName === next.quote?.authorName
    && previous.deliveryMode === next.deliveryMode
    && previous.replyTo?.quoteText === next.replyTo?.quoteText
    && previous.replyTo?.id === next.replyTo?.id
    && previous.replyTo?.authorName === next.replyTo?.authorName
    && previous.replyTo?.text === next.replyTo?.text
    && previous.selectedBots?.length === next.selectedBots?.length
    && (previous.selectedBots?.every((id, index) => id === next.selectedBots[index]) ?? true);
}

export function createDraftStore({
  userId,
  storage,
  now = Date.now,
  revoke = (url) => URL.revokeObjectURL(url),
  onPresenceChange = () => {},
} = {}) {
  const storageKey = userId ? `aim.drafts.${userId}` : null;
  const uploads = new Map();
  const dirty = new Map();
  let timer;
  let needsCleanup = false;

  function readStorage() {
    const entries = JSON.parse(storage.getItem(storageKey) ?? "{}");
    const records = new Map();
    for (const [key, value] of Object.entries(entries ?? {})) {
      if (key !== NEW_DRAFT && !/^(conv|channel):.+/.test(key)) continue;
      if (!Number.isFinite(value?.updatedAt)) continue;
      const record = recordOf(key, value, value.updatedAt);
      if (record) records.set(key, record);
    }
    return records;
  }

  let records = new Map();
  if (storage && storageKey) {
    try {
      records = readStorage();
      const count = records.size;
      trimRecords(records, now());
      needsCleanup = count !== records.size;
      if (needsCleanup) scheduleFlush();
    } catch {
      // A blocked or invalid localStorage entry leaves a usable in-memory store.
    }
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!storage || !storageKey || (!dirty.size && !needsCleanup)) return;
    try {
      let latest;
      try { latest = readStorage(); } catch { latest = new Map(); }
      // Apply only keys edited here so independent drafts in other tabs survive.
      for (const [key, record] of dirty) {
        latest.delete(key);
        if (record) latest.set(key, record);
      }
      trimRecords(latest, now());
      if (latest.size) storage.setItem(storageKey, JSON.stringify(Object.fromEntries(latest)));
      else storage.removeItem(storageKey);
      dirty.clear();
      needsCleanup = false;
    } catch {
      // Keep the edits in memory and retry on the next edit or flush.
    }
  }

  function scheduleFlush() {
    if (!storage || !storageKey) return;
    clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY);
  }

  function getRecord(key) {
    const record = records.get(key);
    if (!record || now() - record.updatedAt <= MAX_AGE) return record;
    records.delete(key);
    needsCleanup = true;
    scheduleFlush();
    if (!uploads.has(key)) onPresenceChange(key);
  }

  const hasDraft = (key) => !!getRecord(key) || uploads.has(key);
  const getUploads = (key) => uploads.get(key) ?? EMPTY_UPLOADS;
  const get = (key) => ({ ...getRecord(key), uploads: getUploads(key) });

  function save(key, data) {
    const before = hasDraft(key);
    const previous = records.get(key);
    const record = recordOf(key, data, now());
    if (sameContent(previous, record)) return;

    records.delete(key);
    if (record) records.set(key, record);
    if (records.size > MAX_RECORDS) {
      const previousKeys = [...records.keys()];
      trimRecords(records, now());
      for (const removed of previousKeys) {
        if (records.has(removed) || removed === key) continue;
        // Omit pending writes for evicted drafts, including edits made before this flush.
        if (storage && storageKey) dirty.set(removed, null);
        if (!uploads.has(removed)) onPresenceChange(removed);
      }
    }
    if (storage && storageKey) {
      dirty.delete(key);
      dirty.set(key, records.get(key) ?? null);
    }
    scheduleFlush();
    if (before !== hasDraft(key)) onPresenceChange(key);
  }

  function releaseRemovedUploads(previous, remaining) {
    const retained = new Set(remaining.map((upload) => upload.url));
    const removed = new Set(previous.map((upload) => upload.url));
    for (const url of removed) {
      if (typeof url === "string" && url.startsWith("blob:") && !retained.has(url)) revoke(url);
    }
  }

  function setUploads(key, next) {
    if (next === getUploads(key)) return;
    const before = hasDraft(key);
    releaseRemovedUploads(getUploads(key), next);
    if (next.length) uploads.set(key, [...next]);
    else uploads.delete(key);
    if (before !== hasDraft(key)) onPresenceChange(key);
  }

  function clear(key) {
    const before = hasDraft(key);
    records.delete(key);
    releaseRemovedUploads(getUploads(key), EMPTY_UPLOADS);
    uploads.delete(key);
    if (storage && storageKey) dirty.set(key, null);
    scheduleFlush();
    if (before) onPresenceChange(key);
  }

  function clearChannel(id) {
    const root = channelDraftKey(id);
    for (const key of new Set([...records.keys(), ...uploads.keys()])) {
      if (key === root || key.startsWith(root + ":topic:")) clear(key);
    }
  }

  function move(from, to) {
    if (from === to || !hasDraft(from)) return;
    const hadTarget = hasDraft(to);
    const sourceUploads = getUploads(from);
    const source = getRecord(from);
    uploads.delete(from);
    records.delete(from);

    const combined = [...getUploads(to), ...sourceUploads];
    if (combined.length) uploads.set(to, combined);
    const record = source && recordOf(to, source, now());
    if (record) {
      records.delete(to);
      records.set(to, record);
    }
    if (storage && storageKey) {
      dirty.set(from, null);
      if (record) dirty.set(to, record);
    }
    scheduleFlush();
    onPresenceChange(from);
    if (!hadTarget && hasDraft(to)) onPresenceChange(to);
  }

  function draftPreview(key) {
    const record = getRecord(key);
    const line = record?.text.trim().split(/\r?\n/, 1)[0].trim();
    const summary = line || (record?.quote && `引用 ${record.quote.text.trim()}`) || (record?.replyTo && `回复 ${record.replyTo.authorName}`)
      || (record?.selectedBots?.length && "[已选择 Bot]") || (uploads.has(key) && "[附件]") || "";
    const chars = Array.from(summary);
    return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : summary;
  }

  function releaseUploads() {
    for (const list of uploads.values()) releaseRemovedUploads(list, EMPTY_UPLOADS);
    uploads.clear();
  }

  return { get, save, clear, clearChannel, move, getUploads, setUploads, hasDraft, draftPreview, flush, releaseUploads };
}
