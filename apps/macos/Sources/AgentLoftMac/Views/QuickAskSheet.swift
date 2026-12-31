import AppKit
import LoftKit
import SwiftUI

/// Lightweight floating Quick Ask sheet (`⌘⇧Q`) backed by `POST /api/quick-ask` SSE stream.
struct QuickAskSheet: View {
    @Bindable var fleet: FleetStore
    var conversation: ConversationSummary? = nil
    var initialQuestion = ""
    @Environment(\.dismiss) private var dismiss

    @ViewState private var selectedText: String = ""
    @ViewState private var question: String = ""
    @ViewState private var history: [QuickAskHistoryItem] = []
    @ViewState private var streamingAnswer: String = ""
    @ViewState private var answeredBy: String = ""
    @ViewState private var isStreaming: Bool = false
    @ViewState private var errorMessage: String? = nil
    @ViewState private var streamTask: Task<Void, Never>? = nil

    private var targetServerProfileId: String? {
        conversation?.serverProfileId ?? fleet.activeConversation?.serverProfileId
            ?? fleet.activeChannel?.serverProfileId
            ?? fleet.selectedServerFilterId
            ?? fleet.profiles.first?.id
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "bolt.circle.fill")
                    .font(.title3)
                    .foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 1) {
                    Text("快速提问")
                        .font(.headline)
                    if !answeredBy.isEmpty {
                        Text("由 \(answeredBy) 回答 · 不写入主会话上下文")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    } else {
                        Text("轻量级划词/随手问答，不打断当前对话")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if !history.isEmpty {
                    Button("清空") {
                        streamTask?.cancel()
                        history = []
                        streamingAnswer = ""
                        errorMessage = nil
                    }
                    .controlSize(.small)
                }
                Button("关闭") {
                    streamTask?.cancel()
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)
            }
            .padding(14)

            Divider()

            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("参考文本（可选，留空时将直接把问题作为主题）")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("粘贴剪贴板") {
                        if let str = NSPasteboard.general.string(forType: .string) {
                            selectedText = String(str.prefix(4000))
                        }
                    }
                    .controlSize(.mini)
                }
                TextEditor(text: $selectedText)
                    .font(.system(size: 12, design: .monospaced))
                    .frame(height: 64)
                    .padding(4)
                    .background(RoundedRectangle(cornerRadius: 6).fill(.quaternary.opacity(0.45)))
            }
            .padding(.horizontal, 14)
            .padding(.top, 10)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(history) { item in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(item.role == "user" ? "提问" : "回答")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(item.role == "user" ? Color.accentColor : .secondary)
                                Spacer()
                                if item.role == "assistant" {
                                    Button {
                                        NSPasteboard.general.clearContents()
                                        NSPasteboard.general.setString(item.text, forType: .string)
                                    } label: {
                                        Image(systemName: "doc.on.doc").font(.caption2)
                                    }
                                    .buttonStyle(.plain)
                                    .help("复制回答")
                                }
                            }
                            if item.role == "assistant" {
                                MarkdownBlocksView(text: item.text)
                            } else {
                                Text(item.text).font(.callout).textSelection(.enabled)
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8).fill(item.role == "user" ? Color.accentColor.opacity(0.1) : Color.secondary.opacity(0.08)))
                    }

                    if isStreaming {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini)
                                Text("正在生成回答…").font(.caption2).foregroundStyle(.secondary)
                            }
                            if !streamingAnswer.isEmpty {
                                MarkdownBlocksView(text: streamingAnswer)
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Color.secondary.opacity(0.08)))
                    }

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
                .padding(14)
            }

            Divider()

            HStack(spacing: 8) {
                TextField("输入你的问题或追问…", text: $question)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { sendQuestion() }
                    .disabled(isStreaming)

                if isStreaming {
                    Button("停止") {
                        streamTask?.cancel()
                        isStreaming = false
                    }
                    .tint(.red)
                } else {
                    Button("提问") { sendQuestion() }
                        .buttonStyle(.borderedProminent)
                        .disabled(question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || targetServerProfileId == nil)
                }
            }
            .padding(12)
        }
        .frame(width: 640, height: 540)
        .onAppear {
            if !initialQuestion.isEmpty {
                selectedText = "独立问答"
                question = initialQuestion
                sendQuestion()
            } else if !fleet.quickAskSeedText.isEmpty {
                selectedText = String(fleet.quickAskSeedText.prefix(4000))
                fleet.quickAskSeedText = ""
            }
        }
        .onDisappear {
            streamTask?.cancel()
        }
    }

    private func sendQuestion() {
        let q = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, let serverId = targetServerProfileId else { return }
        let context = selectedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveSelected = context.isEmpty ? q : context
        let priorHistory = history
        history.append(QuickAskHistoryItem(role: "user", text: q))
        question = ""
        streamingAnswer = ""
        errorMessage = nil
        isStreaming = true

        let convKey = conversation?.key ?? (fleet.activeConversation?.serverProfileId == serverId ? fleet.activeConversation?.key : nil)
        let channelId = convKey == nil && fleet.activeChannel?.serverProfileId == serverId ? fleet.activeChannel?.channel.id : nil

        streamTask?.cancel()
        streamTask = Task {
            do {
                let stream = try await fleet.quickAskStream(
                    serverProfileId: serverId,
                    selectedText: effectiveSelected,
                    question: q,
                    history: priorHistory,
                    convKey: convKey,
                    channelId: channelId
                )
                var finalText = ""
                for try await ev in stream {
                    switch ev {
                    case .delta(let delta):
                        streamingAnswer += delta
                        finalText = streamingAnswer
                    case .done(let text, let by):
                        if !text.isEmpty { finalText = text }
                        if let by, !by.isEmpty { answeredBy = by }
                    case .error(let msg):
                        errorMessage = msg
                    }
                }
                if !finalText.isEmpty {
                    history.append(QuickAskHistoryItem(role: "assistant", text: finalText))
                }
            } catch {
                if !(error is CancellationError) {
                    errorMessage = error.localizedDescription
                }
            }
            streamingAnswer = ""
            isStreaming = false
        }
    }
}
