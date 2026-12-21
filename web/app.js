// agent-loft Web 前端。无构建步骤，原生 ES module。
//   lib/       不碰界面状态的基础件：DOM 小工具、请求、时间、markdown、WebSocket、弹层、推送订阅
//   state.js   全局状态 S、界面元素引用 ui、桌面端标记
//   views/     主界面各块：布局、侧栏、顶栏、消息、输入框、斜杠命令、定时发送、语音……
//   settings/  设置弹窗的各个标签页，第一次打开设置时才加载
import { $app, fill, h } from "./lib/dom.js";
import { boot } from "./views/layout.js";

const RETRY_DELAYS_MS = [400, 700, 1000, 1500, 2000, 2000, 2500, 2500];

function isTransientBootError(err) {
  if (!err || typeof err.status === "number") return false;
  const msg = String(err.message ?? err);
  return err.name === "TypeError" || err.name === "AbortError" || /failed to fetch|load failed|networkerror|fetch/i.test(msg);
}

async function startBoot(attempt = 0) {
  try {
    await boot();
  } catch (err) {
    if (attempt < RETRY_DELAYS_MS.length && isTransientBootError(err)) {
      setTimeout(() => void startBoot(attempt + 1), RETRY_DELAYS_MS[attempt]);
      return;
    }
    fill(
      $app,
      h(
        "div",
        { class: "auth" },
        h(
          "div",
          { class: "auth-card" },
          h("p", {}, `加载失败：${err?.message ?? err}`),
          h(
            "button",
            {
              class: "btn primary",
              style: { marginTop: "12px" },
              onclick: () => {
                fill($app);
                void startBoot(0);
              },
            },
            "重新加载",
          ),
        ),
      ),
    );
  }
}

void startBoot(0);
