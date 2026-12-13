// 打进 web/vendor-built/openui.js 的内容：
// 导出统一的 openuiLibrary 与 @openuidev/lang-core 运行时（流式解析、$variable 响应式状态、ActionPlan、表单校验）。
export { openuiLibrary } from "../src/core/openui-library.ts";
export { isElementNode, isReactiveAssign, parseRules, resolveStateField } from "@openuidev/lang-core";
export { createFieldValidator, createRendererRuntime, rendersSame } from "@openuidev/lang-core/runtime";
