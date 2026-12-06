# 个人与共享 Bot 实现方案（已落地）

agent-loft 的 Bot 功能将任意已有专家包装为**永远在线、拥有持续身份、支持事件驱动主动触达与跨 Bot 协助**的联系人，固定置顶在 Web 侧栏的「Bot」分区，与现有会话、专家、权限审批、多端推送深度复用，不额外常驻进程，也不复制独立前端应用。

## 核心架构与数据模型

- **数据层**（[bots-schema.ts](../src/core/bots-schema.ts)、[db.ts](../src/core/db.ts)）：
  - `bots`：Bot 实体（`owner`、`expert_id`、`name`、`avatar`、`bio`、`shared`、`main_conv_key`、心跳巡检配置与默认通知策略）。
  - `bot_members`：多人成员关系，保存每位成员的角色（`owner`/`member`）、独立私聊分身会话 `dm_conv_key`、以及各自的 `notify_policy`（推送渠道、安静时段、自动降级）。
  - `bot_notebooks`：每个 Bot 一份 Markdown 工作状态本，带乐观锁版本号 `rev`（防止并发覆盖）。
  - `bot_triggers` & `bot_events`：外部 Webhook、定时 HTTP 轮询、系统内部事件触发器配置，以及带 SQLite 租约（`lease_until`）和幂等去重的事件收件箱。
  - `bot_deferred_notices`：安静时段积压队列，走出安静时段后合并推送为一条晨报汇总。
  - `memory_items.bot_id`：复用现有记忆系统，支持按 Bot 归属标记和筛选专属记忆。
- **领域与核心逻辑**（[bots.ts](../src/core/bots.ts)）：
  - Bot 永久主对话不走普通会话 TTL 过期；当上下文占用 ≥ 80% 时，Web 端自动在输入框上方提示一键滚存（`rolloverBotConversation`），旧会话只读归档，Notebook 与记忆无缝延续。
  - 每次发消息或派发任务前检查专家、引擎及共享权限可用性（`botUnavailableReason`），撤权或停用引擎时明确提示原因，严禁静默切换底层引擎。

## 多人模式与安全隔离

- **形态 A（个人私有 Bot）**：严格按 `owner` 隔离，同站其他成员甚至管理员均无法查看或操作他人的私有 Bot、状态本、触发器与聊天记录。
- **形态 B（多人共享 Bot）**：
  - 所有受邀成员共享同一个 `main_conv_key`（`botRole="shared"`），消息自动记录并展示发言者（Web 与飞书均标注 `【发言人】`）。
  - **零个人记忆泄露**：共享群对话强制剥离所有成员的个人记忆与个人档案，只注入 Bot 职责、Notebook 及共享上下文。
  - **个人私聊分身**：每位成员可在共享 Bot 下按需开启独立的私聊分身（`dm_conv_key`），私聊中可使用各自的个人记忆，互不可见。
  - **成员清理与所有权移交**：支持移除成员、移交 Bot 所有权；删除账号时自动清理其私有 Bot、成员关系及待投递通知。

## 事件驱动、Zero-LLM 预检与主动推送

- **触发器引擎**（[bot-triggers.ts](../src/core/bot-triggers.ts)、[bot-runner.ts](../src/core/bot-runner.ts)）：
  - **Webhook**（`POST /api/bot-hooks/:triggerId`）：独立 256-bit Bearer Token（SHA-256 哈希存储、支持轮换），先由服务端做字段规则匹配、冷却与幂等去重，未命中零 token 短路。
  - **HTTP 轮询**：支持自定义请求头（敏感头如 `Authorization`/`X-API-Key` 返回时自动脱敏为 `••••`，更新时保留原值），强制 `ipaddr.js` SSRF 校验（普通成员禁止私网/内网/HTTP）；通过 ETag、Last-Modified、Body Hash 与 JSONPath 游标在零模型调用下检测变化。
  - **系统内部事件**：管理员可订阅本机数据库备份结果等内部事件。
  - **例行巡检（Heartbeat）**：按设定周期由服务端先做条件预检，可选轻量 Scout 模型做二次研判，无异常静默。
  - **安全分析沙箱**：`analyze_and_notify` 模式在独立 `botRole="analysis"` 会话中运行，权限强制封顶在 `ask`，外部负载包裹 `<untrusted-event-data>` 防提示词注入。
- **跨渠道投递与安静时段晨报**（[bot-notifier.ts](../src/core/bot-notifier.ts)）：
  - 支持 Web Push、飞书、微信多渠道投递；微信因 24h 窗口等失败时自动降级到 Web / 飞书。
  - 支持跨午夜安静时段：普通通知暂存至 `bot_deferred_notices`，走出安静时段后由 `flushDueMorningDigests` 合并推送一条「🌅 安静时段汇总」；紧急级别（`urgent`）穿透安静时段。

## 跨 Bot 双向协助（Delegation）

- **同步 Request-Reply 与异步派发**（[bot-delegation.ts](../src/core/bot-delegation.ts)）：
  - 所有支持 Loft MCP 的引擎均挂载 `bot_read_notebook`、`bot_update_notebook`、`bot_delegate` 工具（通过 [memory-server.ts](../src/mcp/memory-server.ts) 与 [tasks-server.ts](../src/mcp/tasks-server.ts) 暴露）。
  - 例如无账本权限的个人助理 Bot A，可调用 `bot_delegate` 向有账本 MCP 权限的财务 Bot B 发起同步查询：
    1. 校验调用者对目标 Bot 的访问权限，拦截循环调用（`A→B→A`）并限制最大调用深度 ≤ 2；
    2. 在发起方会话弹出明确授权确认卡，经用户批准后才执行；
    3. 在隔离的 `botRole="delegation"` 会话中以目标 Bot B 自身的专家、权限、技能与 MCP 运行，并将结果直接回传给 Bot A。

## 跨端入口（Web / 飞书 / 微信）

- **Web 工作台**（[bots.js](../web/views/bots.js)、[bots.css](../web/css/bots.css)、[bots-api.ts](../src/channels/web/bots-api.ts)）：
  - 侧栏顶部固定「Bot」分区，支持新建/编辑（含 128×128 头像图片裁剪上传）、直接进入主对话或私聊分身、未读/异常角标，以及右侧 5 页签抽屉（概览 / 状态本 / 触发与事件 / 定时任务 / 记忆与成员）。
- **飞书通道**（[feishu/bot.ts](../src/channels/feishu/bot.ts)、[feishu/cards.ts](../src/channels/feishu/cards.ts)）：
  - `/bot` 命令列出当前绑定账号可访问的所有 Bot 并一键接上主对话或私聊分身。
  - Bot 主动推往飞书的通知卡片自带「接上此 Bot 追问」主按钮，点击即可把当前飞书私聊挂接到该 Bot 会话。
  - 飞书机器人支持配置 `boundBotId` 实现 **1:1 专属绑定**，私聊发消息直达对应 Bot，并对非成员严格鉴权拒绝。
- **微信通道**（[weixin/bot.ts](../src/channels/weixin/bot.ts)）：支持 `/bot` 切换聊天对象与接收 Bot 主动提醒。
