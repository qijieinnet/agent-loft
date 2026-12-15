# Agent Loft 调研｜Bot 回复时又收到消息，谁需要等？

2026-12-15 · 调研基线为 Agent Loft v0.2.220（`c1c3acd`）。本文记录改动前的行为和设计建议。v0.2.221 的实际使用方式见[参考手册](../docs/参考手册.md#bot-回复期间继续发消息)。

**建议保留随时发送，把“补充当前任务”和“另开任务”做成两个明确操作。** 同一个任务维持一个执行者。私聊中让发起人方便地纠正当前工作，群里让不同任务可以独立推进。两人同时操作同一目录时，优先保证写入有序。

## 1. 先区分三种等待

假设甲让 Bot 调研一个仓库，Bot 已经在读文件。这时又有消息到达。

| 新消息 | 希望何时生效 | 对原任务的影响 |
| --- | --- | --- |
| 甲说“只查最近一个月” | 本轮下一次模型决策前，取决于引擎能力 | 补充当前任务（steer），已执行的步骤不会自动回滚 |
| 甲说“查完再写周报” | 本轮结束后 | 排为下一轮（queue），保持依赖顺序 |
| 甲说“停掉，先查线上故障” | 原任务确认停止后 | 中断并处理新消息（interrupt），原任务未必能恢复 |
| 乙问“这个版本号是多少” | 如有独立会话、空闲执行容量且资源无冲突，可马上开始 | 单独回复乙，保持甲的任务不变 |
| 甲回答 Bot 刚提出的问题 | 匹配提问后立即交回等待中的任务 | 不进普通队列，避免任务一直等答案 |

发送成功、开始执行、模型已读是三个不同状态。用户看到回复还在逐字输出，也无法据此判断引擎是否还有下一次决策机会。

## 2. 四个开源项目怎样做

按 2026-12-15 读取的仓库快照核对。不同入口、引擎、版本和历史设置会改变行为。以下依据公开文档、实现及测试源码，未登录竞品进行端到端试用。

### OpenBot（openbot-hub/openbot，原 nightly-labs/openbot）

- **私聊**默认尝试在本轮追加，应用和单个 Agent 均可改为排队。旧配置可保留排队。不支持追加的引擎会排队。部分引擎还会把未读到的追加消息重新入队。[私聊模式及未读恢复](https://github.com/openbot-hub/openbot/blob/f3fb023908231ee48f2c291f2f0f507bb0f2dd2a/docs/architecture/agents.md#L1201-L1224)
- **群聊**中，同一 Agent 在同一频道一次只跑一轮。原发起人向唯一在跑的任务继续发消息，且收件人与能力匹配时，可直接延续任务。引用任务、明确续接用语也是其他匹配路径，不能据此假设用户间完全隔离。[续接判定](https://github.com/openbot-hub/openbot/blob/f3fb023908231ee48f2c291f2f0f507bb0f2dd2a/src/backend/channel-service.ts#L823-L925)
- 频道中修改已有任务，追加失败可能中断旧版本再调度。结果不确定时会暂停并标注，避免重复执行。[改派逻辑](https://github.com/openbot-hub/openbot/blob/f3fb023908231ee48f2c291f2f0f507bb0f2dd2a/src/backend/channel-service.ts#L998-L1019) · [结果不确定时的处理](https://github.com/openbot-hub/openbot/blob/f3fb023908231ee48f2c291f2f0f507bb0f2dd2a/src/backend/channel-service.ts#L3905-L3919)
- 独立线程、不同频道和其他 Agent 有并行空间，受引擎和并发限额约束。声明使用相同浏览器或具有包含关系的工作目录会互斥。界面可说明等待原因，队列支持编辑、删除、调整顺序。[任务并发](https://github.com/openbot-hub/openbot/blob/f3fb023908231ee48f2c291f2f0f507bb0f2dd2a/docs/architecture/agents.md#L825-L836) · [频道与资源](https://github.com/openbot-hub/openbot/blob/f3fb023908231ee48f2c291f2f0f507bb0f2dd2a/docs/architecture/channels-and-messaging.md#L539-L572) · [队列交互](https://github.com/openbot-hub/openbot/blob/f3fb023908231ee48f2c291f2f0f507bb0f2dd2a/docs/architecture/channels-and-messaging.md#L1210-L1230)

**取舍**　补充自然，等待原因清楚。用户紧接着提出无关问题时，自动续接容易误判。应给用户显式选择新任务的入口。

### Orca（stablyai/orca）

- **原生聊天**区分新旧配置。新配置默认关闭后续消息排队，已有配置未选择时保留排队。若引擎的追加会取消原任务，普通发送仍优先排队。可切换行为时，回答本轮提问走追加路径。[新旧配置测试](https://github.com/stablyai/orca/blob/2dfbb59aad5864af477ede5d666f33e52a1209ea/src/main/persistence/existing-profile-default-cohorts.test.ts#L698-L719) · [引擎兼容处理](https://github.com/stablyai/orca/blob/2dfbb59aad5864af477ede5d666f33e52a1209ea/src/renderer/src/components/native-chat/session/structured/use-structured-agent-session.ts#L120-L125) · [本轮提问](https://github.com/stablyai/orca/blob/2dfbb59aad5864af477ede5d666f33e52a1209ea/src/shared/native-chat/input/composer/native-chat-follow-up-behavior.ts#L10-L26)
- **内置多 Bot 房间**按提及或房间设置选择接收者。先按房间顺序保存消息，再分别向目标会话异步投递。忙碌成员使用队列，空闲成员可先工作。不能把房间写入串行理解成所有 Bot 逐个回复。[选择接收者](https://github.com/stablyai/orca/blob/2dfbb59aad5864af477ede5d666f33e52a1209ea/src/shared/bots/bot-group-mentions.ts#L218-L237) · [分发](https://github.com/stablyai/orca/blob/2dfbb59aad5864af477ede5d666f33e52a1209ea/src/main/bots/bot-group-delivery.ts#L104-L135) · [按会话排队](https://github.com/stablyai/orca/blob/2dfbb59aad5864af477ede5d666f33e52a1209ea/src/main/bots/bot-group-delivery.ts#L247-L262)
- **多人 Slack** 中，外部会话在 Bot 下有对应聊天，可从原线程进入。内置房间源码中的发帖身份为 owner，无法用这一路径证明 Slack 同线程中每位参与者都能独立并行。[外部聊天与准入](https://github.com/stablyai/orca/blob/2dfbb59aad5864af477ede5d666f33e52a1209ea/docs/site/content/docs/bots/index.mdx#L104-L121)

**取舍**　适合多 Bot 同场协作。排队策略受入口和引擎影响，前端需要显示本次发送的实际效果。

### OpenClaw（openclaw/openclaw）

- 默认尝试追加，Slack 私信默认另排一轮。支持逐条排队、短时间合并兼容消息以及中断。已开始的工具不会因追加而回滚。默认 500 毫秒的缓冲也不代表每条消息都会合成一个任务。[队列文档](https://github.com/openclaw/openclaw/blob/e968089c154303e134aa6510a2dc8fc9ea955fad/docs/concepts/queue.md#L31-L54)
- Discord 群频道和线程中，另一位已认证用户的普通消息独立排队。其他入口可允许协作追加。飞书默认全群共享会话，可改为按群和发件人、按话题、按话题和发件人划分。[飞书配置](https://github.com/openclaw/openclaw/blob/e968089c154303e134aa6510a2dc8fc9ea955fad/docs/channels/feishu/advanced-configuration.md#L101-L114)

**取舍**　能把会话范围和忙碌时的动作分开配置。共享会话容易互相影响，按人隔离时又需解决共同任务如何接续。

### Hermes Agent（NousResearch/hermes-agent）

- 默认配置为中断并转向新要求，也能选择排队或追加。网关可在引擎支持时直接转向，有子任务运行或正在压缩上下文时会改为排队。[配置](https://github.com/NousResearch/hermes-agent/blob/9f1f497c987e206806335f666ff405dac2acecad/cli-config.yaml.example#L2093-L2102) · [网关处理](https://github.com/NousResearch/hermes-agent/blob/9f1f497c987e206806335f666ff405dac2acecad/gateway/run_busy.py#L930-L982)
- 普通群有用户标识时默认按人分会话，话题线程默认共享。不同人不必共用一条队列，实际启动仍取决于容量。[会话划分](https://github.com/NousResearch/hermes-agent/blob/9f1f497c987e206806335f666ff405dac2acecad/gateway/session.py#L752-L789)

**取舍**　群里多人独立提问时互不干扰。对耗时写代码任务，默认中断容易浪费已有工作。

## 3. Agent Loft v0.2.220 的行为与验证

### 现有处理路径

- [私聊入口](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/src/core/hub.ts#L1354-L1426)会标记排队，匹配待回答提问的消息可优先交回原轮次。[Claude](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/src/agents/claude/session.ts#L708-L744) 和 [Codex](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/src/agents/codex/session.ts#L650-L675) 普通消息在同一会话中串行。AGY、OMP 在能力和状态允许时支持纯文本 `/steer`。频道派发没有这条通用快捷路径。
- [频道路由](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/src/core/bot-channel-orchestrator.ts#L290-L320)按显式目标、提及、回复对象和负责人等选择 Bot。[调度器](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/src/core/bot-channel-orchestrator.ts#L129-L227)以频道内 Bot 的会话为互斥单位，默认不区分发件人。可写 Bot 通常还会锁频道工作目录，连只读问题也可能等。当前比较规范化后相同的资源键，父子目录需另行识别。
- [飞书绑定群](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/src/channels/feishu/bot.ts#L803-L831)走同一频道派发逻辑。未绑定或无频道访问权限的发送者可能以频道所有者为内部发件人。因此按人分流、追加和停止操作不能只靠该字段判断真实用户。

### 本地验证

运行以下 5 个测试文件，66 项全部通过。另用现有 [Fake Claude 驱动](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/test/bot-channels.test.ts#L76-L154) 和临时数据库模拟两人两 Bot，挂起 A 后发送 B、C，观察入队状态、启动次数、中断标记和实际传入驱动的提示词。下表是额外模拟结果，未加入自动化测试。没有连接真实模型或向群发送测试消息。

```bash
node --import tsx --test test/bot-channels.test.ts test/bot-channels-api.test.ts test/core.test.ts test/omp.test.ts test/agy.test.ts
```

| 复现场景 | 实际观察 |
| --- | --- |
| 甲的 A 正在运行，乙问同一 Bot | B 排队，只有 A 启动 |
| 乙问另一 Bot，无共享目录 | A 未结束，B 已启动 |
| 乙问另一可写 Bot，共用同一目录 | B 排队 |
| 乙为普通成员，在上个场景对 B 点击打断并发送 | 甲的 A 被中断，乙的 B 启动 |
| B 同时发给一个忙、一个空闲的 Bot | 消息已标记 completed，最初仅一条 Bot 回复启动，释放 A 后才出现第二条 |
| A、B、C 依次发给同一 Bot，随后释放 A | B 的提示词含仍在排队的 C 原文。仅证明提前可见，不能推断模型已执行 C |
| 两个 Bot 都在运行且甲的 C 在排队，乙执行频道停止 | 两个运行都中断，甲的 C 被取消 |

[插队与停止](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/src/core/bot-channel-orchestrator.ts#L783-L914) · [多目标状态和增量上下文](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/src/core/bot-channel-orchestrator.ts#L701-L765) · [频道停止按钮](https://github.com/qijieinnet/agent-loft/blob/v0.2.220/web/views/channels.js#L1564-L1572)

## 4. 推荐实施顺序

### 第一阶段，先让排队和打断可预测

1. **控制范围**。默认只允许发起人操作自己的任务。协作者需有明确授权。频道管理者可单独选择停止全频道并确认影响范围。遇到别人占用目录，只允许等待或改用独立工作区。保留平台真实发件人标识，无法可靠识别时关闭跨任务控制。
2. **区分状态**。同一消息为各目标分别显示“运行中”“等待当前回复”“等待共享目录”“已取消”。撤销某个等待项不影响其他 Bot。把“停止当前任务”“取消排队”“停止全部”分成独立动作。
3. **隔离排队内容**。给当前任务提供已完成的相关历史、自己的请求和确认过的补充。其他排队请求不得当作当前指令提前注入。B 可以继承 A 完成后的结果，同时看不到仍在排队的 C 正文。

### 第二阶段，支持不中断的补充

- 私聊默认保持原来的排队行为。忙碌时在输入框提供“补充当前任务”和“下一轮发送”，能安全追加的引擎允许用户更改默认值。回复 Bot 的待答问题优先匹配原提问。
- 群里由发起人回复指定任务并选择“补充”。仅凭同一个人、同一个 Bot 或短时间相邻，不自动合并。其他人的普通消息独立成任务。
- 追加需绑定任务、轮次和消息 ID。引擎明确拒绝才转排队，并告知用户。结果不确定时显示“待确认”，先核对处理记录，避免重复执行。只有确认停止后才显示已停止。

### 第三阶段，让独立问题少等

- 每个频道保留共享时间线。新增话题或“独立提问”建立独立会话，回复挂回原消息。按引擎能力限制并发。先支持无写权限的独立问答，之后再扩展独立工作区。
- 同一任务保持串行。允许独立只读会话并行，前提是工具权限确实只读，且可接受读取中的变化。需要稳定版本时从快照读取。写操作继续互斥，并识别目录包含关系。
- 首批验收覆盖上述模拟场景，再增加追加恰逢结束、重复投递、附件不支持、飞书未绑定用户、服务重启后待处理消息恢复。跟踪从收件到真正开始的等待时间、追加确认率、重复执行和误打断次数。

**建议第一版的验收标准**　甲让 Bot 修改代码，甲可追加“先不要提交”。乙同时询问版本号可以走独立只读会话。乙再要求改同一目录时看到等待原因，不能通过插队停掉甲。若引擎无法及时接收“先不要提交”，界面必须明确告知并提供停止当前任务的操作。
