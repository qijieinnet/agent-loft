import AppKit
import LoftKit
import SwiftUI
import Testing
@testable import AgentLoftMac

private extension WorkspaceSubject {
    var subpages: [WorkspacePage] {
        isBot ? [.identity, .commands, .runner, .ops, .notebook, .routines, .requests, .activity, .members, .memory]
              : [.bots, .members, .tasks, .memory, .commands, .rules, .folders, .feishu, .history]
    }
}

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
        case ("GET", "/api/channels/g"): reply = groupDetail
        case ("GET", "/api/dirs"): reply = #"{"path":"/workspace/agent-loft","rel":"agent-loft","dirs":[{"name":"apps","hidden":false},{"name":"packages","hidden":false}],"truncated":false}"#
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
        case ("GET", "/api/agents/defaults"): reply = #"{"skills":[{"id":"review","name":"代码检查"}],"mcp":[{"id":"docs","name":"资料服务"}]}"#
        case ("GET", _) where url.path.hasSuffix("/delta"): reply = #"{"messages":[],"hasMore":false,"nextSeq":0,"key":"thread-1","channelId":"g"}"#
        default: status = 404; reply = #"{"error":"未支持的请求"}"#
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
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
        fleet = FleetStore(credentialStore: credentials, database: try LoftDatabase(path: ":memory:"), apiClients: ["s": client])
        channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(groupJSON.utf8))
        fleet.currentUserByServer["s"] = PublicUser(id: "me", name: "用户", role: "admin")
        fleet.botsByServer["s"] = [try JSONDecoder().decode(BotSummary.self, from: Data(botJSON.utf8))]
        fleet.agentsByServer["s"] = try JSONDecoder().decode([AgentDescriptor].self, from: Data(#"[{"id":"codex","label":"Codex","enabled":true},{"id":"claude","label":"Claude Code","enabled":true}]"#.utf8))
        fleet.channelsByServer["s"] = [channel]
        fleet.conversations = [conversation]
    }
}

@MainActor private func settleWorkspace(_ condition: () -> Bool) async throws {
    for _ in 0..<100 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(15))
    }
    try #require(condition())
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
        // Bot next to its title on the left, group next to More on the right.
        try workspaceShot(host, subject.isBot ? "bot-header" : "group-header")
        let x: CGFloat = subject.isBot ? 24 : host.bounds.width - 63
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
    }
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

@MainActor @Test("Group folders reject duplicates and the ninth entry, and clearing history cannot erase a similarly named group's drafts")
func workspaceFolderBoundary() throws {
    var folders = ["/workspace/a"]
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
        try await editor("folder", WorkspaceDirectoryBrowser(server: f.bot.server, fleet: f.fleet, path: .constant("/workspace/agent-loft")))
        let task = BotRoutineTask(task: nil, bot: store.entity, data: .null, conversations: [])
        try await editor("routine", BotRoutineTaskEditor(store: store, initial: task, cancel: { store.close() }))
        try await editor("trigger", BotRoutineTriggerEditor(store: store, cancel: { store.close() }, submit: { store.patch($0) }))
    }
}
