import Foundation
import LoftKit
import Observation

enum TerminalThemeMode: String, CaseIterable, Identifiable {
    case system, dark, light
    var id: String { rawValue }
    var title: String {
        switch self {
        case .system: "跟随系统"
        case .dark: "深色"
        case .light: "浅色"
        }
    }
}

enum TerminalConnectionState: Equatable {
    case connecting
    case connected
    case reconnecting(String)
    case exited(code: Int?, reason: String?)
    case error(String)
}

@MainActor @Observable
final class TerminalTabModel: Identifiable {
    let id: String
    var cwd: String
    var shell: String?
    var title: String
    var state: TerminalConnectionState = .connecting
    var receivedChars: Int = -1
    var bufferRevision: UInt64 = 0

    @ObservationIgnored let buffer: TerminalScreenBuffer
    @ObservationIgnored var client: LoftTerminalClient? = nil
    @ObservationIgnored var consumerTask: Task<Void, Never>? = nil
    @ObservationIgnored var reconnectTask: Task<Void, Never>? = nil
    @ObservationIgnored var backoffMs: UInt64 = 500
    @ObservationIgnored var authRecoveryCount: Int = 0
    @ObservationIgnored var connectGeneration: UInt64 = 0
    @ObservationIgnored var lastSentSize: (Int, Int) = (0, 0)

    init(info: TerminalInfo, cols: Int, rows: Int) {
        self.id = info.id
        self.cwd = info.cwd ?? ""
        self.shell = info.shell
        let fallback = (info.cwd as NSString?)?.lastPathComponent
        self.title = info.title?.isEmpty == false ? info.title! : (fallback?.isEmpty == false ? fallback! : "终端")
        self.buffer = TerminalScreenBuffer(cols: cols, rows: rows)
        self.buffer.onTitleChange = { [weak self] oscTitle in
            guard let self else { return }
            let trimmed = String(oscTitle.prefix(40))
            if !trimmed.isEmpty { self.title = trimmed }
        }
    }

    var isEnded: Bool {
        if case .exited = state { return true }
        return false
    }

    var displaySubtitle: String {
        switch state {
        case .connecting: return "连接中…"
        case .connected: return cwd.isEmpty ? "已连接" : cwd
        case .reconnecting(let msg): return msg
        case .exited(let code, let reason):
            if let reason, !reason.isEmpty { return "已退出：\(reason)" }
            return "已退出 (\(code ?? 0))"
        case .error(let msg): return msg
        }
    }
}

@MainActor @Observable
final class TerminalWorkbenchStore {
    let serverProfileId: String
    let defaultCwd: String?
    private let fleet: FleetStore
    private let defaults: UserDefaults
    private let liveID = UUID()

    var tabs: [TerminalTabModel] = []
    var activeTabId: String? = nil
    var loading: Bool = false
    var unavailableMessage: String? = nil
    var fontSize: Double = 13
    var themeMode: TerminalThemeMode = .dark
    var showFindBar: Bool = false
    var findQuery: String = ""
    var findMatches: [TerminalSearchMatch] = []
    var currentMatchIndex: Int = 0
    var availableDirs: [String] = []
    var workspaceRoot: String? = nil
    var viewportCols: Int = 100
    var viewportRows: Int = 30

    var activeTab: TerminalTabModel? {
        tabs.first { $0.id == activeTabId }
    }

    init(fleet: FleetStore, serverProfileId: String, defaultCwd: String?, defaults: UserDefaults = .standard) {
        self.fleet = fleet
        self.serverProfileId = serverProfileId
        self.defaultCwd = defaultCwd
        self.defaults = defaults

        let savedFont = defaults.double(forKey: "term.fontSize")
        if savedFont >= 10 && savedFont <= 22 { self.fontSize = savedFont }
        if let rawTheme = defaults.string(forKey: "term.theme"), let mode = TerminalThemeMode(rawValue: rawTheme) {
            self.themeMode = mode
        }
    }

    func setFontSize(_ next: Double) {
        let clamped = min(22, max(10, next.rounded()))
        fontSize = clamped
        defaults.set(clamped, forKey: "term.fontSize")
    }

    func setTheme(_ mode: TerminalThemeMode) {
        themeMode = mode
        defaults.set(mode.rawValue, forKey: "term.theme")
    }

    func loadInitial() async {
        loading = true
        unavailableMessage = nil
        defer { loading = false }

        // Load directory list in background for CWD picker
        Task { [weak self] in await self?.loadWorkspaceDirs() }

        guard let resp = await fleet.listTerminals(serverProfileId: serverProfileId) else {
            unavailableMessage = "无法连接服务器终端服务"
            return
        }
        if resp.allowed == false {
            unavailableMessage = resp.reason ?? "当前账号无权使用交互式终端"
            return
        }
        if resp.available == false {
            unavailableMessage = resp.reason ?? "当前服务器终端不可用"
            return
        }

        if resp.terminals.isEmpty {
            await createTab(cwd: defaultCwd)
        } else {
            for info in resp.terminals {
                if !tabs.contains(where: { $0.id == info.id }) {
                    tabs.append(TerminalTabModel(info: info, cols: viewportCols, rows: viewportRows))
                }
            }
            let preferred = tabs.first(where: { defaultCwd != nil && $0.cwd == defaultCwd }) ?? tabs.first
            if let preferred {
                selectTab(preferred.id)
            }
        }
    }

    private func loadWorkspaceDirs() async {
        guard let api = try? fleet.sessionClient(serverProfileId),
              let listing = try? await api.listDirs() else { return }
        workspaceRoot = listing.root
        availableDirs = listing.folderNames
    }

    func createTab(cwd: String? = nil) async {
        unavailableMessage = nil
        let targetCwd = cwd ?? activeTab?.cwd ?? defaultCwd
        guard let api = try? fleet.sessionClient(serverProfileId) else {
            unavailableMessage = "当前服务器尚未登录"
            return
        }
        do {
            let created = try await api.createTerminal(cwd: targetCwd, cols: viewportCols, rows: viewportRows)
            let tab = TerminalTabModel(info: created, cols: viewportCols, rows: viewportRows)
            tabs.append(tab)
            selectTab(tab.id)
        } catch {
            unavailableMessage = error.localizedDescription
        }
    }

    func selectTab(_ id: String) {
        activeTabId = id
        guard let tab = tabs.first(where: { $0.id == id }) else { return }
        if tab.client == nil && !tab.isEnded {
            attach(tab: tab)
        } else if case .connected = tab.state {
            syncResize(cols: viewportCols, rows: viewportRows)
        }
        refreshSearchMatches()
    }

    func closeTab(_ id: String, killOnServer: Bool = true) async {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        let tab = tabs[idx]
        detach(tab: tab)
        tabs.remove(at: idx)
        if killOnServer {
            await fleet.killTerminal(serverProfileId: serverProfileId, id: id)
        }
        if activeTabId == id {
            let nextIdx = min(idx, tabs.count - 1)
            if nextIdx >= 0 {
                selectTab(tabs[nextIdx].id)
            } else {
                activeTabId = nil
                updateLiveIndicator()
            }
        } else {
            updateLiveIndicator()
        }
    }

    func detachAll() {
        for tab in tabs { detach(tab: tab) }
        fleet.liveRemoteSessions[liveID] = nil
    }

    func sendInput(_ text: String) {
        guard let tab = activeTab, !tab.isEnded, let client = tab.client else { return }
        Task { await client.sendInput(text) }
    }

    func pasteText(_ text: String) {
        guard let tab = activeTab, !tab.isEnded else { return }
        let payload = tab.buffer.bracketedPaste ? "\u{1B}[200~\(text)\u{1B}[201~" : text
        sendInput(payload)
    }

    func clearActiveBuffer() {
        guard let tab = activeTab else { return }
        tab.buffer.clearScrollbackAndScreen()
        tab.bufferRevision = tab.buffer.revision
        sendInput("\u{0C}") // Ctrl+L redraw prompt
    }

    func syncResize(cols: Int, rows: Int) {
        let c = max(20, min(500, cols))
        let r = max(5, min(200, rows))
        viewportCols = c
        viewportRows = r
        guard let tab = activeTab else { return }
        tab.buffer.resize(cols: c, rows: r)
        tab.bufferRevision = tab.buffer.revision
        guard tab.lastSentSize != (c, r), let client = tab.client else { return }
        tab.lastSentSize = (c, r)
        Task { await client.resize(cols: c, rows: r) }
    }

    func refreshSearchMatches() {
        guard showFindBar, !findQuery.isEmpty, let tab = activeTab else {
            findMatches = []
            currentMatchIndex = 0
            return
        }
        findMatches = tab.buffer.search(findQuery)
        if currentMatchIndex >= findMatches.count { currentMatchIndex = max(0, findMatches.count - 1) }
    }

    func stepSearchMatch(_ delta: Int) {
        guard !findMatches.isEmpty else { return }
        currentMatchIndex = (currentMatchIndex + delta + findMatches.count) % findMatches.count
    }

    // MARK: - Connection & Incremental Reconnect (`since`)

    private func detach(tab: TerminalTabModel) {
        tab.connectGeneration &+= 1
        tab.reconnectTask?.cancel()
        tab.reconnectTask = nil
        tab.consumerTask?.cancel()
        tab.consumerTask = nil
        let existing = tab.client
        tab.client = nil
        Task { await existing?.disconnect() }
    }

    func reconnectActive() {
        guard let tab = activeTab else { return }
        tab.backoffMs = 500
        attach(tab: tab)
    }

    private func attach(tab: TerminalTabModel) {
        detach(tab: tab)
        tab.connectGeneration &+= 1
        let gen = tab.connectGeneration
        guard let client = fleet.makeTerminalClient(serverProfileId: serverProfileId) else {
            tab.state = .error("当前服务器尚未登录")
            return
        }
        tab.client = client
        tab.state = .connecting
        tab.lastSentSize = (0, 0)

        tab.consumerTask = Task { [weak self, weak tab] in
            guard let self, let tab else { return }
            let stream = await client.events()
            do {
                try await client.attach(terminalId: tab.id, since: tab.receivedChars)
            } catch LoftAPIError.gatewayLoginRequired(let url) {
                guard tab.connectGeneration == gen, tab.client === client else { return }
                tab.client = nil
                self.updateLiveIndicator()
                self.fleet.statuses[self.serverProfileId] = .gatewayAuthRequired(url)
                tab.state = .error("需要重新完成网关登录")
                return
            } catch LoftAPIError.unauthorized, LoftAPIError.missingCredentials {
                guard tab.connectGeneration == gen, tab.client === client else { return }
                tab.client = nil
                self.updateLiveIndicator()
                self.fleet.statuses[self.serverProfileId] = .authRequired
                tab.state = .error("登录已失效，请重新登录服务器")
                return
            } catch LoftAPIError.serverError(let code, let message) where code == 403 {
                guard tab.connectGeneration == gen, tab.client === client else { return }
                tab.client = nil
                self.updateLiveIndicator()
                tab.state = .error(message.isEmpty ? "无权使用远程终端" : message)
                return
            } catch {
                guard tab.connectGeneration == gen, tab.client === client else { return }
                tab.client = nil
                self.updateLiveIndicator()
                tab.state = .error(error.localizedDescription)
                self.scheduleReconnect(tab: tab)
                return
            }

            for await event in stream {
                if Task.isCancelled || tab.connectGeneration != gen || tab.client !== client { break }
                switch event {
                case .snapshot(let text, let reset, let total):
                    tab.state = .connected
                    tab.backoffMs = 500
                    tab.authRecoveryCount = 0
                    tab.receivedChars = total
                    if reset { tab.buffer.reset() }
                    tab.buffer.feed(text)
                    tab.bufferRevision = tab.buffer.revision
                    self.updateLiveIndicator()
                    if tab.id == self.activeTabId {
                        self.syncResize(cols: self.viewportCols, rows: self.viewportRows)
                        if self.showFindBar { self.refreshSearchMatches() }
                    }

                case .output(let chunk):
                    if tab.state != .connected {
                        tab.state = .connected
                        tab.backoffMs = 500
                        tab.authRecoveryCount = 0
                        self.updateLiveIndicator()
                    }
                    tab.receivedChars = max(0, tab.receivedChars) + chunk.utf16.count
                    tab.buffer.feed(chunk)
                    tab.bufferRevision = tab.buffer.revision
                    if tab.id == self.activeTabId && self.showFindBar && !self.findQuery.isEmpty {
                        self.refreshSearchMatches()
                    }

                case .exited(let code, let reason):
                    tab.state = .exited(code: code, reason: reason)
                    let note = "\r\n\u{1B}[2m[终端已结束：\(reason ?? "exit \(code ?? 0)")]\u{1B}[0m\r\n"
                    tab.buffer.feed(note)
                    tab.bufferRevision = tab.buffer.revision
                    tab.client = nil
                    self.updateLiveIndicator()
                    return

                case .authRevoked(let failedToken):
                    tab.client = nil
                    self.updateLiveIndicator()
                    tab.authRecoveryCount += 1
                    if tab.authRecoveryCount > 2 {
                        self.fleet.statuses[self.serverProfileId] = .authRequired
                        tab.state = .error("登录已失效，请重新登录服务器")
                        return
                    }
                    if let api = try? self.fleet.sessionClient(self.serverProfileId), let failedToken {
                        do {
                            _ = try await api.recoverAfterSocketAuthFailure(failedAccessToken: failedToken)
                            guard tab.connectGeneration == gen else { return }
                            tab.backoffMs = 500
                            tab.state = .reconnecting("凭据已刷新，正在重连…")
                            self.scheduleReconnect(tab: tab)
                            return
                        } catch LoftAPIError.gatewayLoginRequired(let url) {
                            guard tab.connectGeneration == gen else { return }
                            self.fleet.statuses[self.serverProfileId] = .gatewayAuthRequired(url)
                            tab.state = .error("需要重新完成网关登录")
                            return
                        } catch LoftAPIError.unauthorized, LoftAPIError.missingCredentials {
                            guard tab.connectGeneration == gen else { return }
                            self.fleet.statuses[self.serverProfileId] = .authRequired
                            tab.state = .error("登录已失效，请重新登录服务器")
                            return
                        } catch {
                            guard tab.connectGeneration == gen else { return }
                            tab.state = .reconnecting("凭据刷新失败，正在重试…")
                            self.scheduleReconnect(tab: tab)
                            return
                        }
                    }
                    self.fleet.statuses[self.serverProfileId] = .authRequired
                    tab.state = .error("登录已失效，请重新登录服务器")
                    return

                case .gatewayAuthRequired(let url):
                    tab.client = nil
                    self.updateLiveIndicator()
                    self.fleet.statuses[self.serverProfileId] = .gatewayAuthRequired(url)
                    tab.state = .error("需要重新完成网关登录")
                    return

                case .forbidden(let reason):
                    tab.client = nil
                    self.updateLiveIndicator()
                    tab.state = .error(reason)
                    return

                case .disconnected(let reason, let closeCode):
                    tab.client = nil
                    self.updateLiveIndicator()
                    if closeCode == 4000 {
                        tab.state = .exited(code: nil, reason: reason)
                        return
                    }
                    tab.state = .reconnecting("连接中断，正在重连…")
                    self.scheduleReconnect(tab: tab)
                    return
                }
            }
        }
    }

    private func scheduleReconnect(tab: TerminalTabModel) {
        tab.reconnectTask?.cancel()
        let delay = tab.backoffMs
        tab.backoffMs = min(tab.backoffMs * 2, 10_000)
        tab.reconnectTask = Task { [weak self, weak tab] in
            try? await Task.sleep(nanoseconds: delay * 1_000_000)
            guard let self, let tab, !Task.isCancelled, !tab.isEnded, self.tabs.contains(where: { $0.id == tab.id }) else { return }
            self.attach(tab: tab)
        }
    }

    private func updateLiveIndicator() {
        let anyLive = tabs.contains { if case .connected = $0.state { return true }; return false }
        fleet.liveRemoteSessions[liveID] = anyLive ? serverProfileId : nil
    }
}
