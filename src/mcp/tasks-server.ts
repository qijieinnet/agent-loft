import { MEMO_TOOLS } from "./memo-tools.js";
import { MCP_HUB_DEFINITIONS } from "./hub-tools.js";
// 定时任务工具的 MCP 服务（stdio）：给 agent 用的 list / create / update / delete。
// 环境变量 AGENT_LOFT_TOOLSET=skills 时换成技能工具（list / get / create / update_skill），走同一条通道。
//
// 这里只是个传话的：每次调用原样转给主进程（core/tasks-bridge.ts，经 unix socket），带上拉起时
// 定死的用户、对话和签名（见 core/tasks-mcp.ts）。校验、授权卡、真正的增删改都在主进程里做。
//
// 和记忆工具一样只实现 MCP 里用得到的那一小块；stdout 只能写协议消息，日志一律走 stderr。
import net from "node:net";

const socketPath = process.env.AGENT_LOFT_TASKS_SOCKET ?? "";
const caller = {
  user: process.env.AGENT_LOFT_TASKS_USER ?? "",
  conv: process.env.AGENT_LOFT_TASKS_CONV ?? "",
  sig: process.env.AGENT_LOFT_TASKS_SIG ?? "",
};
const tz = process.env.AGENT_LOFT_TZ || "服务端本地时区";
const botId = process.env.AGENT_LOFT_BOT_ID || "";
const channelId = process.env.AGENT_LOFT_CHANNEL_ID || "";

type Request = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

const SCHEDULE = {
  type: "object",
  description:
    `什么时候运行，按账号定时任务时区解释（会话启动时为 ${tz}，最新时区和当前时间以 list_tasks 为准）。kind 选一种：` +
    "once（一次：at 写「YYYY-MM-DD HH:MM」，或者 in_minutes 写多少分钟后）、" +
    "daily（每天 time 或 times）、weekdays（工作日 time 或 times）、weekly（每周 days 的 time 或 times，days 里 0=周日…6=周六）、" +
    "monthly（每月 day 日的 time 或 times）、hourly（每 every 小时一次，在第 minute 分）、cron（5 段 cron 表达式 expr）。" +
    "time 写「HH:MM」，同一天要跑多次时用 times 传多个「HH:MM」（最多 24 个）。两次运行至少隔 15 分钟。",
  properties: {
    kind: { type: "string", enum: ["once", "daily", "weekdays", "weekly", "monthly", "hourly", "cron"] },
    at: { type: "string", description: "once：运行时间，「YYYY-MM-DD HH:MM」" },
    in_minutes: { type: "number", description: "once：多少分钟之后（和 at 二选一）" },
    time: { type: "string", description: "daily / weekdays / weekly / monthly：单个执行时间，「HH:MM」" },
    times: { type: "array", items: { type: "string" }, description: "daily / weekdays / weekly / monthly：多个执行时间（可选），每项为「HH:MM」，如 [\"08:00\", \"09:00\", \"10:00\"]" },
    days: { type: "array", items: { type: "integer" }, description: "weekly：星期几，0=周日 … 6=周六" },
    day: { type: "integer", description: "monthly：几号（1-31）" },
    every: { type: "integer", description: "hourly：每几小时（1-23）" },
    minute: { type: "integer", description: "hourly：第几分（0-59）" },
    expr: { type: "string", description: "cron：分 时 日 月 周" },
  },
  required: ["kind"],
  additionalProperties: false,
};

const TOOLS = [
  {
    name: "list_tasks",
    description: "列出用户的定时任务（id、名称、频率、下次运行时间、最近一次结果），同时返回现在的时间。改、删任务之前先用它拿到 id。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "查看定时任务", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "create_task",
    description:
      "给用户建一个定时任务：到点 agent 会收到 prompt 并照着做，结果默认回到当前这条对话。用户说「每天 / 每周 / 明早 / 两小时后帮我……」时用。" +
      "notify 默认 smart：每次运行时由 agent 自己判断有没有需要告诉用户的事，没有就不提醒（适合「有更新才告诉我」）；always：每次都提醒。" +
      "prompt 要写成到点时独立可执行的完整指令（那时用户不在，不能再问他），需要对比时写清楚怎么判断（比如「和上次的结果比」「新版本号大于当前版本才算更新」）。" +
      "调用后会弹授权卡给用户确认，确认了才会建。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "简短的名称，比如「检查 agent-loft 更新」" },
        prompt: { type: "string", description: "到点时发给 agent 的完整指令" },
        schedule: SCHEDULE,
        notify: { type: "string", enum: ["smart", "always"], description: "smart：有需要才提醒（默认）；always：每次都提醒" },
        push: { type: "array", items: { type: "string", enum: ["web", "feishu", "weixin"] }, description: "要提醒时推送到哪些渠道：web（网页 / 桌面端系统通知，默认）、feishu（用户绑定的飞书私聊）、weixin（用户绑定的微信）。可多选；空数组表示只留在对话里不推送" },
        reply_to: {
          type: "string",
          enum: ["this_conversation", "dedicated"],
          description: "this_conversation：结果回到当前对话（默认）；dedicated：给任务单独开一条对话（和当前对话用同一个专家）",
        },
        fresh_context: {
          type: "boolean",
          description: "true：每次运行都不带之前的上下文，看不到聊天内容和以前的运行结果，更省 token。发到当前对话时会在独立的会话里运行，不打乱聊天。默认 false",
        },
        goal_condition: {
          type: "string",
          description: "可选：把任务设为「目标型任务（Goal）」，填写达成条件（如「PR 合并并发布 v1.2」）；目标达成后可自动停止后续运行",
        },
      },
      required: ["prompt", "schedule"],
      additionalProperties: false,
    },
    annotations: { title: "新建定时任务", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "update_task",
    description: "修改用户的一个定时任务：改名称、提示词、频率、提醒方式、是否携带上下文，或者暂停 / 恢复（enabled）。只给要改的字段。除了暂停以外的修改会弹授权卡让用户确认。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "任务 id（list_tasks 里的），形如 t_1a2b3c4d5e" },
        title: { type: "string" },
        prompt: { type: "string" },
        schedule: SCHEDULE,
        notify: { type: "string", enum: ["smart", "always"] },
        push: { type: "array", items: { type: "string", enum: ["web", "feishu", "weixin"] }, description: "要提醒时推送到哪些渠道：web（网页 / 桌面端系统通知，默认）、feishu（用户绑定的飞书私聊）、weixin（用户绑定的微信）。可多选；空数组表示只留在对话里不推送" },
        enabled: { type: "boolean", description: "false 暂停，true 恢复" },
        fresh_context: { type: "boolean", description: "true：每次运行不带之前的上下文；false：改回携带（之前不携带时运行的内容不会恢复）" },
        goal_condition: { type: "string", description: "可选：目标完成条件（传空字符串清除目标属性）" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { title: "修改定时任务", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "delete_task",
    description: "删掉用户的一个定时任务（用户要求删除 / 取消时用；只是暂时不想运行的话用 update_task 暂停）。会弹授权卡让用户确认。",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "任务 id" } },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { title: "删除定时任务", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

// ---------- 技能工具（AGENT_LOFT_TOOLSET=skills 时只报这几个） ----------

const VARS = {
  type: "array",
  description:
    "技能要用的环境变量（API 地址、密钥之类）。值由用户自己在网页上填，运行时注入到他的会话环境里，SKILL.md 里用 $NAME 引用。" +
    "变量名用大写字母、数字和 _，最好带上技能相关的前缀（比如 WEATHER_API_KEY）。",
  items: {
    type: "object",
    properties: {
      name: { type: "string" },
      description: { type: "string", description: "给用户看的说明：这是什么、去哪里拿" },
      secret: { type: "boolean", description: "密钥、令牌之类：网页上不回显" },
      required: { type: "boolean" },
      hosts: {
        type: "array",
        items: { type: "string" },
        description:
          "secret 时建议给：这个密钥只允许发往的地址（域名或 IP，可带端口，比如 api.example.com）。给了就是受保护的密钥：不放进环境变量，agent 看不到值，" +
          "只能用 skill_request 工具在请求里写 {{NAME}} 由 agent-loft 代发。这时 body 里要写成用 skill_request 调用，而不是 curl $NAME。",
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

const FILES = {
  type: "array",
  description: "技能附带的文件（脚本、模板、参考资料），路径相对技能目录，比如 scripts/fetch.sh。只支持文本。",
  items: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
    additionalProperties: false,
  },
};

const SKILL_TOOLS = [
  {
    name: "list_skills",
    description: "列出用户在 agent-loft 里启用着的技能（名字、说明、谁建的、变量配没配）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "查看技能", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_skill",
    description: "读一个技能的 SKILL.md 和附带文件清单；给 file 时读那个附带文件。改技能之前先读。",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "技能名" }, file: { type: "string", description: "附带文件的相对路径（可选）" } },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { title: "读技能", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "create_skill",
    description:
      "把一套做事的方法存成用户的技能（agent-loft 管理，Claude Code 和 Codex 都能用；格式同 Claude Code 的 SKILL.md）。" +
      "用户说「把这个做成技能 / 以后都这么做 / 存成 skill」时用。写法：description 一句话说清什么时候该用它（agent 靠它判断）；" +
      "body 是给 agent 的操作说明（Markdown），步骤具体、可以直接照做；要调接口的，把地址、密钥做成 vars，body 里用 $NAME 引用，不要把真实的密钥写进去。" +
      "调用后会弹授权卡给用户确认。建好后只有用户自己看得到，下一轮起可用。不要写到 ~/.claude/skills 之类的目录里，那是机器上的，只有管理员能用。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "技能名：小写字母、数字和 -，最长 48 个字符，全站唯一" },
        description: { type: "string", description: "什么时候用这个技能（一两句话）" },
        body: { type: "string", description: "SKILL.md 的正文（不含 frontmatter）" },
        files: FILES,
        vars: VARS,
      },
      required: ["name", "description", "body"],
      additionalProperties: false,
    },
    annotations: { title: "新建技能", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "skill_request",
    description:
      "替你发一个 HTTP 请求，url、headers、body 里的 {{变量名}} 由 agent-loft 换成用户在技能里填的值 —— 你看不到密钥本身。" +
      "技能里的受保护密钥（list_skills 里标了「受保护」的）只能这样用：只能写在 headers 或 url 的查询参数（? 后面）里，不能写进 body 和 url 的主机、路径；只发往用户确认过的地址，公网地址要用 https。普通变量写在哪都行。" +
      "不跟随跳转；响应里出现的变量值会被抹掉；最多返回 256KB 文本。",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"], description: "默认 GET" },
        url: { type: "string", description: "完整地址，比如 https://api.example.com/v1/weather?city=北京&key={{WEATHER_API_KEY}}" },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "比如 { \"Authorization\": \"Bearer {{MY_TOKEN}}\" }" },
        body: { type: "string", description: "请求体（JSON 记得自己序列化，并带上 content-type）" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    // openWorldHint 不标：Codex 见到它会先弹 MCP 审批（agent-loft 不接，等于拒绝）。能发往哪里由 agent-loft 自己卡着
    annotations: { title: "代发请求", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "update_skill",
    description: "修改用户自己建的一个技能：说明、正文、附带文件、变量，只给要改的。会弹授权卡让用户确认。分享出去的技能改了之后，装了的人也会用上新的。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "技能名（不能改名）" },
        description: { type: "string" },
        body: { type: "string", description: "新的 SKILL.md 正文（整段替换）" },
        files: FILES,
        delete_files: { type: "array", items: { type: "string" }, description: "要删掉的附带文件" },
        vars: VARS,
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { title: "修改技能", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const BOT_TOOLS = [
  {
    name: "bot_no_update",
    description:
      "在定时任务（smart 提醒）、事件自动分析或周期巡检（Heartbeat）中，确认本次没有需要打扰用户的更新/异常时调用此工具，" +
      "将本轮显式标记为静默并记下简短检查摘要，避免误推送（比纯文本暗号更可靠）。普通用户主动聊天不要调用。",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "一两句简短检查记录（留存日志，不推送给用户）" },
      },
      additionalProperties: false,
    },
    annotations: { title: "静默结束本轮巡检", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "bot_read_notebook",
    description: "读取当前 Bot 的工作状态本（Notebook），了解进行中的待办、上次巡检结论与未闭环事项。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "读取 Bot 工作状态本", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "bot_update_notebook",
    description: "更新当前 Bot 的工作状态本（Notebook，Markdown 纯文本，最多 4000 字），用于持续跟踪待办、巡检进度和关键上下文。写入时会整段替换，请先读取再合并。",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "新的工作状态本全文（Markdown）" },
      },
      required: ["content"],
      additionalProperties: false,
    },
    annotations: { title: "更新 Bot 工作状态本", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "bot_delegate",
    description:
      "跨 Bot 协助通信：不传 target_bot_id 时返回当前用户有权使用的其他 Bot 清单（含各自权限、职责与可访问的笔记/账本库）；" +
      "传入 target_bot_id 和 instruction 后，会弹授权卡由用户确认，让目标 Bot 用它自己的权限/工具执行并默认同步等待结果回传给你（wait=true），" +
      "只转发明确的 instruction 文字，不转发当前对话的私人记忆。",
    inputSchema: {
      type: "object",
      properties: {
        target_bot_id: { type: "string", description: "目标 Bot id（不填则列出可委托的其他 Bot 及能力）" },
        instruction: { type: "string", description: "交给目标 Bot 处理的完整查询或任务说明" },
        wait: { type: "boolean", description: "true（默认）：同步等待目标 Bot 完成并直接返回它的答复；false：仅派发给对方处理，不等待结果" },
        mode: {
          type: "string",
          enum: ["isolated", "main"],
          description: "isolated（默认）：在临时隔离会话中执行，不打断目标 Bot 主聊；main：直接发往目标 Bot 的主/共享对话",
        },
      },
      additionalProperties: false,
    },
    annotations: { title: "跨 Bot 协作委托", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "bot_verify_delegation",
    description:
      "核验当前会话的跨 Bot 委托授权凭据（由 agent-loft 服务端基于 HMAC 会话签名直接返回，无法被消息文本伪造）。" +
      "当你收到跨 Bot 协助请求、需要确认是否确实经过用户本人在平台「跨 Bot 授权卡」上批准，以及确认发起人身份（本 Bot 所有者或共享成员）与批准范围时，调用此只读工具。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { title: "核验跨 Bot 委托授权", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "bot_raise_request",
    description:
      "向当前 Bot 的「非阻塞请求收件箱」提交一条待用户事后处理的事项，调用后立即返回 request_id，不会阻塞当前轮次（7 天有效、重启不丢）。" +
      "适用于后台巡检/事件分析/定时任务或异步协作中需要用户回答问题（question）、去外部链接完成一步操作（step，仅限 https）、确认重要须知（notice）或配置凭据（access）。用户处理后结果会自动回传给 Bot 续跑。",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["question", "step", "notice", "access"], description: "请求类型：question 提问、step 外部步骤、notice 重要须知、access 凭据/权限申请" },
        title: { type: "string", description: "简短标题（最多 140 字）" },
        body: { type: "string", description: "详细说明与背景（可选）" },
        link: { type: "string", description: "可选的 https:// 外部操作链接（如 PR 页面、登录页）" },
        options: { type: "array", items: { type: "string" }, description: "可选预设回答选项（适合 question 类型）" },
        multi_select: { type: "boolean", description: "是否允许多选选项" },
      },
      required: ["kind", "title"],
      additionalProperties: false,
    },
    annotations: { title: "提交非阻塞待处理请求", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "bot_complete_request",
    description: "当你确认某条之前发起的非阻塞请求已经完成时，主动将其标为 done。",
    inputSchema: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "请求 ID（breq_ 开头）" },
        note: { type: "string", description: "完成备注（可选）" },
      },
      required: ["request_id"],
      additionalProperties: false,
    },
    annotations: { title: "标记请求已完成", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "bot_withdraw_request",
    description: "撤回一条不再需要用户处理的未关闭请求（标记为 withdrawn）。",
    inputSchema: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "请求 ID（breq_ 开头）" },
        reason: { type: "string", description: "撤回原因（可选）" },
      },
      required: ["request_id"],
      additionalProperties: false,
    },
    annotations: { title: "撤回待处理请求", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "bot_list_requests",
    description: "查看当前 Bot 的未处理请求收件箱（open 状态）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "查看待处理请求列表", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "bot_create_webhook_trigger",
    description:
      "在用户对话中为当前 Bot 创建一个外部 Webhook 事件监听触发器（会弹出授权卡让用户确认）。" +
      "安全边界：仅允许用户主动对话中调用；Webhook 密钥绝不会返回给模型，创建后请引导用户到 Bot 抽屉「例行与监听」点击「轮换密钥」复制明文密钥。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "监听名称，如「备份失败告警」" },
        mode: { type: "string", enum: ["notify_direct", "analyze_and_notify", "record_only"], description: "默认 notify_direct（0 Token 规则直推）" },
        severity: { type: "string", enum: ["normal", "urgent"], description: "默认 normal；urgent 穿透安静时段" },
        match_path: { type: "string", description: "可选 JSON 字段路径（默认 status），如 data.status" },
        match_op: { type: "string", enum: ["any", "equals", "not_equals", "status_changed"], description: "匹配条件，默认 any" },
        match_value: { type: "string", description: "equals / not_equals 时的目标值，如 failed" },
        cooldown_sec: { type: "number", description: "防风暴冷却秒数，默认 60" },
        analysis_prompt: { type: "string", description: "mode=analyze_and_notify 时的附加分析要求" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { title: "创建 Webhook 事件监听", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "bot_update_goal",
    description: "更新归属当前 Bot 的「目标型任务（Goal）」进度；当目标验收条件已达成时传 completed=true，自动完结并停止后续调度。",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "任务 ID（t_ 开头）" },
        progress: { type: "string", description: "当前阶段进度摘要" },
        completed: { type: "boolean", description: "是否已达成目标条件（true 将自动停止该任务后续运行）" },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
    annotations: { title: "更新目标任务进度", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "list_channels",
    description: "列出当前用户有权访问的所有 Bot 群组（名称、简介、成员 Bot 与负责人、默认目录）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "列出 Bot 群组", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "send_to_channel",
    description:
      "将一项明确的工作简报投递到指定的 Bot 群组中处理。群组成员看不到当前私聊上下文，请把目标、背景、关键路径与期望结果写完整。" +
      "可选指定 target_bot_ids；不传则由群组负责人决定。wait=true 时等待群组处理完成并取回结论。",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "目标群组 ID（从 list_channels 获取，ch_ 开头）" },
        text: { type: "string", description: "完整工作简报与要求" },
        target_bot_ids: { type: "array", items: { type: "string" }, description: "可选：指定由群组内哪几个 Bot 处理" },
        wait: { type: "boolean", description: "是否等待结果返回（默认 false 异步投递）" },
      },
      required: ["channel_id", "text"],
      additionalProperties: false,
    },
    annotations: { title: "向群组投递任务", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

const CHANNEL_TOOLS = [
  {
    name: "channel_history",
    description: "查看当前群组更早的共享消息记录，或按 message_id 读取单条被截断的完整消息。只读，不唤醒其他成员。",
    inputSchema: {
      type: "object",
      properties: {
        before_seq: { type: "integer", description: "读取该序号之前的消息" },
        limit: { type: "integer", description: "返回条数（1-50，默认 20）" },
        message_id: { type: "string", description: "读取指定消息的完整正文" },
      },
      additionalProperties: false,
    },
    annotations: { title: "查看群组历史", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "channel_assign",
    description:
      "将当前任务中的一部分子任务派发给本群组另一位专业 Bot（对方会在群组内执行并展示过程），立即返回任务 ID。同批任务派完后结束本轮，系统将自动唤醒你汇总。不要轮询或提前答复。" +
      "涉及修改共享目录文件时，可在 resources 中声明 workspace:<目录路径> 以自动串行防冲突。",
    inputSchema: {
      type: "object",
      properties: {
        target_bot_id: { type: "string", description: "本群组目标成员 Bot ID" },
        task: { type: "string", description: "交给对方的明确子任务说明" },
        expected_result: { type: "string", description: "期望对方返回的结果格式或验收标准" },
        resources: { type: "array", items: { type: "string" }, description: "可选资源锁，如 workspace:/path/to/repo 或 browser" },
        depends_on: { type: "array", items: { type: "string" }, description: "本轮已有的必要委托 ID。仅当前置任务全部成功后才启动，例如审核依赖开发。" },
        wait: { type: "boolean", description: "是否纳入本轮自动等待和汇总（默认 true）。false 为独立派发，不唤醒负责人。" },
      },
      required: ["target_bot_id", "task"],
      additionalProperties: false,
    },
    annotations: { title: "群组内派发子任务", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "channel_transfer",
    description: "将当前整单任务直接转交给本群组更合适的另一位 Bot 负责。调用后即可简短说明已转交并结束本轮回复。",
    inputSchema: {
      type: "object",
      properties: {
        target_bot_id: { type: "string", description: "本群组接手成员 Bot ID" },
        task: { type: "string", description: "转交的完整任务说明与上下文" },
        expected_result: { type: "string", description: "期望产出" },
        resources: { type: "array", items: { type: "string" }, description: "可选资源锁" },
      },
      required: ["target_bot_id", "task"],
      additionalProperties: false,
    },
    annotations: { title: "群组内转交任务", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "channel_reply",
    description: "向本群组另一位成员 Bot 发起一次简短核对或提问（每轮上限 2 次），同步等待对方简短答复后继续完成你的任务。",
    inputSchema: {
      type: "object",
      properties: {
        target_bot_id: { type: "string", description: "本群组成员 Bot ID" },
        text: { type: "string", description: "简短问题或核对内容（最多 2000 字）" },
        message_id: { type: "string", description: "可选：引用的对方消息 ID" },
      },
      required: ["target_bot_id", "text"],
      additionalProperties: false,
    },
    annotations: { title: "群组内成员互问", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "channel_memories",
    description: "列出当前群组已保存的全部专属记忆（含 memoryId、分层与类型）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "查看群组记忆", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "channel_remember",
    description: "保存一条专属于当前群组的长期记忆（项目规范、仓库路径、接口约定或禁区等），本群组所有成员可见。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "要记住的精简事实（最多 500 字）" },
        core: { type: "boolean", description: "是否为长期核心约定（核心条目优先常驻群组上下文）" },
        kind: { type: "string", enum: ["fact", "preference", "constraint"], description: "语义类型：fact 事实（默认）、preference 偏好/规范、constraint 禁区约束" },
        valid_until: { type: "string", description: "可选到期日期（YYYY-MM 或 YYYY-MM-DD），到期后自动归档" },
      },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: { title: "写入群组记忆", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "channel_update_memory",
    description: "更新当前群组中已有的一条专属记忆（旧内容会自动留在改动历史中供检索与撤销）。",
    inputSchema: {
      type: "object",
      properties: {
        memory_id: { type: "string", description: "群组记忆 ID（cmem_ 开头）" },
        text: { type: "string", description: "更新后的精简内容（最多 500 字）" },
        core: { type: "boolean", description: "可选：设为 true 提升为核心记忆，false 设为活跃记忆" },
        kind: { type: "string", enum: ["fact", "preference", "constraint"], description: "可选：调整语义类型" },
        valid_until: { type: "string", description: "可选到期日期（YYYY-MM 或 YYYY-MM-DD）" },
      },
      required: ["memory_id", "text"],
      additionalProperties: false,
    },
    annotations: { title: "更新群组记忆", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "channel_search_memory",
    description: "按关键词检索当前群组的全部专属记忆（包括未注入系统提示的、已归档的以及历史改写前的旧内容）。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词，多个词用空格分隔" },
        limit: { type: "number", description: "最多返回几条（默认 10，最多 30）" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { title: "搜索群组记忆", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "channel_forget_memory",
    description: "删除当前群组中过时或错误的某条专属记忆（软删除进回收站，可撤销或恢复）。",
    inputSchema: {
      type: "object",
      properties: {
        memory_id: { type: "string", description: "群组记忆 ID（cmem_ 开头）" },
      },
      required: ["memory_id"],
      additionalProperties: false,
    },
    annotations: { title: "删除群组记忆", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "channel_read_notebook",
    description: "读取当前群组的共享工作状态本（Notebook），了解项目最新进展与待办。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "读取群组状态本", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "channel_update_notebook",
    description: "更新当前群组的共享工作状态本（Notebook），记录阶段性结论、变更文件与后续待办。",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "完整 Markdown 内容（最多 8000 字）" },
      },
      required: ["content"],
      additionalProperties: false,
    },
    annotations: { title: "更新群组状态本", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const toolset = process.env.AGENT_LOFT_TOOLSET;
const ACTIVE = toolset === "mcp_hub" ? MCP_HUB_DEFINITIONS :
  toolset === "memos"
    ? MEMO_TOOLS
    : toolset === "skills"
      ? SKILL_TOOLS
      : channelId
        ? [...TOOLS, ...BOT_TOOLS, ...CHANNEL_TOOLS]
        : botId
          ? [...TOOLS, ...BOT_TOOLS]
          : TOOLS;

function text(t: string, isError = false) {
  return { content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) };
}

/** 转给主进程，等它回一行 JSON */
function forward(tool: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  return new Promise((resolve) => {
    if (!socketPath || !caller.user || !caller.conv) {
      resolve({ text: `内置工具没有正确配置（缺少用户或对话）。`, isError: true });
      return;
    }
    const sock = net.createConnection(socketPath);
    let buf = "";
    let done = false;
    const finish = (r: { text: string; isError?: boolean }) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(r);
    };
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify({ ...caller, tool, args })}\n`));
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const n = buf.indexOf("\n");
      if (n < 0) return;
      try {
        const res = JSON.parse(buf.slice(0, n)) as { text?: string; isError?: boolean };
        finish({ text: String(res.text ?? ""), ...(res.isError ? { isError: true } : {}) });
      } catch {
        finish({ text: "agent-loft 返回的内容看不懂。", isError: true });
      }
    });
    sock.on("error", (err) => finish({ text: `连不上 agent-loft（${err.message}）。它可能刚重启过，开个新会话再试。`, isError: true }));
    sock.on("close", () => finish({ text: "agent-loft 断开了连接。", isError: true }));
  });
}

async function handle(req: Request): Promise<unknown> {
  switch (req.method) {
    case "initialize":
      return {
        protocolVersion: typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: `agent-loft-${toolset ?? "tasks"}`, version: "1.0.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: ACTIVE };
    case "tools/call": {
      const params = req.params ?? {};
      const name = String(params.name ?? "");
      if (!ACTIVE.some((t) => t.name === name)) return text(`没有工具 ${name}`, true);
      const res = await forward(name, (params.arguments as Record<string, unknown> | undefined) ?? {});
      return text(res.text, !!res.isError);
    }
    default:
      throw Object.assign(new Error(`不支持 ${req.method}`), { code: -32601 });
  }
}

function reply(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function onLine(line: string): void {
  if (!line.trim()) return;
  let req: Request;
  try {
    req = JSON.parse(line) as Request;
  } catch {
    reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON 解析失败" } });
    return;
  }
  const isRequest = req.id !== undefined && req.id !== null;
  // 不按顺序等：一个调用在等授权卡的时候，ping 之类照样要回
  handle(req).then(
    (result) => {
      if (isRequest) reply({ jsonrpc: "2.0", id: req.id, result });
    },
    (err) => {
      if (!isRequest) return;
      const code = (err as { code?: number }).code ?? -32603;
      reply({ jsonrpc: "2.0", id: req.id, error: { code, message: err instanceof Error ? err.message : String(err) } });
    },
  );
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let n: number;
  while ((n = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, n);
    buf = buf.slice(n + 1);
    onLine(line);
  }
});
process.stdin.on("end", () => process.exit(0));
