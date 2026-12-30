import LoftKit
import SwiftUI

struct TerminalSheetView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    let serverProfileId: String
    let defaultCwd: String?

    @ViewState private var terminals: [TerminalInfo] = []
    @ViewState private var activeTerminalId: String? = nil
    @ViewState private var outputBuffer: String = ""
    @ViewState private var commandInput: String = ""
    @ViewState private var statusText: String = "未连接"
    @ViewState private var terminalClient: LoftTerminalClient? = nil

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
                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }
            .padding(12)
            .background(.bar)

            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    Text(outputBuffer.isEmpty ? "等待终端输出…" : outputBuffer)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.green)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .textSelection(.enabled)
                        .id("term-bottom")
                }
                .background(Color.black.opacity(0.88))
                .onChange(of: outputBuffer.count) { _, _ in
                    proxy.scrollTo("term-bottom", anchor: .bottom)
                }
            }

            Divider()

            HStack(spacing: 8) {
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

                Button("Ctrl+C") {
                    Task { await terminalClient?.sendInput("\u{03}") }
                }
                .controlSize(.small)
            }
            .padding(10)
        }
        .frame(minWidth: 720, minHeight: 460)
        .task {
            await loadTerminals()
        }
        .onDisappear {
            Task { await terminalClient?.disconnect() }
        }
    }

    private func loadTerminals() async {
        guard let resp = await fleet.listTerminals(serverProfileId: serverProfileId) else {
            statusText = "当前服务器不可用"
            return
        }
        terminals = resp.terminals
        if let first = terminals.first {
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

    private func attachTo(_ id: String) async {
        await terminalClient?.disconnect()
        guard let client = fleet.makeTerminalClient(serverProfileId: serverProfileId) else { return }
        terminalClient = client
        activeTerminalId = id
        outputBuffer = ""
        statusText = "已连接 \(id)"

        let stream = await client.events()
        do {
            try await client.attach(terminalId: id)
        } catch {
            statusText = error.localizedDescription
            return
        }

        Task {
            for await event in stream {
                switch event {
                case .snapshot(let text, let reset, _):
                    let clean = stripANSI(text)
                    outputBuffer = reset ? clean : (outputBuffer + clean)
                case .output(let chunk):
                    outputBuffer += stripANSI(chunk)
                    if outputBuffer.count > 120_000 {
                        outputBuffer = String(outputBuffer.suffix(100_000))
                    }
                case .exited(let code, let reason):
                    statusText = "已退出 (\(code ?? 0)) \(reason ?? "")"
                case .disconnected(let reason):
                    statusText = "已断开：\(reason)"
                }
            }
        }
    }

    private func killActive(_ id: String) async {
        await terminalClient?.disconnect()
        await fleet.killTerminal(serverProfileId: serverProfileId, id: id)
        terminals.removeAll { $0.id == id }
        activeTerminalId = terminals.first?.id
        if let next = activeTerminalId {
            await attachTo(next)
        } else {
            outputBuffer = ""
            statusText = "终端已关闭"
        }
    }

    private func stripANSI(_ raw: String) -> String {
        raw.replacingOccurrences(of: #"\u{001B}\[[0-9;?]*[ -/]*[@-~]"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\u{001B}\][^\u{0007}]*\u{0007}"#, with: "", options: .regularExpression)
    }
}
