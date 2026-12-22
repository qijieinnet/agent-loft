import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error 前端模块没有类型声明
import { clearDirectory, LAST, LAST_STAGE } from "../web/lib/shell-cache.js";

function browserGlobals(t: TestContext, values: Record<string, unknown>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
}

test("切换账号时同步清理目录归属、所选服务器和融合舞台，即使 IndexedDB 不可用", async t => {
  const storage = new Map([["aim.shell.owner", "u1"], [LAST, "all"], [LAST_STAGE, "remote"]]);
  browserGlobals(t, {
    window: {}, indexedDB: undefined,
    localStorage: { getItem: (key: string) => storage.get(key), removeItem: (key: string) => storage.delete(key) },
  });
  const clearing = clearDirectory();
  assert.equal(storage.size, 0);
  await clearing;
});

test("远端舞台显示期间忽略后台会话的地址更新，切回本机后恢复写入", async t => {
  const urls: string[] = [];
  browserGlobals(t, {
    window: {}, localStorage: { getItem: () => null },
    history: { replaceState: (_state: unknown, _title: string, url: string) => urls.push(url) },
  });
  // @ts-expect-error 前端模块没有类型声明
  const { S, setContentHash } = await import("../web/state.js");
  assert.equal(S.shellRemote, false);
  S.shellRemote = true;
  setContentHash("#old");
  S.shellRemote = false;
  setContentHash("#new");
  assert.deepEqual(urls, ["#new"]);
});
