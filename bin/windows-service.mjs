import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { controlHost } from "./windows-host.mjs";
import { registerTask, startTask, taskInstalled, unregisterTask } from "./windows-task.mjs";

const [action, home, entry] = process.argv.slice(2);
switch (action) {
  case "install": {
    if (taskInstalled(home)) { startTask(home); break; }
    const config = path.join(home, "config.json");
    const port = fs.existsSync(config) ? (JSON.parse(fs.readFileSync(config, "utf8")).web?.port ?? 8800) : 8800;
    await registerTask({ home, entry, node: process.execPath, host: fileURLToPath(new URL("./windows-host.mjs", import.meta.url)), port });
    console.log("Windows 启动任务已注册。日志：" + path.join(home, "logs"));
    break;
  }
  case "restart":
    if (!await controlHost(home, "restart")) startTask(home);
    break;
  case "stop":
    await controlHost(home, "stop");
    break;
  case "uninstall":
    await controlHost(home, "stop");
    await unregisterTask(home);
    break;
  case "status":
    console.log(taskInstalled(home) ? "已注册 Windows 开机启动任务" : "没有注册 Windows 开机启动任务");
    break;
  default: throw new Error("用法：agent-loft service install | restart | stop | status | uninstall");
}
