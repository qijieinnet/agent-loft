// 把 OpenUI Lang 运行时与组件库打成一个文件：web/vendor-built/openui.js。
// 产物提交进仓库，前端仅在回复里出现 ```openui 代码块时按需懒加载。
// 改了 src/core/openui-library.ts 或升级 @openuidev/lang-core 后跑 npm run build:openui。
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

await build({
  entryPoints: [fileURLToPath(new URL("./openui-entry.js", import.meta.url))],
  outfile: fileURLToPath(new URL("../web/vendor-built/openui.js", import.meta.url)),
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2020",
  legalComments: "none",
  banner: { js: "/* @openuidev/lang-core + zod/v4，MIT 许可 */" },
  logLevel: "info",
});
