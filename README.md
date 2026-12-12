<p align="center"><img src="web/icon.svg" width="80" alt=""></p>
<h1 align="center">Agent Loft</h1>
<p align="center"><strong>自托管的个人 AI 工作台</strong></p>
<p align="center">把 Codex、Claude Code 等智能体放在自己的电脑或服务器上。<br>让它们记住偏好、整理笔记、定时巡检，也能分头写代码、互相接手任务。</p>

<p align="center">
  <a href="https://qijieinnet.github.io/agent-loft/">项目主页</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/产品介绍.md">图文导览</a> ·
  <a href="docs/使用指南.md">使用指南</a> ·
  <a href="docs/参考手册.md">配置与部署</a> ·
  <a href="https://github.com/qijieinnet/agent-loft/releases">下载桌面端</a>
</p>

[![精选片段。频道协作，Git 工作树交接，手机授权与远程终端，家庭徒步笔记，引擎设置，早晚行程提醒](docs/media/demo.gif)](docs/media/agent-loft.mp4)

<p align="center"><a href="https://github.com/qijieinnet/agent-loft/raw/refs/heads/main/docs/media/agent-loft.mp4">下载完整演示 · 45 秒 · 1080p</a>　<sub>当前 Web 界面，使用模拟数据</sub></p>

## 想把哪件事交给 AI？

| 场景 | 可以怎么用 |
| --- | --- |
| [多智能体协作](docs/产品介绍.md#一次提问分头检查) | 把多个 Bot 放进频道，指定负责人拆分任务，展开委托查看每位成员的结论。频道也能绑定飞书群。 |
| [跨引擎交接](docs/产品介绍.md#让另一个引擎接手) | 如果 Claude Code 的额度用完，从「交接给」选择 Codex。新对话会带上需求、近期对话、任务清单和工作区情况，原对话保留。想并行试两种实现，可以把任务交接到独立的 Git 工作树，验证后再合并。 |
| [手机授权与远程终端](docs/产品介绍.md#离开电脑也能继续) | 通过 PWA 接收推送，跨会话审批。从飞书用 `/web` 续接网页对话，或在微信和飞书用 `/bot` 选择助手。在会话旁查文件、[看每轮 Git 差异](docs/使用指南.md#交接和隔离工作树)、打开终端。需要图形界面时可连接远程桌面。 |
| [记忆与知识库](docs/产品介绍.md#把讨论变成可编辑的笔记) | 把聊天中整理好的路线存进备忘录，关联装备清单，和家人一起勾选待办。可以只给助手读取这个笔记库的权限。启用个人记忆后，还能跨对话保留偏好、检索上次讨论过的方案。 |
| [引擎与实例](docs/产品介绍.md#管理多台机器) | 按任务选择引擎。在桌面端查看各实例的运行状态、待处理请求和用量。按需同步个人记忆或指定的本地笔记库。 |
| [个人助手](docs/产品介绍.md#让助手按时工作) | 同一条任务可以早晚各提醒一次。另一条任务每天检查相册备份，只在失败或漏备时提醒。需要读取日历或备份记录时，先为助手接入相应的技能或工具。也可以给 Bot 配置工作状态本、定时巡检、Webhook 或 HTTP 轮询。可稍后回答的问题留在「请求」里，等你回复后再继续。 |

<p align="center">
  <a href="docs/产品介绍.md#让另一个引擎接手"><img src="docs/media/handoff.png" width="48%" alt="从性能对比对话交接到隔离工作树"></a>
  <a href="docs/产品介绍.md#把讨论变成可编辑的笔记"><img src="docs/media/notes.png" width="48%" alt="生活手记里的周末徒步计划和装备清单"></a>
</p>

对话里还可以**划词追问**、引用选段、分叉尝试其他方案，或用 Codex 实时语音交流。回复可呈现交互图表、流程图和相册，附件和生成的文件可以在资料库找回。

## 快速开始

服务端支持 Linux、macOS 和 Windows x64。命令行安装建议用 Node.js 24，最低版本为 22.13，部分引擎要求更高。也可以直接下载 [桌面安装包](https://github.com/qijieinnet/agent-loft/releases) 连接已有实例，或按[桌面端指南](docs/参考手册.md#桌面端)安装本机服务。

```bash
npm install -g agent-loft
agent-loft start
```

1. 打开 [localhost:8800](http://localhost:8800)，输入终端里的设置码，创建管理员账号。
2. 打开 **设置 → 智能体 → 专家与引擎**，选一个引擎，在 **实例配置** 中按提示安装、登录或配置凭据。只需配好一个就能开始。
3. 点 **新建**，选项目目录和专家。可以先问「请读一下这个项目，告诉我怎么启动、怎么跑测试，先别改文件」。

要开机自启，按 `Ctrl+C` 停止前台服务，再执行 `agent-loft service install`。遇到问题先运行 `agent-loft doctor`，查看[故障排查](docs/使用指南.md#故障排查)。

## 可接入的引擎

**Codex · Claude Code · WorkBuddy · pi · DeepSeek Harness（dsh）· Google Antigravity · TRAE 企业版**

想用本地模型，可以在 pi 中配置 Ollama、LM Studio 等服务。引擎支持的审批、分叉、工具和登录方式各有差异，详见[引擎配置](docs/参考手册.md#引擎)。

## 远程使用前

- **只用飞书**时，服务端主动连接飞书，无需给家里的机器开放公网端口。远程使用网页请配置[受保护的 HTTPS 入口](docs/使用指南.md#从外网访问)，不要直接暴露 8800 端口。
- **只和信任的人共用实例**。账号可以分开管理会话和权限，底层进程仍使用同一系统账号。远程终端能直接运行命令，请谨慎授权。
- **自托管的范围**包括工作区、配置和会话存储。模型服务、消息渠道和外部工具仍会收到调用所需的内容，费用由对应服务商收取。详见[权限和数据边界](docs/参考手册.md#安全)。

## 参与开发

```bash
npm install
npm run dev
npm run typecheck
npm test
```

开发实例使用 `.dev/`。参阅[代码结构与扩展](docs/参考手册.md#结构) · [项目介绍页源码](docs/index.html) · [反馈问题](https://github.com/qijieinnet/agent-loft/issues) · [MIT 许可证](LICENSE)
