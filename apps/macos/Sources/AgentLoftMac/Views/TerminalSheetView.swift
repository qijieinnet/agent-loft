import LoftKit
import SwiftUI

struct TerminalSheetView: View {
    @Bindable var fleet: FleetStore
    let serverProfileId: String
    let defaultCwd: String?

    @ViewState private var terminals: [TerminalInfo] = []
    @ViewState private var activeTerminalId: String? = nil
    @ViewState private var rawOutputBuffer: String = ""
    @ViewState private var commandInput: String = ""
    @ViewState private var statusText: String = "未连接"
    @ViewState private var terminalClient: LoftTerminalClient? = nil
    @ViewState private var consumerTask: Task<Void, Never>? = nil
    @ViewState private var liveID = UUID()

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("原生终端", systemImage: "terminal")
                    .font(.headline)

                Picker("", selection: Binding(
                    get: { activeTerminalId ?? "" },
                    set: { id in
                        if !id.isEmpty { Task { await attachTo(id) } }
                    }
                )) {
                    ForEach(terminals) { t in
                        Text(t.title ?? t.id).tag(t.id)
                    }
                }
                .labelsHidden()
                .frame(maxWidth: 200)

                Button {
                    Task { await createAndAttach() }
                } label: {
                    Label("新建", systemImage: "plus")
                }
                .controlSize(.small)

                if let id = activeTerminalId {
                    Button(role: .destructive) {
                        Task { await killActive(id) }
                    } label: {
                        Image(systemName: "trash")
                    }
                    .controlSize(.small)
                }

                Spacer()
                Text(statusText).font(.caption).foregroundStyle(.secondary)
            }
            .padding(12)
            .background(.bar)

            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    Text(rawOutputBuffer.isEmpty ? AttributedString("等待终端输出…") : ANSIRenderer.render(rawOutputBuffer))
                        .font(.system(size: 12, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .textSelection(.enabled)
                        .id("term-bottom")
                }
                .background(Color(red: 0.08, green: 0.09, blue: 0.11))
                .onChange(of: rawOutputBuffer.count) { _, _ in
                    proxy.scrollTo("term-bottom", anchor: .bottom)
                }
            }

            Divider()

            HStack(spacing: 6) {
                TextField("输入命令回车执行…", text: $commandInput)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5, design: .monospaced))
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 7).fill(Color.primary.opacity(0.06)))
                    .onSubmit {
                        let cmd = commandInput
                        commandInput = ""
                        Task { await terminalClient?.sendInput(cmd + "\n") }
                    }

                Button("Tab") { Task { await terminalClient?.sendInput("\t") } }.controlSize(.small)
                Button("↑") { Task { await terminalClient?.sendInput("\u{1B}[A") } }.controlSize(.small)
                Button("↓") { Task { await terminalClient?.sendInput("\u{1B}[B") } }.controlSize(.small)
                Button("Ctrl+C") { Task { await terminalClient?.sendInput("\u{03}") } }.controlSize(.small)
                Button("清屏") {
                    rawOutputBuffer = ""
                    Task { await terminalClient?.sendInput("\u{0C}") }
                }.controlSize(.small)
            }
            .padding(10)
        }
        .frame(minWidth: 760, minHeight: 480)
        .task {
            await loadTerminals()
        }
        .onDisappear {
            detach()
        }
    }

    private func loadTerminals() async {
        guard let resp = await fleet.listTerminals(serverProfileId: serverProfileId) else {
            statusText = "当前服务器不可用"
            return
        }
        terminals = resp.terminals
        if let first = terminals.first(where: { defaultCwd == nil || $0.cwd == defaultCwd }) {
            await attachTo(first.id)
        } else {
            await createAndAttach()
        }
    }

    private func createAndAttach() async {
        statusText = "创建终端…"
        if let created = await fleet.createTerminal(serverProfileId: serverProfileId, cwd: defaultCwd) {
            terminals.append(created)
            await attachTo(created.id)
        } else {
            statusText = "无权或无法创建终端"
        }
    }

    private func detach() {
        consumerTask?.cancel()
        consumerTask = nil
        fleet.liveRemoteSessions[liveID] = nil
        let previous = terminalClient
        terminalClient = nil
        Task { await previous?.disconnect() }
    }

    private func attachTo(_ id: String) async {
        detach()
        guard !Task.isCancelled, let client = fleet.makeTerminalClient(serverProfileId: serverProfileId) else { return }
        terminalClient = client
        activeTerminalId = id
        outputBufferReset()
        statusText = "连接中…"

        let stream = await client.events()
        do {
            try await client.attach(terminalId: id)
        } catch {
            statusText = error.localizedDescription
            return
        }

        guard terminalClient === client, !Task.isCancelled else { await client.disconnect(); return }
        consumerTask = Task {
            defer { if terminalClient === client { fleet.liveRemoteSessions[liveID] = nil } }
            for await event in stream {
                if Task.isCancelled { break }
                switch event {
                case .snapshot(let text, let reset, _):
                    connected(id)
                    rawOutputBuffer = reset ? text : (rawOutputBuffer + text)
                case .output(let chunk):
                    connected(id)
                    rawOutputBuffer += chunk
                    if rawOutputBuffer.count > 120_000 {
                        rawOutputBuffer = String(rawOutputBuffer.suffix(100_000))
                    }
                case .exited(let code, let reason):
                    statusText = "已退出 (\(code ?? 0)) \(reason ?? "")"
                    return
                case .disconnected(let reason):
                    statusText = "已断开：\(reason)"
                    return
                }
            }
        }
    }

    private func connected(_ id: String) {
        if fleet.liveRemoteSessions[liveID] == nil {
            fleet.liveRemoteSessions[liveID] = serverProfileId
            statusText = "已连接 \(id)"
        }
    }

    private func outputBufferReset() {
        rawOutputBuffer = ""
    }

    private func killActive(_ id: String) async {
        detach()
        await fleet.killTerminal(serverProfileId: serverProfileId, id: id)
        terminals.removeAll { $0.id == id }
        activeTerminalId = terminals.first?.id
        if let next = activeTerminalId {
            await attachTo(next)
        } else {
            rawOutputBuffer = ""
            statusText = "终端已关闭"
        }
    }
}

/// Renders basic ANSI SGR 16-color + bold escape codes into a native AttributedString.
private enum ANSIRenderer {
    static func render(_ input: String) -> AttributedString {
        // Strip OSC sequences (\e]...\a) and non-SGR CSI sequences cleanly while preserving SGR (\e[...m)
        let cleaned = input
            .replacingOccurrences(of: #"\u{001B}\][^\u{0007}]*\u{0007}"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")

        var out = AttributedString()
        var currentColor: Color = Color(white: 0.9)
        var isBold = false

        let parts = cleaned.split(separator: "\u{001B}", omittingEmptySubsequences: false)
        for (idx, part) in parts.enumerated() {
            var text = String(part)
            if idx > 0 && text.hasPrefix("[") {
                if let endIdx = text.firstIndex(where: { $0.isLetter }) {
                    let cmd = text[endIdx]
                    let paramStr = String(text[text.index(after: text.startIndex)..<endIdx])
                    text = String(text[text.index(after: endIdx)...])
                    if cmd == "m" {
                        let codes = paramStr.split(separator: ";").compactMap { Int($0) }
                        if codes.isEmpty {
                            currentColor = Color(white: 0.9)
                            isBold = false
                        }
                        for code in codes {
                            switch code {
                            case 0: currentColor = Color(white: 0.9); isBold = false
                            case 1: isBold = true
                            case 22: isBold = false
                            case 30, 90: currentColor = Color(white: 0.55)
                            case 31, 91: currentColor = Color(red: 1.0, green: 0.42, blue: 0.42)
                            case 32, 92: currentColor = Color(red: 0.45, green: 0.9, blue: 0.55)
                            case 33, 93: currentColor = Color(red: 0.98, green: 0.82, blue: 0.36)
                            case 34, 94: currentColor = Color(red: 0.48, green: 0.72, blue: 1.0)
                            case 35, 95: currentColor = Color(red: 0.84, green: 0.56, blue: 0.98)
                            case 36, 96: currentColor = Color(red: 0.4, green: 0.88, blue: 0.92)
                            case 37, 97, 39: currentColor = Color(white: 0.92)
                            default: break
                            }
                        }
                    }
                }
            }
            if !text.isEmpty {
                var attr = AttributedString(text)
                attr.foregroundColor = currentColor
                if isBold { attr.font = .system(size: 12, weight: .bold, design: .monospaced) }
                out.append(attr)
            }
        }
        return out
    }
}
