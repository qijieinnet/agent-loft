// POST SSE。按空行拆帧，不能假设一次 read 恰好对应一个事件或一个完整的 UTF-8 字符。
export async function streamQuickAsk(body, onDelta, signal) {
  const res = await fetch("/api/quick-ask", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    throw new Error(detail?.error || "快速提问请求失败");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("连接已断开，请重试");
      pending += decoder.decode(value, { stream: true });
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop();
      for (const frame of frames) {
        const event = /^event: *(.*)$/m.exec(frame)?.[1];
        const payload = /^data: *(.*)$/m.exec(frame)?.[1];
        if (!payload) continue;
        const data = JSON.parse(payload);
        if (event === "error") throw new Error(data.error);
        if (event === "done") return data;
        if (event === "delta") onDelta(data.delta);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
