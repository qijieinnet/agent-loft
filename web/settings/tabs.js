// 目录、对象内标签、旧链接、搜索共用稳定 ID。搜索只使用静态描述与启动时已有的引擎权限。
export const engineLabels = {
  pi: "Pi", omp: "OMP", codex: "Codex", agy: "Antigravity", claude: "Claude Code",
  workbuddy: "WorkBuddy", dsh: "dsh（DeepSeek）", trae: "TRAE 企业版",
};
export const engineIds = Object.keys(engineLabels);

const personal = "我的账号", instance = "本实例";
const security = () => import("./security.js");
const memory = () => import("./memory.js");
const agents = () => import("./agents.js");
const experts = () => import("./experts.js");
const general = () => import("./general.js");
const users = () => import("./users.js");

function entry(id, label, icon, keywords, load, method, options = {}) {
  return { id, label, icon, keywords, load, method, scope: personal, ...options };
}

const groups = {
  个人: [
    entry("account", "账号与设备", "shield", "账号 登录 退出 改名 改密码 登录设备 下线", security, "accountTab"),
    entry("notifications", "通知", "chat", "系统通知 开启通知 推送 测试通知 已订阅设备 提醒", () => import("./notify.js"), "notifyTab"),
    entry("memory", "记忆与历史", "clipboard", "记忆库 画像 MEMORY 记住的事 归档 回收站 摘要 日志 溯源", memory, "memoryTab", { tab: "记忆库" }),
    entry("memory-prefs", "记忆偏好", "edit", "关于我 记忆开关 聊天历史 自动整理 自我介绍 整顿", memory, "memoryPrefsTab", { parent: "memory", tab: "记忆偏好" }),
    entry("memory-data", "个人数据导入导出", "clipboard", "导入记忆 导出记忆 导出聊天记录", memory, "memoryDataTab", { parent: "memory", tab: "导入导出" }),
  ],
  智能体: [
    entry("experts", "专家与引擎", "spark", "换模型 专家模型 内置权限 默认加载 共享 新建专家 自定义专家", experts, "expertsTab", { scope: "" }),
    entry("defaults", "我的默认", "spark", "默认权限 默认加载 个人偏好 加载工具 技能 MCP", () => import("./agent-defaults.js"), "defaultsTab", { parent: "experts", tab: "我的默认" }),
    entry("engines", "引擎与模型", "bolt", "换模型 引擎 实例默认模型 默认思考程度 API Key 登录 沙箱 标题 运行环境 启用", agents, "agentsTab", { parent: "experts", tab: "实例配置", config: true }),
    entry("commands", "斜杠命令", "terminal", "快捷命令 自定义命令 指令 命令列表", () => import("./commands.js"), "commandsTab", { parent: "experts", tab: "斜杠命令", config: true }),
    entry("skills", "技能", "bolt", "安装技能 技能包 上传 共享技能 变量", () => import("./skills.js"), "skillsTab"),
    entry("mcp", "MCP", "plug", "工具服务 共享 MCP 凭据 密钥 添加服务", experts, "mcpTab"),
    entry("usage", "用量与额度", "clock", "Token 费用 统计 成本", () => import("./usage.js"), "usageTab", { tab: "用量统计" }),
    entry("quota", "侧栏额度", "bolt", "订阅额度查询 侧边栏 快捷显示", agents, "quotaTab", { parent: "usage", tab: "侧栏额度", scope: "当前浏览器" }),
    entry("quota-query", "额度查询", "clock", "订阅额度查询 自动刷新间隔", agents, "quotaQueryTab", { parent: "usage", tab: "额度查询", config: true }),
  ],
  连接与同步: [
    entry("weixin", "微信", "plug", "微信 扫码 重连 微信专家 微信 Bot 绑定 解除 ClawBot", () => import("./weixin.js"), "weixinTab"),
    entry("bindings", "飞书", "feishu", "生成绑定码 绑定飞书 配对个人账号", security, "bindingsTab", { tab: "我的绑定" }),
    entry("feishu", "机器人管理", "feishu", "飞书机器人 Lark 机器人 配对请求 已配对 指令面板 默认专家 绑定 Bot", () => import("./feishu.js"), "feishuTab", { parent: "bindings", tab: "机器人管理", config: true }),
    entry("links", "跨实例同步", "link", "实例互联 跨服务器 通道 实例通道 配对码 Cloudflare Access 中转 实例通信", () => import("./links.js"), "linksTab", { tab: "实例通道" }),
    entry("memory-sync", "记忆同步", "clipboard", "记忆同步 同步记忆 中转 通道 记忆冲突", () => import("./memory-sync.js"), "showMemorySync", { parent: "links", tab: "记忆同步" }),
    entry("memo-sync", "备忘录同步", "notebook", "本地笔记库 跨设备同步 中转 通道 冲突 同步范围", () => import("./memo-sync.js"), "memoSyncTab", { parent: "links", tab: "备忘录同步" }),
  ],
  实例管理: [
    entry("users", "成员与权限", "shield", "成员 添加用户 设备 管理员 权限 远程控制 工作区 Git", users, "usersTab"),
    entry("sessions", "会话规则", "shield", "工作目录 工作区 闲置 超时 Claude 总是允许 白名单", general, "conversationTab", { config: true }),
    entry("remote", "终端与桌面", "monitor", "远程控制 网页终端 桌面 VNC Mac 屏幕共享", general, "remoteTab", { config: true }),
    entry("device-control", "设备控制", "pointer", "设备控制 控制电脑 电脑控制 浏览器控制 桌面控制 agent-browser cua-driver 自动化 MCP", () => import("./device-control.js"), "deviceControlTab", { config: true }),
    entry("network", "网络访问", "plug", "局域网 监听地址 改端口", general, "networkTab", { config: true }),
    entry("servers", "服务器切换", "monitor", "切换服务器 允许被嵌入 iframe", () => import("./servers.js"), "serversTab", { config: true }),
    entry("service", "服务维护", "gear", "全量备份 数据库备份 备忘录备份 WebDAV S3 云同步 加密 升级 检查更新 版本 重启 服务状态 设备资源 CPU 内存 负载 磁盘 监控", users, "systemTab"),
  ],
};
export const directory = Object.entries(groups).flatMap(([group, entries]) => entries.map(item => {
  const admin = group === "实例管理" || !!item.config;
  return { ...item, group, admin, scope: admin ? instance : item.scope, engine: item.parent === "experts" };
}));

export function pagesFor(admin) {
  return directory.filter(item => !item.admin || admin).map(item =>
    item.id === "usage" && admin ? { ...item, scope: instance } : item);
}

const legacy = {
  "bindings/weixin": "weixin", "bindings/feishu": "bindings", "engines/quota": "quota",
  "memory/sync": "memory-sync", "memory/data": "memory-data", "实例互联": "links",
  "账号": "account", "记忆": "memory", "用量": "usage", "订阅额度查询": "quota", "成员": "users", "专家": "experts",
  "账号绑定": "bindings", "账号与安全": "account", "我的账号": "account", "设备通知": "notifications",
  "模型与运行环境": "engines", "会话与授权": "sessions", "对话": "sessions", "通用": "sessions",
  "授权": "sessions/approval", "命令": "commands", "快捷命令": "commands",
  "飞书机器人": "feishu", "飞书": "feishu", "远程控制": "remote",
  "多服务器": "servers", "服务器": "servers", "用户与权限": "users", "用户": "users", "服务与更新": "service",
};
// location.hash 中的中文会被浏览器编码，旧版本还会记住组名和组内最后一页。
const oldGroups = { "助手": "智能体", "连接": "连接与同步", "管理": "实例管理" };
export function resolvePage(name, isAdmin, remembered) {
  if (name?.includes("%")) {
    try { name = decodeURIComponent(name); } catch { return; }
  }
  if (name === "飞书" && !isAdmin) return "bindings";
  if (name === "Agent") return isAdmin ? "engines" : "experts";
  if (name === "系统") return isAdmin ? "service" : "notifications";
  if (Object.hasOwn(legacy, name)) return legacy[name];
  const group = Object.hasOwn(oldGroups, name) ? oldGroups[name] : name;
  if (Object.hasOwn(groups, group)) {
    const saved = remembered?.(name) || remembered?.(group);
    const item = directory.find(p => p.id === saved && (!p.admin || isAdmin));
    // 旧「连接」中的服务器和远程设置已迁到「实例管理」。
    if (item && (item.group === group || (name === "连接" && ["remote", "servers", "network"].includes(item.id)))) return item.id;
    return groups[group][0].id;
  }
  return directory.find(p => p.label === name)?.id || name;
}

export const sections = {
  service: [
    ["metrics", "设备资源", "CPU 内存 负载 磁盘 进程 资源监控"],
    ["backup", "全量备份与云同步", "数据库备份 备忘录备份 WebDAV S3 加密 备份整个实例"],
  ],
  account: [["timezone", "定时任务时区", "时间 时区 定时任务 北京时间"], ["rename", "修改账号名称", "改名 用户名"], ["password", "修改密码", "改密码 登录密码"], ["devices", "登录设备", "下线设备"]],
  notifications: [["bots", "Bot 通知与安静时段", "消息渠道 免打扰"], ["tasks", "定时任务投递", "任务通知 提醒渠道"]],
  bindings: [["feishu", "飞书个人账号绑定码", "飞书账号 绑定飞书 生成绑定码"]],
  weixin: [["bot", "微信绑定 Bot", "微信 Bot 解绑 切换 Bot ClawBot"]],
  "memory-prefs": [["about", "关于我", "自我介绍"], ["automatic", "自动整理与聊天历史", "以前的聊天 历史索引"]],
  defaults: engineIds.flatMap(id => [
    [id, engineLabels[id] + " 默认权限", "个人默认 权限 授权"],
    [id + "-skills", engineLabels[id] + " 技能", "默认加载 加载工具"],
    ...(id === "trae" ? [] : [[id + "-mcp", engineLabels[id] + " MCP", "默认加载 加载工具"],
      [id + "-memos", engineLabels[id] + " 备忘录权限", "笔记库 读写"]]),
  ]),
  commands: engineIds.map(id => [id, engineLabels[id] + " 斜杠命令", "快捷命令 指令"]),
  engines: [
    ...engineIds.map(id => [id, engineLabels[id] + " 实例配置", "引擎 默认模型 换模型 启用 运行环境 默认思考程度 " +
      ({ dsh: "DeepSeek Harness", omp: "Oh My Pi omp CLI ACP", trae: "字节 traecli CLI", agy: "Google agy CLI" }[id] || "")]),
    ["codex-sandbox", "Codex 沙箱", "沙箱权限限制"], ["codex-path", "Codex 可执行文件", "路径 CLI"],
    ["pi-providers", "Pi 模型服务商", "API Key 订阅登录"], ["workbuddy-site", "WorkBuddy 账号站点", "腾讯 CodeBuddy"], ["dsh-patch", "dsh 补丁文件", "patch"], ["omp-models", "OMP 模型配置（models.yml）", "Oh My Pi models.yml 自定义服务商 API Key"], ["omp-config", "OMP 配置覆盖", "Oh My Pi omp config models.yml"],
  ],
  sessions: [["workspace", "工作目录", "workspace"], ["approval", "授权等待时间", "授权超时"], ["allowlist", "Claude 总是允许名单", "白名单"]],
  "device-control": [
    ["browser", "浏览器控制（agent-browser）", "浏览器 网页 自动化 agent-browser"],
    ["desktop", "电脑桌面控制（cua-driver）", "桌面 键鼠 截屏 cua-driver 控制电脑"],
    ["members", "成员设备控制权限", "成员 权限 浏览器 桌面"],
  ],
  skills: [["shared", "安装共享技能", "安装技能"], ["upload", "上传技能包", "导入技能"]],
  network: [["port", "监听端口", "改端口 端口号"], ["lan", "局域网访问", "允许局域网"]],
  servers: [["embed", "允许被嵌入", "嵌入授权"]],
  links: [
    ["outbound", "已连接的实例", "添加实例 连接通道 Cloudflare Access 服务令牌 测试连通"],
    ["inbound", "实例配对码与连入授权", "允许其他实例连入 生成配对码 已配对实例 能力授权"],
  ],
  feishu: [["pair", "飞书机器人访客配对请求", "批准配对 飞书配对码 访客配对码"], ["slash", "指令面板", "同步指令 飞书同步状态"]],
  memory: [["archive", "归档", "恢复归档"], ["trash", "回收站", "恢复删除"]],
};

export function searchDirectory(pages, query, usable = engineIds) {
  const q = query.toLowerCase().trim();
  const words = q.match(/[a-z0-9]+|[\u3400-\u9fff]+|[^\sa-z0-9\u3400-\u9fff]+/g) || [];
  const matches = text => words.every(word => text.toLowerCase().includes(word));
  const results = [];
  for (const page of pages) {
    if (page.id === "defaults" && !usable.length) continue;
    const title = [page.label, page.tab].filter(Boolean).join(" ");
    const hits = (sections[page.id] || []).filter(([key, label, keywords]) =>
      (page.id !== "defaults" || usable.includes(key.split("-")[0])) && matches(label + " " + keywords));
    // 页名不能被同名分区挤掉。仅命中关键词时优先直达字段。
    if (matches(title) || (!hits.length && matches([page.group, title, page.keywords].join(" ")))) {
      results.push({ page, label: page.label, score: title.toLowerCase().includes(q) ? 3 : 0 });
    }
    for (const [section, label] of hits) {
      results.push({ page, section, label, score: label.toLowerCase() === q ? 2 : 1 });
    }
  }
  return results.sort((a, b) => b.score - a.score);
}
