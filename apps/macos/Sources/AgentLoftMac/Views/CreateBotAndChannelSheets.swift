import LoftKit
import SwiftUI

struct CreateBotSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore

    @ViewState private var selectedServerId: String = ""
    @ViewState private var name: String = ""
    @ViewState private var engine: String = "claude"
    @ViewState private var descriptionText: String = ""
    @ViewState private var soulText: String = ""
    @ViewState private var working: Bool = false
    @ViewState private var errorMessage: String? = nil

    private var availableEngines: [AgentDescriptor] {
        (fleet.agentsByServer[selectedServerId] ?? []).filter(\.enabled)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label("新建 Bot", systemImage: "cpu")
                    .font(.headline)
                Spacer()
            }
            .padding(14)
            Divider()

            Form {
                Picker("所属服务器", selection: $selectedServerId) {
                    ForEach(fleet.profiles) { p in
                        Text("\(p.icon) \(p.name)").tag(p.id)
                    }
                }
                .onChange(of: selectedServerId) { _, _ in
                    engine = availableEngines.first?.id ?? "claude"
                }

                TextField("名称（如：代码审查助手）", text: $name)

                if !availableEngines.isEmpty {
                    Picker("驱动引擎", selection: $engine) {
                        ForEach(availableEngines) { a in
                            Text(a.label).tag(a.id)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                TextField("一句话简介（可选）", text: $descriptionText)

                Section("人设与行为指令（可选）") {
                    TextEditor(text: $soulText)
                        .font(.system(size: 12.5))
                        .frame(height: 84)
                }

                if let errorMessage {
                    Text(errorMessage).font(.caption).foregroundStyle(.red)
                }
            }
            .formStyle(.grouped)

            Divider()

            HStack {
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button(working ? "创建中…" : "创建并进入对话") {
                    Task { await submit() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(working || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedServerId.isEmpty)
                .keyboardShortcut(.defaultAction)
            }
            .padding(14)
        }
        .frame(width: 460)
        .onAppear {
            selectedServerId = fleet.sidebarCreationServerId ?? fleet.selectedServerFilterId ?? fleet.activeTab?.serverProfileId ?? fleet.profiles.first?.id ?? ""
            engine = availableEngines.first?.id ?? "claude"
        }
    }

    private func submit() async {
        working = true
        errorMessage = nil
        defer { working = false }
        do {
            try await fleet.createAndOpenBot(
                serverProfileId: selectedServerId,
                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                engine: engine,
                description: descriptionText.trimmingCharacters(in: .whitespacesAndNewlines),
                soul: soulText.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct CreateChannelSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore

    @ViewState private var selectedServerId: String = ""
    @ViewState private var name: String = ""
    @ViewState private var icon: String = "💬"
    @ViewState private var instructions: String = ""
    @ViewState private var selectedBotIds: Set<String> = []
    @ViewState private var leadBotId: String = ""
    @ViewState private var working: Bool = false
    @ViewState private var errorMessage: String? = nil

    private var serverBots: [BotSummary] {
        fleet.botsByServer[selectedServerId] ?? []
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label("新建协作群组", systemImage: "bubble.left.and.bubble.right")
                    .font(.headline)
                Spacer()
            }
            .padding(14)
            Divider()

            Form {
                Picker("所属服务器", selection: $selectedServerId) {
                    ForEach(fleet.profiles) { p in
                        Text("\(p.icon) \(p.name)").tag(p.id)
                    }
                }
                .onChange(of: selectedServerId) { _, _ in
                    selectedBotIds.removeAll()
                    leadBotId = ""
                }

                HStack {
                    TextField("群组名称", text: $name)
                    TextField("图标", text: $icon).frame(width: 56)
                }

                Section("群组专属指令（可选）") {
                    TextEditor(text: $instructions)
                        .font(.system(size: 12.5))
                        .frame(height: 68)
                }

                Section("选择成员 Bot（至少选 1 个）") {
                    if serverBots.isEmpty {
                        Text("该服务器暂无 Bot，请先创建 Bot")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(serverBots) { bot in
                            Toggle(isOn: Binding(
                                get: { selectedBotIds.contains(bot.id) },
                                set: { checked in
                                    if checked {
                                        selectedBotIds.insert(bot.id)
                                        if leadBotId.isEmpty { leadBotId = bot.id }
                                    } else {
                                        selectedBotIds.remove(bot.id)
                                        if leadBotId == bot.id {
                                            leadBotId = selectedBotIds.first ?? ""
                                        }
                                    }
                                }
                            )) {
                                HStack {
                                    Text(bot.name)
                                    Spacer()
                                    if let eng = bot.engine {
                                        Text(eng).font(.caption2).foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }

                        if !selectedBotIds.isEmpty {
                            Picker("群主 / 负责人 Bot", selection: $leadBotId) {
                                ForEach(serverBots.filter { selectedBotIds.contains($0.id) }) { bot in
                                    Text(bot.name).tag(bot.id)
                                }
                            }
                        }
                    }
                }

                if let errorMessage {
                    Text(errorMessage).font(.caption).foregroundStyle(.red)
                }
            }
            .formStyle(.grouped)

            Divider()

            HStack {
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button(working ? "创建中…" : "创建并进入群组") {
                    Task { await submit() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(working || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedBotIds.isEmpty)
                .keyboardShortcut(.defaultAction)
            }
            .padding(14)
        }
        .frame(width: 480)
        .onAppear {
            selectedServerId = fleet.sidebarCreationServerId ?? fleet.selectedServerFilterId ?? fleet.activeTab?.serverProfileId ?? fleet.profiles.first?.id ?? ""
        }
    }

    private func submit() async {
        working = true
        errorMessage = nil
        defer { working = false }
        do {
            try await fleet.createAndOpenChannel(
                serverProfileId: selectedServerId,
                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                botIds: Array(selectedBotIds),
                leadBotId: leadBotId.isEmpty ? selectedBotIds.first : leadBotId,
                instructions: instructions.trimmingCharacters(in: .whitespacesAndNewlines),
                icon: icon.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
