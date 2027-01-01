import AppKit
import LoftKit
import SwiftUI
import Testing
@testable import AgentLoftMac

private let botJSON = #"""
{"id":"b","isOwner":true,"agent":"codex","engine":"codex","expert":{"name":"Codex","builtin":true},
 "name":"马文","description":"代码审查与开发","cwd":"/workspace/agent-loft","soul":"专注可维护性，关注实际使用体验。",
 "defaultConvKey":"main","notebook":{"rev":2,"content":"本轮验收\n\n· 核对设置抽屉的表单布局\n· 检查深浅主题与键盘操作"},
 "heartbeat":{"enabled":true,"intervalMin":90},"autoRollover":{"enabled":true,"thresholdPct":85},
 "notifyPolicy":{"channels":["web","feishu"],"quietHours":{"enabled":true,"start":"22:00","end":"07:00"}},
 "commands":[{"name":"检查","description":"检查指定目录的改动","prompt":"检查 $ARGUMENTS"},{"name":"日报","prompt":"汇总今天的开发进展"}],
 "members":[{"name":"林青","role":"owner","userId":"me"}]}
"""#
private let groupJSON = #"""
{"id":"g","name":"Agent Loft","title":"开发群","isOwner":true,"isolated":true,"autoRoute":true,"botCount":2,"userCount":2,
 "instructions":"先确认改动范围，合并前完成回归测试。","cwd":"/workspace/agent-loft","folders":["/workspace/design"],
 "bots":[{"botId":"b1","name":"莫斯","agent":"claude","isLead":true,"roleNote":"架构设计与协作","throughSeq":338},
         {"botId":"b","name":"马文","agent":"codex","roleNote":"代码审查与开发","throughSeq":336}]}
"""#

private let workspaceNow = Int(Date.now.timeIntervalSince1970 * 1000)
private let botDetail = #"""
{"bot":\#(botJSON),"tasks":[{"id":"build","enabled":true}],"routines":[{"id":"morning","taskId":"build","kind":"schedule","title":"每日构建巡检","status":"active",
 "parts":{"what":"核对最近的构建结果","starts":"每天 09:00","does":"有异常时通知我","until":"手动暂停"}}],
 "requests":[{"id":"r1","title":"选择测试范围","body":"本次需要验证哪些设备？","state":"open","kind":"question","createdAt":\#(workspaceNow - 600_000),"options":["仅本机","本机与远程设备"]}],
 "activities":[{"id":"a","kind":"rollover","summary":"已开启新话题","detail":"保留聊天记录与工作状态本","outcome":"ok","actor":"林青","createdAt":\#(workspaceNow - 300_000)},
 {"id":"b","kind":"routine","summary":"每日构建巡检","detail":"完成 3 个构建检查","outcome":"ok","actor":"马文","createdAt":\#(workspaceNow - 3_600_000)}],
 "pushOptions":{"feishu":[{"name":"构建提醒","id":"f1"}],"weixin":true},"memories":[{"id":"mem","text":"发布前确认更新日志。"}],
 "shareableUsers":[{"name":"周宁","id":"peer","role":"member"}],"triggers":[],"events":[]}
"""#
private let groupDetail = #"""
{"channel":\#(groupJSON),"feishuBots":[{"name":"发布助手","id":"f1"}],"availableBots":[{"id":"b3","name":"阿莫"}],
 "members":[{"name":"林青","userId":"me","role":"owner"},{"name":"周宁","userId":"peer","role":"member"}],
 "shareableUsers":[{"name":"陈晨","id":"other","role":"member"}],"notebook":{"rev":4,"content":"验收重点：消息顺序、附件、滚动体验。"},
 "memories":[{"id":"m1","kind":"fact","text":"项目使用 main 分支。"}],"scheduledTasks":[{"id":"t","title":"每日项目检查","enabled":true,"owner":"me"}],
 "tasks":[{"id":"w","ownerBotId":"b","state":"completed","instruction":"核对设置页面中的交互控件"}]}
"""#

private enum SettingsFixtures {
    private static let engines = AgentSettingsContext.engines
    static let config: String = {
        let agents = engines.map { #""\#($0)":{"enabled":true,"sandbox":"workspace-write","models":[]}"# }.joined(separator: ",")
        return #"""
        {"web":{"host":"127.0.0.1","port":8800,"quotaEnabled":true,"quotaRefreshMin":10},
         "agents":{\#(agents)},"workspaceRoot":"/workspace","sessionTtlMs":3600000,"approvalTimeoutMs":300000,
         "remote":{"terminal":true,"desktop":true,"desktopSource":"auto","display":"","keepAliveMin":30},
         "network":{"local":true},"servers":{"selfName":"Studio","selfIcon":"","list":[],"embedders":[]},
         "feishu":{"bots":[{"id":"f1","name":"构建通知","enabled":true,"experts":["codex"],"defaultExpert":"codex"}]}}
        """#
    }()
    static let defaults: String = {
        let agents = engines.map { #""\#($0)":{"skills":null,"mcp":[],"permission":"ask"}"# }.joined(separator: ",")
        return #"{"agents":{\#(agents)},"skills":[{"id":"review","name":"代码检查"}],"mcp":[{"id":"docs","name":"资料服务"}]}"#
    }()
    static let health: String = {
        let rows = engines.map { #"{"id":"\#($0)","label":"\#($0)","enabled":true,"installed":true,"loggedIn":true}"# }.joined(separator: ",")
        return #"{"agents":[\#(rows)]}"#
    }()
}

private final class WorkspaceProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "workspace.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        guard let url = request.url else { return }
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var bytes = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&bytes, maxLength: bytes.count)
                if count <= 0 { break }
                body.append(contentsOf: bytes.prefix(count))
            }
        }
        let fields = try? JSONDecoder().decode(SettingValue.self, from: body)
        var status = 200
        let reply: String
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/bots/b"): reply = botDetail
        case ("GET", "/api/channels/g/memory-profile"):
            status = 503; reply = "<html>upstream unavailable</html>"
        case ("POST", "/api/channels/g/memory-profile/synthesize"), ("POST", "/api/system/backup/sync"), ("POST", "/api/account/memory/curate"):
            reply = "{\"timeout\":\(request.timeoutInterval)}"
        case ("GET", "/api/me"): reply = #"{"user":{"id":"me","name":"林青","role":"admin"}}"#
        case ("GET", "/api/web-sessions"): reply = #"[{"id":"w1","userId":"me","userAgent":"Safari · macOS","lastSeen":1861848000000}]"#
        case ("GET", "/api/auth/devices"): reply = #"{"devices":[{"id":"d1","userId":"me","deviceName":"Studio","platform":"macOS","current":true,"lastSeen":1861848000000}]}"#
        case ("GET", "/api/tasks"): reply = #"{"tz":"Asia/Shanghai","tasks":[{"id":"t","title":"每日构建巡检","push":["web"],"notify":"smart"}]}"#
        case ("GET", "/api/push"): reply = #"{"subscriptions":[{"label":"Safari · macOS","createdAt":1861848000000}]}"#
        case ("GET", "/api/account/memory/scopes"): reply = #"{"user":{"counts":{"active":1}}}"#
        case ("GET", "/api/account/memory"): reply = #"{"enabled":true,"about":"偏好简短的项目进度与清单。","chatHistory":true,"items":[{"id":"m_f","text":"使用中文交流","kind":"preference"}],"curate":{"when":"daily","dailyHour":9,"scope":"all","agent":"auto","consolidateWhen":"weekly"},"searchStats":{"searches":10,"empty":1}}"#
        case ("GET", "/api/account/history"): reply = #"{"count":32,"conversations":4}"#
        case ("GET", "/api/account/memory/items"): reply = #"{"items":[]}"#
        case ("GET", "/api/account/memory/sync"), ("GET", "/api/account/memos/sync"): reply = #"{"mode":"off","links":[],"availableLinks":[]}"#
        case ("GET", "/api/account/links"): reply = #"{"selfName":"Studio","availableScopes":[{"id":"memory","label":"记忆"},{"id":"memos","label":"备忘录"}]}"#
        case ("GET", "/api/account/weixin"): reply = #"{"linked":true,"boundAt":\#(workspaceNow - 86400000),"lastInboundAt":\#(workspaceNow - 300000),"status":{"state":"connected"},"wechatShort":"工作账号","expert":"codex","experts":[{"id":"codex","label":"Codex"}],"bots":[{"botId":"b","convKey":"main","label":"马文"}]}"#
        case ("GET", "/api/account/feishu"): reply = #"{"bots":[{"name":"构建通知","id":"f1"}]}"#
        case ("GET", "/api/feishu/status"), ("GET", "/api/claude/allowlist"): reply = "[]"
        case ("GET", "/api/feishu/slash"): reply = #"{"bots":[{"id":"f1","name":"构建通知","status":{"state":"done","registered":3}}]}"#
        case ("GET", "/api/experts/brief"): reply = #"{"experts":[]}"#
        case ("GET", "/api/pairing"): reply = #"{"pending":[],"approved":[]}"#
        case ("GET", "/api/skills"): reply = #"{"skills":[{"id":"s","mine":true,"installed":true,"enabled":true,"name":"review","description":"检查代码变更"},{"id":"p","mine":false,"canInstall":true,"name":"release-notes","ownerName":"周宁"}],"machine":[]}"#
        case ("GET", "/api/mcp"): reply = #"{"servers":[{"name":"docs","id":"docs","mine":true,"type":"http","url":"https://example.invalid/mcp","runnable":true}],"stdio":true}"#
        case ("GET", "/api/users"): reply = #"{"users":[{"id":"me","name":"林青","role":"admin","devices":1,"createdAt":\#(workspaceNow - 86400000)},{"id":"other","name":"周宁","role":"member","createdAt":\#(workspaceNow - 600000)}],"me":"me"}"#
        case ("GET", "/api/config"): reply = SettingsFixtures.config
        case ("GET", "/api/device-control"): reply = #"{"browser":{"enabled":true,"ready":true,"installed":true},"desktop":{"enabled":false,"installed":false}}"#
        case ("GET", "/api/remote"): reply = #"{"terminal":{"available":true},"desktop":{"available":true,"platform":"linux"}}"#
        case ("GET", "/api/system"): reply = #"{"version":"0.2","node":"v24","uptimeMs":3600000,"underSystemd":true,"backup":{"count":2,"dir":"/data/backups","config":{"targets":[],"enabled":true}}}"#
        case ("GET", "/api/system/metrics"): reply = #"{"at":1861848000000,"hostname":"Studio","platform":"darwin","arch":"arm64","cpu":{"percent":30,"cores":10,"loadAvg":[1,1.2,1]},"memory":{"totalBytes":16000000000,"availableBytes":8000000000,"usedBytes":8000000000,"percent":50},"history":[{"at":1,"cpuPercent":10,"memPercent":13},{"at":2,"cpuPercent":28,"memPercent":43}],"process":{"rssBytes":65536000,"heapUsedBytes":54000000,"uptimeSec":105}}"#
        case ("GET", "/api/server/version"): reply = #"{"version":"0.2","latest":"0.2","service":"systemd"}"#
        case ("GET", "/api/usage"):
            let month = String(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value?.prefix(7) ?? "")
            reply = #"{"admin":true,"users":{"me":"林青"},"rows":[{"day":"\#(month)-01","agent":"codex","model":"标准模型","input":13585,"output":3500,"reasoning":2000,"costUsd":0.08,"owner":"me"},{"day":"\#(month)-07","agent":"codex","input":2100,"cacheRead":2400,"output":100,"costUsd":0.03,"owner":"me"}]}"#
        case ("GET", "/api/agents/health"): reply = SettingsFixtures.health
        case ("GET", "/api/agents/omp/install"): reply = #"{"installed":true,"platformSupported":true}"#
        case ("GET", "/api/agents/omp/models-config"), ("GET", "/api/agents/pi/providers"), ("GET", "/api/agents/pi/custom"): reply = #"{"providers":[]}"#
        case ("GET", _) where url.path.hasPrefix("/api/engine-packages/"): reply = #"{"current":"1.0","latest":"1.0","checkedAt":\#(workspaceNow)}"#
        case ("GET", _) where url.path.hasSuffix("/models"): reply = #"{"models":[{"id":"default","label":"默认"}]}"#
        case ("GET", _) where url.path.hasSuffix("/commands"): reply = #"{"commands":[{"name":"help","description":"查看帮助","source":"agent-loft"},{"name":"review","description":"检查改动","source":"custom","prompt":"检查 $ARGUMENTS"}]}"#
        case ("GET", "/api/experts"): reply = #"{"builtin":[{"id":"codex","name":"Codex","engine":"codex"}],"experts":[],"engines":["codex"]}"#
        case ("GET", "/api/bots"): reply = #"{"bots":[{"id":"b","name":"马文","isPrimary":true,"defaultConvKey":"main","notifyPolicy":{"channels":["web"],"quietHours":{"enabled":true,"start":"22:00","end":"07:00"}}},{"id":"old","name":"旧主 Bot","isPrimary":false}],"pushOptions":{"feishu":[{"name":"构建提醒","id":"f1"}],"weixin":true}}"#
        case ("PATCH", "/api/bots/b") where fields?.object == ["isPrimary": .bool(true)]:
            reply = #"{"bot":{"id":"b","name":"马文","isPrimary":true,"isOwner":true}}"#
        case ("GET", "/api/channels/g"): reply = groupDetail
        case ("GET", "/api/dirs"): reply = #"{"root":"/workspace","path":"/workspace/agent-loft","rel":"agent-loft","dirs":[{"name":"apps","hidden":false},{"name":"packages","hidden":false}],"truncated":false}"#
        case ("GET", "/api/channels/readonly"): reply = #"{"channel":{"id":"readonly","name":"只读群组","isOwner":false}}"#
        case ("PATCH", "/api/channels/g") where fields?.object == ["name": .string("项目群"), "title": .string("新简介")]:
            reply = #"{"channel":{"id":"g","name":"项目群","title":"新简介","isOwner":true,"autoRoute":true}}"#
        case ("PATCH", "/api/bots/b") where fields?.object == ["name": .string("新名字"), "description": .string("新版简介")]:
            reply = #"{"bot":{"id":"b","name":"新名字","description":"新版简介","isOwner":true}}"#
        case ("PATCH", _): status = 409; reply = #"{"error":"保存冲突"}"#
        case ("POST", "/api/bots/b/rollover") where fields?.object == ["convKey": .string("thread-1")]:
            reply = #"{"rolled":true,"convKey":"thread-1"}"#
        case ("POST", "/api/channels/g/reset"):
            reply = #"{"divider":{"id":"new","channelId":"g","seq":2,"authorKind":"system","authorId":"me","authorName":"我","text":"已开启新对话","status":"divider","createdAt":2}}"#
        case ("POST", "/api/channels/g/compact"): reply = #"{"compactedCount":12}"#
        case ("GET", "/api/agents/defaults"): reply = SettingsFixtures.defaults
        case ("PUT", "/api/ui/sidebar-nav"):
            let items = fields?["items"].array ?? []
            if items.first?["id"].string == "search", items.allSatisfy({ $0["visible"].bool != nil }) {
                reply = String(decoding: body, as: UTF8.self)
            } else { status = 409; reply = #"{"error":"菜单顺序已变更"}"# }
        case ("GET", _) where url.path.hasSuffix("/delta"): reply = #"{"messages":[],"hasMore":false,"nextSeq":0,"key":"thread-1","channelId":"g"}"#
        default: status = 404; reply = #"{"error":"未支持的请求"}"#
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": status == 503 ? "text/html" : "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(reply.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor private struct WorkspaceFixture {
    let fleet: FleetStore
    let session: URLSession
    let conversation = ConversationSummary(serverProfileId: "s", key: "thread-1", title: "项目评审", agent: "codex", botId: "b", botRole: "thread")
    let channel: ChannelSummary
    let bot = WorkspaceSubject(server: "s", kind: .bot, id: "b", convKey: "thread-1")
    let group = WorkspaceSubject(server: "s", kind: .channel, id: "g")
    init() throws {
        let credentials = InMemoryCredentialStore()
        try credentials.saveCredentials(.init(deviceId: "test", accessToken: "fixture", refreshToken: "unused", expiresAt: .max, refreshExpiresAt: .max), forServerProfileId: "s")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [WorkspaceProtocol.self]
        session = URLSession(configuration: config)
        let client = LoftAPIClient(profileId: "s", baseURL: URL(string: "https://workspace.invalid")!, credentialStore: credentials, session: session)
        fleet = FleetStore(credentialStore: credentials, database: try LoftDatabase(path: ":memory:"), apiClients: ["s": client]) {
            LocalServerSnapshot(homeDir: "/workspace/loft", port: 8800, url: URL(string: "http://local.invalid:8800")!,
                                launchAgentInstalled: true, running: true, needsSetup: false, hasSetupToken: false,
                                logsDir: "/workspace/logs", runWithDesktopOnly: true)
        }
        channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(groupJSON.utf8))
        fleet.currentUserByServer["s"] = PublicUser(id: "me", name: "用户", role: "admin")
        fleet.botsByServer["s"] = [try JSONDecoder().decode(BotSummary.self, from: Data(botJSON.utf8))]
        fleet.agentsByServer["s"] = try JSONDecoder().decode([AgentDescriptor].self, from: Data(#"[{"id":"codex","label":"Codex","enabled":true},{"id":"claude","label":"Claude Code","enabled":true}]"#.utf8))
        fleet.channelsByServer["s"] = [channel]
        fleet.conversations = [conversation]
    }
}

@MainActor private func settleWorkspace(sourceLocation: SourceLocation = #_sourceLocation, _ condition: () -> Bool) async throws {
    for _ in 0..<100 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(15))
    }
    try #require(condition(), sourceLocation: sourceLocation)
}

@MainActor private func workspaceClick(_ window: NSWindow, x: CGFloat, fromTop: CGFloat, count: Int = 1) throws {
    let location = NSPoint(x: x, y: window.contentView!.bounds.height - fromTop)
    for n in 1...count {
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                eventNumber: n, clickCount: n, pressure: 1))
            window.sendEvent(event)
        }
    }
}

@MainActor private func workspaceShot(_ host: NSView, _ name: String) throws {
    guard let folder = ProcessInfo.processInfo.environment["LOFT_WORKSPACE_RENDER"] else { return }
    host.layoutSubtreeIfNeeded()
    let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    host.cacheDisplay(in: host.bounds, to: rep)
    try #require(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appendingPathComponent(name + ".png"))
}

@MainActor @Test("Header avatar: a click does not reset; double click targets the current Bot thread or group main, not other topics")
func workspaceAvatarClicks() async throws {
    _ = NSApplication.shared
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    let main = "s::ch::g::main", parallel = "s::ch::g::topic"
    f.fleet.channelTopicIdByKey["s::ch::g"] = "topic"
    f.fleet.draftTextByChannelBucket = [main: "旧草稿", parallel: "并行草稿"]
    f.fleet.mentionedBotIdsByChannelBucket[main] = ["b"]
    f.fleet.messagesByConv[f.conversation.id] = [ChatMessage(id: "old", convKey: "thread-1", seq: 1, role: .assistant, text: "历史记录", ts: 0)]
    for subject in [f.bot, f.group] {
        let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 1050, height: 780), styleMask: [.titled], backing: .buffered, defer: false)
        let root = Group {
            if subject.isBot { ConversationDetailView(fleet: f.fleet, conversation: f.conversation, detached: false) }
            else { ChannelDetailView(serverProfileId: "s", channel: f.channel, fleet: f.fleet, detached: false) }
        }
        let host = NSHostingView(rootView: root)
        window.appearance = NSAppearance(named: .aqua)
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        try await Task.sleep(for: .milliseconds(100))
        // Both avatars precede the session title.
        try workspaceShot(host, subject.isBot ? "bot-header" : "group-header")
        let x: CGFloat = 24
        try workspaceClick(window, x: x, fromTop: 22)
        try await Task.sleep(for: .milliseconds(400))
        #expect(f.fleet.sessionFeedback[subject.actionID] == nil && f.fleet.lastActionError == nil)
        try workspaceClick(window, x: x, fromTop: 22, count: 2)
        try await settleWorkspace { f.fleet.sessionFeedback[subject.actionID] != nil || f.fleet.lastActionError != nil }
        #expect(f.fleet.lastActionError == nil)
        #expect(f.fleet.sessionFeedback[subject.actionID]?.contains(subject.isBot ? "已开启新话题" : "已开启新对话") == true)
        try await Task.sleep(for: .milliseconds(100))
        try workspaceShot(host, subject.isBot ? "bot-reset" : "group-reset")
        f.fleet.sessionFeedback[subject.actionID] = nil
        f.fleet.requestedWorkspace = subject
        try await Task.sleep(for: .milliseconds(380))
        try workspaceShot(host, subject.isBot ? "bot-panel" : "group-panel")

        // Closing the window clears transient feedback. Verify compaction while the group is visible.
        if !subject.isBot {
            #expect(f.fleet.messagesByConv[f.conversation.id]?.first?.text == "历史记录")
            #expect(f.fleet.channelMessagesById[main]?.last?.status == "divider")
            #expect(f.fleet.channelTopicIdByKey["s::ch::g"] == nil)
            #expect(f.fleet.mentionedBotIdsByChannelBucket[main] == nil && f.fleet.draftTextByChannelBucket[main] == nil)
            #expect(f.fleet.draftTextByChannelBucket[parallel] == "并行草稿")
            f.fleet.draftTextByChannelBucket[main] = "保留草稿"
            f.fleet.startWorkspaceSession(f.group, compact: true)
            try await settleWorkspace { f.fleet.sessionFeedback[f.group.actionID] != nil }
            #expect(f.fleet.sessionFeedback[f.group.actionID] == "已压缩 12 条消息")
            #expect(f.fleet.draftTextByChannelBucket[main] == "保留草稿")
        }
    }
}

@MainActor @Test("Workspace scoped patches retain failed drafts, preserve unrelated fields, and cannot replay on a different account")
func workspacePatchIsolation() async throws {
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    for subject in [f.bot, f.group] {
        let store = WorkspaceSettingsStore(fleet: f.fleet, subject: subject)
        await store.load()
        try #require(store.owner)
        store.dirty = true
        store.go(.commands)
        #expect(store.page == .overview && store.pending != nil)
        store.pending = nil
        store.patch(["name": .string("冲突")])
        try await settleWorkspace { !store.busy }
        #expect(store.error != nil && store.dirty && store.revision == 0)
        var profile = WorkspaceProfile(store.entity, bot: subject.isBot)
        profile.name = subject.isBot ? " 新名字 " : "项目群"
        profile.summary = subject.isBot ? "新版简介" : " 新简介 "
        store.patch(try profile.patch(bot: subject.isBot))
        try await settleWorkspace { !store.busy }
        #expect(store.error == nil && !store.dirty && store.revision == 1)
    }
    #expect(f.fleet.botsByServer["s"]?.first?.name == "新名字")
    #expect(f.fleet.channelsByServer["s"]?.first?.name == "项目群" && f.fleet.channelsByServer["s"]?.first?.autoRoute == true)
    let restricted = WorkspaceSettingsStore(fleet: f.fleet, subject: .init(server: "s", kind: .channel, id: "readonly"))
    await restricted.load()
    restricted.patch(["name": .string("不允许")])
    #expect(restricted.entity.agentName == "只读群组" && !restricted.busy)
    f.fleet.currentUserByServer["s"] = PublicUser(id: "other", name: "其他用户", role: "member")
    #expect(throws: LoftAPIError.self) { try restricted.api }
}

@MainActor @Test("Changing primary Bot also updates the former primary, and channel task updates preserve unsaved input")
func workspaceLiveSettings() async throws {
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    let bot = WorkspaceSettingsStore(fleet: f.fleet, subject: f.bot)
    await bot.load()
    bot.patch(["isPrimary": .bool(true)])
    try await settleWorkspace { !bot.busy }
    #expect(f.fleet.botsByServer["s"]?.map(\.isPrimary) == [true, false])
    let group = WorkspaceSettingsStore(fleet: f.fleet, subject: f.group, page: .tasks)
    await group.load()
    group.dirty = true
    let update = LoftWSEvent.channelTask(channelId: "g", task: .object(["id": .string("w"), "state": .string("failed")]))
    group.receiveWork(update, server: "other")
    #expect(group.detail["tasks"].array.first?["state"] == .string("completed"))
    group.receiveWork(update, server: "s")
    group.receiveWork(.channelSchedule(channelId: "g", items: [], delegations: [.object(["taskId": .string("w")])]), server: "s")
    #expect(group.detail["tasks"].array.map { $0["state"] } == [.string("failed")])
    #expect(group.detail["delegations"].array.first?["taskId"] == .string("w"))
    #expect(group.dirty && group.revision == 0)
}

@MainActor @Test("Group folders reject duplicates and the ninth entry, and clearing history cannot erase a similarly named group's drafts")
func workspaceFolderBoundary() throws {
    var folders = ["/workspace/a"]
    #expect(WorkspaceDirectoryBrowser.relative("/workbench/a", root: "/work") == "")
    #expect(WorkspaceDirectoryBrowser.relative("/work/sub", root: "/work/") == "sub")
    #expect(WorkspaceDirectoryBrowser.relative(#"C:\work\sub\app"#, root: #"C:\work"#) == "sub/app")
    #expect(throws: LoftAPIError.self) { try WorkspaceFolders.append("/workspace/a", to: &folders) }
    for n in 1...7 { try WorkspaceFolders.append("/workspace/\(n)", to: &folders) }
    #expect(throws: LoftAPIError.self) { try WorkspaceFolders.append("/workspace/9", to: &folders) }
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    f.fleet.draftTextByChannelBucket = ["s::ch::g::main":"1", "s::ch::gg::main":"2", "s::ch::g::t":"3", "other::ch::g::main":"4"]
    f.fleet.discardChannelHistory(server: "s", channel: "g")
    #expect(f.fleet.draftTextByChannelBucket == ["s::ch::gg::main":"2", "other::ch::g::main":"4"])
}

@Test("Scoped commands normalize slashes, reject collisions and rank name before prompt")
func workspaceCommandEditing() throws {
    var item = ScopedCommand()
    item.name = " ／Review "
    item.prompt = "检查 $ARGUMENTS"
    let saved = try item.saving(in: [])
    #expect(saved.first?.agentName == "review" && saved.first?["prompt"].string == item.prompt)
    item.name = "review"
    #expect(throws: LoftAPIError.self) { try item.saving(in: saved) }
    item.name = "-invalid"
    #expect(throws: LoftAPIError.self) { try item.saving(in: saved) }
    let result = ChatCompletion.matches("/检查", bots: [], commands: [.init(name: "review", prompt: item.prompt), .init(name: "检查代码")])
    #expect(result.map(\.token) == ["/检查代码", "/review"])
}

@MainActor @Test("Native Bot and group navigation exposes all pages and can return to overview")
func workspaceSubpages() async throws {
    _ = NSApplication.shared
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    for subject in [f.bot, f.group] {
        let store = WorkspaceSettingsStore(fleet: f.fleet, subject: subject)
        await store.load()
        let host = NSHostingView(rootView: WorkspaceDrawer(store: store, windowInset: 0).frame(width: 420, height: 720))
        let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 420, height: 720), styleMask: [.titled], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: subject.isBot ? .aqua : .darkAqua)
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        let pages = subject.subpages
        try await Task.sleep(for: .milliseconds(100))
        try workspaceClick(window, x: 150, fromTop: 398)
        try await settleWorkspace { store.page == pages[0] }
        for page in pages {
            store.go(page)
            try await Task.sleep(for: .milliseconds(55))
            try workspaceClick(window, x: 32, fromTop: 32)
            try await settleWorkspace { store.page == .overview }
            #expect(!store.closed && !store.dirty)
        }
        try workspaceClick(window, x: 388, fromTop: 32)
        try await settleWorkspace { store.closed }
    }
}

@MainActor @Test("Settings route long-running requests correctly and treat a restarting reverse proxy as transient")
func settingsNetworkFailures() async throws {
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    let client = try f.fleet.sessionClient("s")
    let group = ["channels", "g", "memory-profile"]
    do {
        try await client.settings(group)
        Issue.record("Expected proxy failure")
    } catch let failure as LoftAPIError {
        #expect(failure == .serverError(statusCode: 503, message: "HTTP 503"))
    }
    let synthesize = try await client.settings(group + ["synthesize"], method: "POST")
    let curate = try await client.settings(["account", "memory", "curate"], method: "POST")
    let backup = try await client.settings(["system", "backup", "sync"], method: "POST")
    #expect(synthesize["timeout"].int == 180 && synthesize["timeout"] == curate["timeout"])
    #expect(backup["timeout"].int == 600)
}

@MainActor @Test("An edited port survives section navigation and a temporary disconnect; changing pages prompts before discarding it")
func settingsRouteDraft() async throws {
    _ = NSApplication.shared
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    let fleet = f.fleet
    fleet.profiles = [.init(id: "s", name: "Studio", endpoints: [])]
    fleet.statuses["s"] = .connected(.local, latencyMs: 1)
    let window = LoftPanel(title: "设置", content: SettingsView(fleet: fleet, route: "network/port", lastPage: .constant(""))) {}
    window.setFrameOrigin(NSPoint(x: -4000, y: -4000))
    window.orderBack(nil)
    defer { window.close() }
    func field(_ view: NSView, value: String) -> NSTextField? {
        if let text = view as? NSTextField, text.isEditable, text.stringValue == value { return text }
        for child in view.subviews { if let hit = field(child, value: value) { return hit } }
        return nil
    }
    let content = try #require(window.contentView)
    try await settleWorkspace { field(content, value: "8800") != nil }
    let port = try #require(field(content, value: "8800"))
    window.makeFirstResponder(port)
    let editor = try #require(port.currentEditor() as? NSTextView)
    editor.selectAll(nil)
    editor.insertText("8801", replacementRange: editor.selectedRange())
    window.makeFirstResponder(nil)
    try await settleWorkspace { window.delegate is SettingsCloseGuard.GuardView }
    fleet.settingsDestination = .init(server: "s", page: "network/lan")
    try await settleWorkspace { fleet.settingsDestination == nil }
    #expect(window.attachedSheet == nil && field(content, value: "8801") != nil)
    fleet.statuses["s"] = .connecting(.local)
    try await Task.sleep(for: .milliseconds(60))
    #expect(field(content, value: "8801") != nil)
    fleet.statuses["s"] = .connected(.local, latencyMs: 3)
    fleet.settingsDestination = .init(server: "s", page: "users")
    try await settleWorkspace { window.attachedSheet != nil }
    #expect(field(content, value: "8801") != nil)
    func choose(_ title: String) throws {
        func find(_ view: NSView) -> NSButton? {
            if let button = view as? NSButton, button.title == title { return button }
            for child in view.subviews { if let match = find(child) { return match } }
            return nil
        }
        let sheet = try #require(window.attachedSheet?.contentView)
        try #require(find(sheet)).performClick(nil)
    }
    try choose("取消")
    try await settleWorkspace { window.attachedSheet == nil }
    #expect(field(content, value: "8801") != nil)
    let delegate = try #require(window.delegate)
    #expect(delegate.windowShouldClose?(window) == false)
    try await settleWorkspace { window.attachedSheet != nil }
    try choose("不保存")
    try await settleWorkspace { !window.isVisible }
}

@MainActor @Test("Returning from an instance setting restores the Bot subpage last chosen in the browser")
func settingsBotReturn() async throws {
    _ = NSApplication.shared
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    let fleet = f.fleet
    fleet.profiles = [.init(id: "s", name: "Studio", endpoints: [])]
    fleet.statuses["s"] = .connected(.local, latencyMs: 1)
    let window = LoftPanel(title: "设置", content: SettingsView(fleet: fleet, route: "bots", lastPage: .constant(""))) {}
    window.setFrameOrigin(NSPoint(x: -4000, y: -4000))
    window.orderBack(nil)
    defer { window.close() }
    let content = try #require(window.contentView)
    func hasField(_ view: NSView, _ value: String) -> Bool {
        if let field = view as? NSTextField, field.isEditable, field.stringValue == value { return true }
        return view.subviews.contains { hasField($0, value) }
    }
    try await Task.sleep(for: .milliseconds(200))
    try workspaceShot(content, "route-home")
    try await settleWorkspace { hasField(content, "马文") }
    try workspaceClick(window, x: content.bounds.width - 195, fromTop: 58 + 398 + 2 * 60)
    try await Task.sleep(for: .milliseconds(150))
    try workspaceShot(content, "route-selection")
    try await settleWorkspace { hasField(content, "90") }
    fleet.settingsDestination = .init(server: "s", page: "network/port")
    try await settleWorkspace { hasField(content, "8800") }
    try workspaceClick(window, x: 214 + 22 + 12, fromTop: 29)
    try await Task.sleep(for: .milliseconds(150))
    try workspaceShot(content, "route-return")
    try await settleWorkspace { hasField(content, "90") }
}

@MainActor @Test("Sidebar save errors keep the prior configuration; a retry can fold every item in user order")
func sidebarPreferencesRetry() async throws {
    let fixture = try WorkspaceFixture()
    defer { fixture.session.invalidateAndCancel() }
    let fleet = fixture.fleet
    fleet.profiles = [.init(id: "s", name: "Studio", endpoints: [])]
    let original = SidebarLayoutHelper.navigation([])
    fleet.sidebarNavByServer["s"] = original
    var draft = original.map { SidebarNavItemDTO(id: $0.id, visible: false) }
    await #expect(throws: LoftAPIError.self) { try await fleet.saveSidebarNavigation(draft, for: "s") }
    #expect(fleet.sidebarNavByServer["s"] == original)
    draft.swapAt(0, 1)
    try await fleet.saveSidebarNavigation(draft, for: "s")
    let nav = SidebarNavigation(fleet: fleet, tools: SidebarWindows())
    #expect(nav.commands.allSatisfy { $0.visible == false })
    #expect(nav.moreItems(nav.commands).map(\.title) == ["搜索", "新建", "定时任务", "资料库", "备忘录", "设置", "编辑侧边栏"])
}

@MainActor @Test("The sidebar editor saves a dragged command and moves the unchecked item into More")
func sidebarEditorDrag() async throws {
    _ = NSApplication.shared
    let fixture = try WorkspaceFixture()
    defer { fixture.session.invalidateAndCancel() }
    let fleet = fixture.fleet
    let profile = ServerProfile(id: "s", name: "Studio", endpoints: [])
    fleet.profiles = [profile]
    fleet.sidebarNavByServer["s"] = SidebarLayoutHelper.navigation([])
    let window = LoftPanel(title: "编辑侧边栏", content: SidebarEditor(fleet: fleet, scope: .server(profile))) {}
    window.setFrameOrigin(NSPoint(x: -4000, y: -4000))
    window.orderBack(nil)
    defer { window.close() }
    try await Task.sleep(for: .milliseconds(160))
    let content = try #require(window.contentView)
    try workspaceClick(window, x: 52, fromTop: 92)
    let start = NSPoint(x: 378, y: content.bounds.height - 140)
    let parent = try #require(content.superview)
    let handle = try #require(content.hitTest(parent.convert(start, from: nil)))
    try #require(handle.accessibilityLabel() == "调整搜索顺序")
    let sequence: [(NSEvent.EventType, CGFloat)] = [(.leftMouseDown, 140), (.leftMouseDragged, 132),
                                                   (.leftMouseDragged, 110), (.leftMouseDragged, 84), (.leftMouseUp, 84)]
    for (type, y) in sequence {
        let event = try #require(NSEvent.mouseEvent(with: type, location: NSPoint(x: 378, y: content.bounds.height - y),
            modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
            context: nil, eventNumber: 2, clickCount: 1, pressure: 1))
        NSApp.sendEvent(event)
        try await Task.sleep(for: .milliseconds(25))
    }
    try workspaceShot(content, "editor-drag")
    func grip(at y: CGFloat) -> String? {
        let location = NSPoint(x: 378, y: content.bounds.height - y)
        return content.hitTest(parent.convert(location, from: nil))?.accessibilityLabel()
    }
    #expect(grip(at: 92) == "调整搜索顺序")
    try #require(window.makeFirstResponder(handle))
    for (code, text, expected) in [(125, "\u{f701}", "调整新建顺序"), (126, "\u{f700}", "调整搜索顺序")] {
        let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
            characters: text, charactersIgnoringModifiers: text, isARepeat: false, keyCode: UInt16(code)))
        window.sendEvent(event)
        try await settleWorkspace { grip(at: 92) == expected }
    }
    try workspaceClick(window, x: 372, fromTop: content.bounds.height - 37)
    try await settleWorkspace { fleet.sidebarNavByServer["s"]?.first?.id == "search" }
    let nav = SidebarNavigation(fleet: fleet, tools: SidebarWindows())
    #expect(nav.commands.map(\.id) == ["search", "new", "tasks", "library", "memos", "settings"])
    #expect(nav.moreItems(nav.commands).map(\.id) == [.command(.new), .edit])
}

@MainActor @Test("Native settings render without horizontal clipping or spurious dirty forms, including all engine configurations")
func settingsPageLayout() async throws {
    _ = NSApplication.shared
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    let fleet = f.fleet
    fleet.profiles = [.init(id: "s", name: "Studio", endpoints: [])]
    fleet.statuses["s"] = .connected(.local, latencyMs: 1)
    fleet.agentsByServer["s"] = AgentSettingsContext.engines.map { .init(id: $0, label: AgentSettingsContext.label($0), enabled: true) }
    fleet.quotasByServer["s"] = try JSONDecoder().decode([AgentQuotaDTO].self, from: Data(#"[{"agent":"codex","label":"Codex","windows":[{"id":"5h","label":"5 小时","percent":23},{"id":"7d","label":"每周","percent":36}]}]"#.utf8))
    var paths = SettingsPage.pages(server: "s", user: fleet.currentUserByServer["s"]).map(\.id).filter { $0 != "engines" }
    paths += AgentSettingsContext.engines.map { "engines/" + $0 }
    paths += ["network/port", "service/backup", "skills/shared", "account/password", "bots/b/memory", "bots/b/runner", "defaults/codex-mcp"]
    let capture = ProcessInfo.processInfo.environment["LOFT_WORKSPACE_RENDER"] != nil
    let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 816, height: 640), styleMask: [.titled], backing: .buffered, defer: false)
    defer { window.orderOut(nil) }
    window.orderBack(nil)
    for path in paths {
        let host = NSHostingView(rootView: SettingsView(fleet: fleet, route: path, lastPage: .constant("")).tint(SidebarPalette.text))
        host.sizingOptions = []
        window.contentView = host
        window.appearance = NSAppearance(named: .aqua)
        try await Task.sleep(for: .milliseconds(capture ? 205 : 110))
        host.layoutSubtreeIfNeeded()
        #expect(!(window.delegate is SettingsCloseGuard.GuardView), "Unexpected unsaved form: \(path)")
        func inspect(_ view: NSView) {
            if let scroll = view as? NSScrollView, let doc = scroll.documentView, scroll.bounds.width > 250, scroll.bounds.height > 300 {
                #expect(doc.bounds.width <= scroll.contentView.bounds.width + 1, "\(path): \(doc.bounds.width) > \(scroll.contentView.bounds.width)")
            }
            for child in view.subviews { inspect(child) }
        }
        inspect(host)
        if capture {
            let name = "settings-" + path.replacingOccurrences(of: "/", with: "-")
            try workspaceShot(host, name)
            if ["account", "usage", "service", "skills", "network/port", "bots/b/memory"].contains(path) {
                window.appearance = NSAppearance(named: .darkAqua)
                try await Task.sleep(for: .milliseconds(55))
                try workspaceShot(host, name + "-dark")
            }
        }
    }
}

@MainActor private func formScroll(_ view: NSView) -> NSScrollView? {
    if let scroll = view as? NSScrollView { return scroll }
    for subview in view.subviews {
        if let scroll = formScroll(subview) { return scroll }
    }
    return nil
}

@MainActor @Test("Bot and group forms fit the narrowest drawer in both appearances without horizontal clipping")
func workspaceFormLayout() async throws {
    _ = NSApplication.shared
    let f = try WorkspaceFixture()
    defer { f.session.invalidateAndCancel() }
    let capture = ProcessInfo.processInfo.environment["LOFT_WORKSPACE_RENDER"] != nil
    for subject in [f.bot, f.group] {
        let store = WorkspaceSettingsStore(fleet: f.fleet, subject: subject)
        await store.load()
        let pages = [WorkspacePage.overview] + subject.subpages
        let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 320, height: 720), styleMask: [.titled], backing: .buffered, defer: false)
        defer { window.orderOut(nil) }
        let host = NSHostingView(rootView: WorkspaceDrawer(store: store, windowInset: 0))
        host.sizingOptions = []
        window.contentView = host
        window.orderBack(nil)
        for page in pages {
            store.go(page)
            window.setContentSize(NSSize(width: 320, height: 720))
            try await Task.sleep(for: .milliseconds(45))
            host.layoutSubtreeIfNeeded()
            try #require(store.page == page && store.error == nil)
            let scroll = try #require(formScroll(host))
            let document = try #require(scroll.documentView)
            #expect(document.frame.width <= scroll.contentView.bounds.width + 1, "\(subject.kind) \(page) width=\(document.frame.width) viewport=\(scroll.contentView.bounds.width)")
            guard capture else { continue }
            window.setContentSize(NSSize(width: 420, height: 720))
            try await Task.sleep(for: .milliseconds(45))
            // A tall window captures the actual form below the normal scroll fold, not a stitched preview.
            let overflow = ceil(document.frame.height - scroll.contentView.bounds.height)
            if overflow > 0 { window.setContentSize(NSSize(width: 420, height: 722 + overflow)) }
            for mode in [NSAppearance.Name.aqua, .darkAqua] {
                window.appearance = NSAppearance(named: mode)
                try await Task.sleep(for: .milliseconds(45))
                try workspaceShot(host, "\(subject.kind.rawValue)-\(page.rawValue)-\(mode == .aqua ? "light" : "dark")")
            }
        }
    }
    if capture {
        let store = WorkspaceSettingsStore(fleet: f.fleet, subject: f.bot)
        await store.load()
        func editor<V: View>(_ name: String, _ form: V) async throws {
            let host = NSHostingView(rootView: form.workspaceForm().background(ChatColor.background))
            let panel = NSWindow(contentRect: NSRect(origin: .zero, size: host.fittingSize), styleMask: [.titled], backing: .buffered, defer: false)
            panel.setFrameOrigin(NSPoint(x: -4000, y: -4000))
            panel.contentView = host
            panel.orderBack(nil)
            defer { panel.orderOut(nil) }
            for mode in [NSAppearance.Name.aqua, .darkAqua] {
                panel.appearance = NSAppearance(named: mode)
                try await Task.sleep(for: .milliseconds(100))
                try workspaceShot(host, "editor-\(name)-\(mode == .aqua ? "light" : "dark")")
            }
        }
        try await editor("command", ScopedCommandForm(store: store, entry: ScopedCommand(store.entity["commands"].array.first ?? .null)))
        try await editor("folder", WorkspaceDirectoryBrowser(server: f.bot.server, fleet: f.fleet, path: .constant("/workspace/agent-loft/apps")))
        let task = BotRoutineTask(task: nil, bot: store.entity, data: .null, conversations: [])
        try await editor("routine", BotRoutineTaskEditor(store: store, initial: task, cancel: { store.close() }))
        try await editor("trigger", BotRoutineTriggerEditor(store: store, cancel: { store.close() }, submit: { store.patch($0) }))
    }
}
