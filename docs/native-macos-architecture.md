# Agent Loft macOS 原生重写架构与协议规范（v1）

> 状态：已拍板（2026-12-30）
> 最低系统版本：**macOS 14.0 Sonoma**（Apple Silicon `arm64` 专版，Swift 6 / SwiftPM）
> 核心原则：**App 内零浏览器内核** · **复用并增强现有 Node.js/TS 后端** · **原生 OS 网络栈优先** · **离线优先与弱网可靠**

---

## 1. 仓库结构与共存策略

采用 Monorepo 共存演进，现有 `desktop/`（Electron）继续负责 Windows / Linux 与过渡期发版，直到 macOS 原生版完成 M3 验收后再切换 `.github/workflows/desktop.yml` 的 macOS 产物。

```text
agent-loft/
├── src/                      # 现有 Node.js + TypeScript 后端（M0 增强协议层，完全向后兼容 Web）
├── web/                      # 现有 Web 前端（保持正常运行）
├── desktop/                  # 现有 Electron 桌面端（Windows/Linux 及过渡期）
├── packages/
│   └── LoftKit/              # 跨 Apple 平台共享核心 Swift Package（macOS 14+ / 预留 iOS 17+）
│       ├── Package.swift
│       ├── Sources/LoftKit/
│       │   ├── Models/       # 协议模型、服务器身份、多端点、会话/消息/Bot/群组/授权卡
│       │   ├── Network/      # EndpointRaceRouter、NWPathMonitor、GatewayAuth、TOFU TLS、WebSocketMux
│       │   ├── Auth/         # DeviceAuthManager、KeychainStore、Bearer/Refresh 令牌轮换
│       │   ├── Storage/      # 原生 SQLite3 持久化（会话、消息、游标、离线发件箱、服务器配置）
│       │   └── Client/       # LoftServerClient、LoftFleetCoordinator（多服融合调度）
│       └── Tests/LoftKitTests/
├── apps/
│   └── macos/                # 纯原生 macOS 客户端（SwiftUI + AppKit，零 WebView）
│       ├── Package.swift
│       ├── Sources/AgentLoftMac/
│       │   ├── App/          # App 入口、MenuBarExtra、窗口协调器、快捷键与通知
│       │   ├── State/        # @Observable 应用状态、多服聚合状态机
│       │   ├── Views/        # 侧栏（多服融合）、对话流、并行标签栏、授权卡、输入框、服务器管理、设置
│       │   └── Components/   # 原生 Markdown/代码块、视觉材质、状态徽章
│       ├── Resources/        # Info.plist、图标资源
│       └── scripts/
│           └── bundle-app.sh # 零 Xcode 依赖的 SwiftPM 构建 + .app 打包脚本
└── docs/
    └── native-macos-architecture.md
```

### 零外部重依赖原则（M1）
`LoftKit` 与 `AgentLoftMac` 在 M1 阶段仅依赖 Apple 系统框架（`SwiftUI`、`AppKit`、`Charts`、`Network`、`Security`、`AuthenticationServices`、`UserNotifications`、`SQLite3`、`Foundation`），确保：
- 仅安装 macOS CommandLineTools 即可 `swift build` / `swift test`；
- 离线与 CI 构建极快、无供应链风险；
- 产物极轻量（预计 `.app` 体积 15～40 MB，待机常驻内存目标 < 80 MB）。

---

## 2. M0：后端原生协议 v1 规范（向后兼容 Web）

后端保留全部现有 Cookie 与 Web 接口，新增以下 5 项能力作为原生客户端地基：

### 2.1 宿主机级服务器身份（`server_id` + 公钥指纹）
> 修正历史：`ensureIdentity(user.id)` 是按用户生成的同步标识，不能作为跨地址/跨账号的服务器身份。

- **存储**：`dataDir/server-identity.json`（首次启动自动生成，原子写入，`0o600` 权限）：
  ```json
  {
    "serverId": "srv_32hex...",
    "algorithm": "ed25519",
    "publicKey": "<base64-spki>",
    "privateKey": "<base64-pkcs8>",
    "fingerprint": "<sha256-hex-of-publicKey>",
    "createdAt": 1735500000000
  }
  ```
- **公开接口**：`GET /api/server/identity`（无需登录，用于选路探活与身份确认）：
  ```json
  {
    "serverId": "srv_...",
    "fingerprint": "sha256:...",
    "name": "本机名称",
    "icon": "🏠",
    "version": "0.2.272",
    "protocolVersion": 1,
    "authModes": ["cookie", "device-token"]
  }
  ```
- **透传字段**：在 `GET /api/me`、`GET /api/bootstrap`、`GET /api/servers/directory` 的 `self` 以及 WebSocket `hello` 帧中附加 `serverIdentity: { serverId, fingerprint, protocolVersion: 1 }`。

### 2.2 设备级 Bearer Token + Refresh Token 认证
- **存储**：SQLite 新增表 `device_sessions`（严禁在旧库建表脚本外乱序建索引，严格遵循 `db.ts` 迁移约定）：
  - `id` (TEXT PRIMARY KEY, `dev_...`)
  - `user_id` (TEXT NOT NULL)
  - `device_name` (TEXT NOT NULL)
  - `platform` (TEXT NOT NULL — `macos` | `ios` | `windows` | `android` | `linux`)
  - `access_token_hash` (TEXT NOT NULL UNIQUE)
  - `refresh_token_hash` (TEXT NOT NULL UNIQUE)
  - `access_expires_at` (INTEGER NOT NULL — 默认 24 小时)
  - `refresh_expires_at` (INTEGER NOT NULL — 默认 90 天)
  - `created_at` / `last_seen` / `revoked_at` (INTEGER)
  - `ip` / `user_agent` (TEXT)
- **REST 接口**：
  - `POST /api/auth/device/login`（走既有 `takeAttempt`/`clearAttempts` 防爆破）：
    - 请求：`{ name?: string, password: string, deviceName: string, platform: string, deviceId?: string }`
    - 响应：`{ ok: true, deviceId, accessToken, refreshToken, expiresAt, refreshExpiresAt, user, serverIdentity }`
  - `POST /api/auth/device/refresh`：
    - 请求：`{ refreshToken: string }`
    - 行为：单次轮换（Rotation），旧 `refreshToken` 立即作废；若检测到已轮换的旧 token 重放，直接吊销该 `deviceId` 并触发 `authEvents.emit("revoked")`；
    - 响应：`{ ok: true, deviceId, accessToken, refreshToken, expiresAt, refreshExpiresAt }`
  - `GET /api/auth/devices`（需登录）：列出当前用户的原生设备会话（管理员可按 `userId` 查或看全部）；
  - `DELETE /api/auth/devices/:deviceId`（需登录）：撤销单个设备并触发 `authEvents.emit("revoked")`，立即断开其 WS；
  - `POST /api/auth/device/logout`（Bearer 鉴权）：撤销当前设备。
- **鉴权接入点**：
  - `currentUser(req)` 优先检查 `Authorization: Bearer <accessToken>`，未命中再回退现有 Cookie；
  - WebSocket `/ws`、`/ws/term`、`/ws/desktop` 握手阶段支持 `Authorization: Bearer <accessToken>` 请求头；
  - `patchUser` 改密 / 停用用户 / 删除用户时同步吊销该用户所有 `device_sessions` 并断开 WS（`close(4401)`）。

### 2.3 消息发送幂等（`clientMsgId`）
- **存储**：SQLite 新增表 `client_idempotency`：
  - `(user_id, scope_key, client_msg_id)` 联合主键
  - `status` (`accepted` | `completed`), `result_json`, `created_at`
  - 启动及定时清理超过 24 小时的过期记录
- **协议**：
  - WebSocket `send` 消息允许携带可选 `clientMsgId?: string`（1～128 字符，允许 `[\w.:-]`）；
  - 群组发消息 `POST /api/channels/:id/messages` 允许携带可选 `clientMsgId?: string`；
  - 后端在事务内原子占位：首次收到正常投递并返回 `ack(true, { clientMsgId })`；弱网重试再次收到相同 `clientMsgId` 时**绝不二次触发 Agent**，直接返回 `ack(true, { clientMsgId, deduplicated: true, ...savedResult })`。

### 2.4 持久化增量游标同步（`GET /api/sync/delta`）
- **私聊 / Bot / 普通会话**：`GET /api/sync/delta?convKey=<key>&afterSeq=<n>&limit=<m>`
  - 权限校验：`canSeeKey(user, convKey)`；
  - 数据源：基于既有 `conv_messages(conv_key, seq)`，若老会话未回填且 `afterSeq === 0` 则按需调用 `seedConvMessagesIfEmpty`；
  - 响应：`{ convKey, afterSeq, latestSeq, hasMore, epoch, messages: HistoryMessage[] }`。
- **群组消息**：`GET /api/sync/channels/:id/delta?afterSeq=<n>&topicId=<t>&limit=<m>`
  - 权限校验：`canAccessBotChannel(user, id)`；
  - 基于 `bot_channel_messages` 按 `seq > afterSeq` 增量返回：`{ channelId, topicId, afterSeq, latestSeq, hasMore, epoch, messages }`。
- **WS `replay` 增强**：`replay` 帧附加 `latestConvSeq: number`，即使服务端重启导致 `epoch` 变化，客户端也只需对本地 `cachedSeq < latestConvSeq` 的会话拉差量，无需整页重置。

### 2.5 多端点服务器描述（Multi-Endpoint）
- 扩展 `ServerEntry`（完全兼容旧版单 `url` 字段）：
  ```ts
  type ServerEndpoint = {
    kind: "local" | "lan" | "wan" | "overlay";
    url: string;
    label?: string;
    priority?: number;
  };
  ```
- `/api/servers/directory` 的 `self` 与 `list[]` 可选返回 `serverId` 与 `endpoints`，单 `url` 自动作为默认端点兼容旧客户端。

---

## 3. LoftKit 与 macOS 原生客户端设计

### 3.1 网络层（面向真实复杂网络环境）
1. **原生 OS 传输栈**：全程基于 `URLSession` + `URLSessionWebSocketTask` + `NWPathMonitor`，天然遵循 macOS 系统代理 / PAC / Clash / Surge / Tailscale / 企业 VPN 与钥匙串信任链；
2. **多地址竞速选路（`EndpointRaceRouter`）**：
   - 每个服务器配置按 `serverId` 归档，可绑定多条 Endpoint（本机回环 → 局域网 IP/mDNS → Tailscale/Overlay → 公网域名）；
   - 并行探测 `GET /api/server/identity`，验证返回的 `serverId` 与已信任的 `fingerprint` 一致后选择优先级最高且延迟最低的通道；
   - `NWPathMonitor` 感知 Wi-Fi / 以太网 / 热点切换或系统唤醒时，立即触发快速重新选路与 3～5 秒心跳探活，消除半开连接假死。
3. **网关与自签证书适配**：
   - 每个服务器支持配置 Cloudflare Access Service Token（`CF-Access-Client-Id` / `CF-Access-Client-Secret`）与自定义请求头；
   - 检测到网关 302 登录页时，呼起系统 `ASWebAuthenticationSession` 完成交互鉴权；
   - 局域网 HTTPS 自签证书支持 **TOFU（首次信任证书 SHA-256 指纹）** 并持久化存储。

### 3.2 离线优先与本地缓存（`LoftDatabase`）
- 直接使用系统内置 `SQLite3`（WAL 模式），存储：
  - `server_profiles`（服务器身份、多端点、信任指纹、目录缓存）
  - `conversations`（多服融合会话索引、未读、活跃状态、本地游标 `synced_seq`）
  - `messages`（历史消息持久化，断网秒开）
  - `outbox`（待发送队列，带唯一 `client_msg_id`，重连自动按序幂等补发）
- 所有 Token 与网关 Secret 统一存入 macOS **Keychain**（不落明文 JSON）。

### 3.3 原生界面交互（遵循「UI 表达流程，减少文字说明」）
- **三栏原生窗口**：`NavigationSplitView` + 隐藏标题栏（`hiddenTitleBar`）+ 系统毛玻璃材质（`.sidebar` / `.ultraThinMaterial`）；
  - **左栏**：多服融合侧栏（顶部紧凑服务器胶囊切换/聚合视图 + Bot / 群组 / 项目会话分组 + 实时在线/选路绿点 + 未读角标）；
  - **中栏**：并行会话标签栏 + 高性能流式消息视图（原生 Markdown + 代码块一键复制 + 批量授权卡片 + 提问卡片 + 引擎/模型快捷切换输入框）；
  - **右栏（按需展开）**：工作区文件 / Diff / 会话状态抽屉。
- **常驻菜单栏（`MenuBarExtra`）**：关闭主窗口后释放主窗口视图树，仅保留菜单栏状态、各服连接与额度概览、待授权快捷提醒（目标常驻内存 < 80 MB）；
- **零 WebView 边界**：任意 HTML 产物提供一键「在系统浏览器打开」，Mermaid 走服务端 SVG 渲染，重度代码编辑一键在外部编辑器打开。

---

## 4. 分期里程碑与验收标准

| 里程碑 | 范围 | 核心验收指标 |
|---|---|---|
| **M0 · 后端协议地基** | 宿主机 `server_id`、设备 Bearer/Refresh Token、消息幂等键、持久化增量游标 `sync/delta`、多端点目录字段 + 全套单测 | `npm run typecheck` & 全部新增/回归测试全绿；Web 端零破坏 |
| **M1 · macOS 原生 Alpha** | `LoftKit`（网络/选路/鉴权/WS/SQLite）+ `AgentLoftMac`（多服侧栏、私聊/群聊、流式聊天、批量授权、菜单栏、原生通知、⌘N 多窗口、离线缓存）+ `.app` 打包脚本 | `swift test` 全绿；真机可登录连接本机与远端服聊天；待机 < 80 MB、正常聊天 < 200 MB、零浏览器内核进程 |
| **M2 · 工作台深度原生化** | 原生 OpenUI 渲染器、服务端 Mermaid 出图、原生终端（SwiftTerm）、附件断点续传、文件/Diff 查看、语音通话（AVFoundation）、备忘录、内置本机服务端管理与 Apple Bridge 整合 | 覆盖 90% 日常桌面研发工作流 |
| **M3 · 完整替代与发布** | 远程桌面、完整设置/记忆/任务/技能管理、自动更新与签名/DMG 打包、接入 `.github/workflows/desktop.yml` | 完整替代 macOS Electron 版 |
