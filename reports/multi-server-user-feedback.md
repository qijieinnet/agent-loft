# Agent Loft 多服务器融合 · 公开用户反馈复核

2026-12-15 · [前期架构调研](multi-server-fusion.md) · [上一版模拟原型](multi-server-prototype.html)

**建议先让用户在原来的工作界面看见其他服务器上需要自己处理的事，一步过去，再一步回来。** 允许把常用远端 Bot 放到当前侧栏，同时保留一键只看某台机器。先不要求用户创建工作空间、同步所有数据或把多台机器交给一个协调 Bot。

## 哪些发现改变了方案

### 1. 同一产品会遇到“切得太多”和“混得太乱”两种抱怨

[OpenBot 的 Mac 和 Linux 用户](https://github.com/openbot-hub/openbot/issues/3309)要轮流找两边的 Bot。[另一个三机使用者](https://github.com/openbot-hub/openbot/issues/16202#issuecomment-7361558543)希望点 Bot 就连接到它所在的机器，还有人想[同时打开两台](https://github.com/openbot-hub/openbot/issues/16202#issuecomment-7480773139)。[Orca 用户](https://github.com/stablyai/orca/issues/69972)已有混合列表，却希望将本地项目和远端项目一键分开。

最有价值的回访来自 [Orca #50898](https://github.com/stablyai/orca/issues/50898#issuecomment-7306342620)。Mac 用户想隐藏 Windows 上的自动化 Bot，但停用会让它不再接单。[主机筛选实现](https://github.com/stablyai/orca/pull/55213)于 12 月 2 日合入，[后续评论](https://github.com/stablyai/orca/issues/50898#issuecomment-7430946879)确认 1.4.290 已满足该使用场景。只看 issue 开放状态会错过这个结果。

**设计取舍**　原有服务器入口保留。加「常用」和「全部」，支持把指定远端 Bot、频道或会话固定到常用区。按设备记住显示范围。查看范围只影响列表，通知偏好独立设置，后台运行状态保持原样。

### 2. 最容易被低估的一步是点完通知之后

[OpenBot 补充反馈](https://github.com/openbot-hub/openbot/issues/25816#issuecomment-7724694125)希望把其他机器的待办、审批和完成事件送进常用聊天。[跨机协作的另一条反馈](https://github.com/openbot-hub/openbot/issues/27454#issuecomment-7652376121)要求保留原线程、附件、产物和审批结果。[Orca 回访](https://github.com/stablyai/orca/issues/15943#issuecomment-7658245862)描述了点击通知后仍需要自己找工作会话的问题。[OpenClaw 通知提案](https://github.com/openclaw/openclaw/issues/143387)则反映电脑已经看过的消息还会在手机重复提醒。

**设计取舍**　优先显示「等我决定」，完成事件可汇总，运行状态默认只展示。点击定位原会话、话题和交互卡，审批权由原实例校验。已处理就显示决定和结果。隐藏项目可单独静音，暂时筛选列表不代表要永久关闭提醒。手机在看 A，不能因此漏掉 B 的审批。

### 3. 界面相同，执行环境可能完全不同

[Orca 用户](https://github.com/stablyai/orca/issues/50591)报告两台机器可以有同名仓库和分支，实际提交与未提交内容却不同。[Hermes 用户](https://github.com/NousResearch/hermes-agent/issues/153249)描述了已导入历史的特定场景，远端连接失效后，旧对话仍然可见，但工具实际改在本机执行。[OpenClaw 的已关闭案例](https://github.com/openclaw/openclaw/issues/214810)显示，旧通知的回复也有可能跟着当前选中的网关走。

**设计取舍**　输入框标明实际执行端和账号。当前列表筛选、发消息的设备、会话归属和执行位置各自记录。新任务草稿和目标一起保存。重开草稿保留目标，另建任务从空白开始。切换执行端须显式另开或交接，远端不可达时保留草稿并停止发送。附件、插件卡片、终端和预览也沿用原来的来源。

### 4. 离线、超时与失败要让用户分得清

[Orca 离线分组报告](https://github.com/stablyai/orca/issues/51746)中，用户只是暂时没开 VPN，远端条目就偏离原分组。[另一份派单报告](https://github.com/stablyai/orca/issues/63524)中，连接报错时对端其实已经开工，用户重试后启动了两份任务。

**设计取舍**　离线时保留获准展示的上次状态，标注时间，显示「1 项待核实」而非清零。退出账号或撤权时要清除对应数据。将来跨机派单需要持久化请求 ID，断线先查原任务，收到相同请求时返回已有任务。

### 5. 同一个人也可能需要不同的同步范围

[Hermes 用户换机后以为配置丢了](https://github.com/NousResearch/hermes-agent/issues/20510#issuecomment-4659782121)，另一位用户[尝试从 Linux 同步到 Mac](https://github.com/NousResearch/hermes-agent/issues/20510#issuecomment-4520062837)后却遇到平台差异。该讨论后来也列出了[可选插件](https://github.com/NousResearch/hermes-agent/issues/20510#issuecomment-7573497680)。[社区讨论](https://www.reddit.com/r/hermesagent/comments/1vawaui/hermes_mesh_hermes_sync_across_devices/)还涉及单机集中运行和各机保留独立能力两种偏好。

**设计取舍**　分别标注「仅本机」「来自远端」「已同步」。可先同步用户选择的收藏与别名。工具凭据、绝对路径、设备权限及平台专用技能保留在原机。共享频道的参与者不能自动取得其他成员已配对设备的权限。

## Agent Loft 下一轮如何验证

现有 [Web 外壳](../web/lib/shell.js)支持后台连接和计数。[桌面菜单](../desktop/src/shell/popover.js)已有待办入口，传递服务器 ID 和会话键。[频道打开逻辑](../web/views/layout.js)会从目标提取频道 ID。因此最小可验证改动是把跨机跳转细化到具体卡片，并增加原路返回。转发标题等明细前要取得对应账号授权，不能放到向所有嵌入页面广播的服务器列表。

| 优先级 | 用真实任务进行对照测试 | 记录什么 |
| --- | --- | --- |
| 首先验证 | 在 Mac 写草稿，处理 Singapore 上同一话题里的第二张卡，再返回 | 找错卡次数、返回步数、正文和执行位置是否一致 |
| 首先验证 | 两台机器有同名 Bot，隐藏远端列表，保留它的定时任务 | 是否误停、是否仍收到自己订阅的审批、是否误发 |
| 首先验证 | 断开一台机器，查看待办，再从旧通知回复 | 离线项是否可辨认、是否错误显示已办、是否投向其他机器 |
| 再比较 | 当前切换器、常用跨机收藏、所有 Bot 混合列表三种界面完成相同任务 | 定位耗时、手动切机次数、错误选择和用户偏好 |
| 跨机派单前验证 | 远端接单后中断回执，再重试 | 远端只创建一个任务，原频道能查到其最终结果 |

**访谈时先问最近一次经历。** 上一次切服务器是为了找人、看状态、拿文件，还是因为工具只在那台机器上？有没有一台机器希望它一直干活，但平时不想看见它？如果任务正在等审批，用户预计在哪个设备上看到提醒？先观察现有路径，再给原型，避免把“想要工作空间”预设为答案。

## 公开线索清单

按场景定向检索 GitHub 的多服务器、远端侧栏、执行目标、通知、连接恢复和设备同步相关 issue，并核对关键评论和关联 PR。以下选取 30 个独立 issue 链接，另有评论和社区讨论。清单按主题选取，每条只列一次。近似转述不作为额外用户票数。

OpenBot 中的“应用代发”由应用代理整理、经用户批准后提交，无法据此辨认独立受访者。其他条目包括用户自述、维护者需求和项目复现。状态按调研当天的 GitHub 记录，开放不代表当前版本仍有问题，关闭也不能证明各端都已发布修复。未独立复现竞品故障，未对 Agent Loft 用户做访谈，样本不能用来计算需求占比。

### OpenBot · 9 条

| 线索 | 提交日期 | 来源类型 | 状态 | 场景与影响 |
| --- | --- | --- | --- | --- |
| [#3309](https://github.com/openbot-hub/openbot/issues/3309) | 2026-10-26 | 直接反馈 | 开放 | Mac 和常开的 Linux 之间，打开不同 Bot 的会话前要反复切站。 |
| [#16202](https://github.com/openbot-hub/openbot/issues/16202) | 2026-11-25 | 应用代发 | 开放 | 三台电脑的用户想点 Bot 直接进入。另一条补充要求两个窗口并排，说明有人需要同时观察。 |
| [#25816](https://github.com/openbot-hub/openbot/issues/25816) | 2026-12-07 | 应用代发 | 开放 | 看不出哪些 Bot 在工作、哪些在等人。补充反馈分别要求隔离服务器的 Bot 同屏显示、把各机待办摘要送到常用聊天。 |
| [#21501](https://github.com/openbot-hub/openbot/issues/21501) | 2026-12-02 | 应用代发 | 开放 | 为了知道其他服务器上有没有需要回复的事，得逐台进去查看。有人只要求一个未读标志。 |
| [#18004](https://github.com/openbot-hub/openbot/issues/18004) | 2026-11-27 | 应用代发 | 开放 | 已经用 Agent 生成跨机待办看板，点完一项仍要手工找负责的会话。 |
| [#23908](https://github.com/openbot-hub/openbot/issues/23908) | 2026-12-05 | 应用代发 | 开放 | 按文件夹整理后，其他部门的 Bot 仍然占满侧栏。希望切换整组团队，同时记得上次看到哪里。 |
| [#27454](https://github.com/openbot-hub/openbot/issues/27454) | 2026-12-09 | 应用代发 | 开放 | 常驻 VPS 上的主力 Bot 和桌面操作 Bot 分居两台机器。希望直接联系后者，省掉传话的中间 Bot。 |
| [#28594](https://github.com/openbot-hub/openbot/issues/28594) | 2026-12-11 | 应用代发 | 开放 | 相似的 VPS 加桌面场景，另一份需求明确希望由协调 Bot 决定任务发往哪台。 |
| [#24877](https://github.com/openbot-hub/openbot/issues/24877) | 2026-12-06 | 应用代发 | 开放 | 常驻服务器访问不到桌面上同步的文件，每次得手动搬文件。期望电脑在线时开放指定文件夹。 |

### Orca · 9 条

| 线索 | 提交日期 | 来源类型 | 状态 | 场景与影响 |
| --- | --- | --- | --- | --- |
| [#69972](https://github.com/stablyai/orca/issues/69972) | 2026-12-15 | 直接反馈 | 开放 | 本机和远端项目要分开看。逐项勾选主机太慢，也难向新同事解释。希望一步切换。 |
| [#50898](https://github.com/stablyai/orca/issues/50898) | 2026-11-27 | 反馈及回访 | 开放 | 多机同名 Bot 容易认错。用户想隐藏 Windows 上的定时 Bot，同时保持它收消息、执行自动化。评论已确认 1.4.290 的筛选能解决其场景。 |
| [#50591](https://github.com/stablyai/orca/issues/50591) | 2026-11-27 | 直接反馈 | 开放 | 两台机器上同名仓库、同名分支可能处于不同提交，未提交改动也不同。点开前就想分辨来源。 |
| [#54049](https://github.com/stablyai/orca/issues/54049) | 2026-12-01 | 直接反馈 | 开放 | 团队规定重型测试跑远端，浏览器验证跑本机。灰色标签太像，很难扫一眼判断任务分布。 |
| [#51746](https://github.com/stablyai/orca/issues/51746) | 2026-11-28 | 故障报告 | 开放 | 断开 Tailscale 启动进行本地工作，远端项目原有分组消失，重连后恢复。用户核对后发现分组数据仍在。 |
| [#41070](https://github.com/stablyai/orca/issues/41070) | 2026-11-11 | 直接反馈 | 开放 | 不同人连同一远端，各自只看部分项目，隐藏项目完成时仍会收到无关通知。 |
| [#15943](https://github.com/stablyai/orca/issues/15943) | 2026-08-22 | 反馈及复现 | 开放 | 收到通知点击后，有时只激活项目，仍需寻找产生通知的会话。评论补充了 Windows、macOS 的不同触发情形。 |
| [#63524](https://github.com/stablyai/orca/issues/63524) | 2026-12-11 | 故障报告 | 开放 | Mac 向 Windows 派发，连接报错但任务已经启动。照常重试又启动一次。 |
| [#6367](https://github.com/stablyai/orca/issues/6367) | 2026-06-25 | 历史案例 | 已关闭 | 远端处于活动状态时，本地路径被拿到远端判断，Git 仓库被误认为普通目录。已按完成关闭。 |

### OpenClaw · 5 条

| 线索 | 提交日期 | 来源类型 | 状态 | 场景与影响 |
| --- | --- | --- | --- | --- |
| [#100700](https://github.com/openclaw/openclaw/issues/100700) | 2026-07-06 | 维护者需求 | 已关闭 | 手机在家用和工作网关之间反复重新配对，维护者已确认移动端保存多网关并分别管理凭据的改动合入。 |
| [#111931](https://github.com/openclaw/openclaw/issues/111931) | 2026-07-20 | 维护者需求 | 已关闭 | 保存多个网关后，单一在线连接仍妨碍监看其他网关的聊天、审批。多网关同时连接的实现已合入。 |
| [#143387](https://github.com/openclaw/openclaw/issues/143387) | 2026-09-09 | 提案 | 开放 | 电脑正在看的消息，手机仍重复通知。关掉所有提醒又会漏掉别的会话。作者已说明不再推进实现。 |
| [#177927](https://github.com/openclaw/openclaw/issues/177927) | 2026-10-20 | 直接反馈 | 开放 | 同住者各有自己的 Agent。希望个人手机仅对指定 Agent 可用，不能由共享网关里的所有 Agent 调用。 |
| [#214810](https://github.com/openclaw/openclaw/issues/214810) | 2026-12-07 | 项目复现 | 已关闭 | 手机切换网关后，在手表上回复旧通知，两边会话键相同时可能发往新网关。已按完成关闭。 |

### Hermes Agent · 7 条

| 线索 | 提交日期 | 来源类型 | 状态 | 场景与影响 |
| --- | --- | --- | --- | --- |
| [#20510](https://github.com/NousResearch/hermes-agent/issues/20510) | 2026-05-06 | 反馈及争议 | 开放 | 换设备后配置和会话看似丢失。评论中也有人反馈从 Linux 整体同步到 Mac 后，工具和运行环境不匹配。 |
| [#11014](https://github.com/NousResearch/hermes-agent/issues/11014) | 2026-04-16 | 直接反馈 | 开放 | 代码、本地数据库在 MacBook，Agent 在远端。用户希望直接在那台 Mac 上循环执行测试。 |
| [#52578](https://github.com/NousResearch/hermes-agent/issues/52578) | 2026-06-25 | 直接反馈 | 开放 | 从笔记本发消息给 Mac Studio 上的 Agent，Agent 不知道用户正用哪台设备，故障诊断可能针对错误机器。 |
| [#153249](https://github.com/NousResearch/hermes-agent/issues/153249) | 2026-11-11 | 故障报告 | 开放 | 将远端历史导入本机后，远端失联时仍看到熟悉的对话。用户报告工具悄悄改在本机执行。 |
| [#142128](https://github.com/NousResearch/hermes-agent/issues/142128) | 2026-10-20 | 故障报告 | 开放 | 推送跨机 Bot 名册时，来源机的 local 在接收机被解释为本机，按名私信可能投递给错误的 Agent。 |
| [#156710](https://github.com/NousResearch/hermes-agent/issues/156710) | 2026-11-16 | 故障报告 | 开放 | 远端启动开发服务，用户屏幕上的预览却在本机解析 localhost，结果连接失败。 |
| [#166452](https://github.com/NousResearch/hermes-agent/issues/166452) | 2026-12-08 | 故障报告 | 开放 | 切机后聊天记录按原机加载，嵌入的插件卡片却跟随窗口当前连接，导致卡片异常。 |

**另外核对的处理进度**　[Orca 隐藏项目静音 PR](https://github.com/stablyai/orca/pull/59315)在调研时尚未合入。[OpenClaw 移动端配对进展](https://github.com/openclaw/openclaw/issues/100700#issuecomment-4898216720)与[同时连接多个网关的 PR](https://github.com/openclaw/openclaw/pull/111932)显示多机常驻连接已有实现，单凭历史提案不能断言当前仍只支持单连接。
