import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct PersonalData: View {
    let context: PersonalContext
    @ViewState private var action = PersonalAction()
    @ViewState private var stats: SettingValue = .null

    var body: some View {
        PersonalForm(action: action, load: load) {
            Section("导出备份") {
                HStack {
                    Button("导出记忆 (.json)") { export(history: false) }
                    Button("导出聊天记录 (.jsonl)") { export(history: true) }
                }
                Text("记忆备份包含「关于我」、记忆、改动记录与摘要，不含回收站。聊天记录仅导出已索引的消息。文件未加密，请保存到安全的位置。")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("导入记忆") {
                HStack {
                    Button("选择 JSON 文件…") { chooseImport() }
                    Text("合并并跳过重复条目，不覆盖已有的「关于我」或摘要，不导入改动记录。最大 50 MB。")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            if let count = stats["searches"].int, count > 0 {
                Section("近 30 天") {
                    LabeledContent("历史检索", value: "\(count) 次")
                    let hit = Double(count - (stats["empty"].int ?? 0)) / Double(count)
                    LabeledContent("命中率", value: hit.formatted(.percent.precision(.fractionLength(0))))
                }
            }
        }
    }

    private func load() async throws {
        stats = try await context.api.settings(["account", "memory"])["searchStats"]
    }

    private func export(history: Bool) {
        guard let profile = context.profile else { return }
        let panel = NSSavePanel()
        let day = Date.now.formatted(.iso8601.year().month().day())
        panel.title = "从「\(profile.name)」导出个人数据"
        panel.nameFieldStringValue = history ? "agent-loft-chats-\(day).jsonl" : "agent-loft-memory-\(day).json"
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let url = panel.url else { return }
        action.save {
            action.notice = history ? "正在导出聊天记录…" : "正在导出记忆…"
            let session = context.fleet.sessionFor(profile: profile)
            try await context.api.exportPersonalData(history: history, to: url, session: session)
            action.notice = "已保存到 \(url.lastPathComponent)"
        }
    }

    private func chooseImport() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        action.confirm("合并到当前账号？", "将「\(url.lastPathComponent)」中的记忆和摘要导入「\(context.profile?.name ?? context.server)」。只导入可信的备份。", "导入", destructive: false) {
            do {
                action.notice = "正在合并记忆…"
                let result = try await context.api.importPersonalMemory(from: url)
                let about = result["about"].bool == true ? "，已导入「关于我」" : ""
                action.notice = "已导入 \(result["added"].int ?? 0) 条记忆、\(result["summaries"].int ?? 0) 份摘要，跳过 \(result["skipped"].int ?? 0) 条" + about
                try await load()
            } catch CocoaError.fileReadCorruptFile { action.error = "请选择 Agent Loft 导出的记忆 JSON 文件。" }
            catch CocoaError.fileReadTooLarge { action.error = "记忆文件不能超过 50 MB。" }
        }
    }
}
