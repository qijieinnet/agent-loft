import LoftKit
import SwiftUI

struct NewConversationSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore

    @ViewState private var selectedServerId: String = ""
    @ViewState private var selectedAgent: String = ""
    @ViewState private var currentSubPath: String = ""
    @ViewState private var folders: [String] = []
    @ViewState private var useWorktree: Bool = false
    @ViewState private var errorMessage: String? = nil
    @ViewState private var creating: Bool = false

    private var availableAgents: [AgentDescriptor] {
        (fleet.agentsByServer[selectedServerId] ?? []).filter(\.enabled)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label("新建会话", systemImage: "square.and.pencil")
                    .font(.headline)
                Spacer()
            }
            .padding(14)

            Divider()

            Form {
                Picker("服务器", selection: $selectedServerId) {
                    ForEach(fleet.profiles) { p in
                        Text("\(p.icon) \(p.name)").tag(p.id)
                    }
                }
                .onChange(of: selectedServerId) { _, _ in
                    selectedAgent = availableAgents.first?.id ?? "claude"
                    currentSubPath = ""
                    Task { await loadFolders() }
                }

                if !availableAgents.isEmpty {
                    Picker("引擎", selection: $selectedAgent) {
                        ForEach(availableAgents) { agent in
                            Text(agent.label).tag(agent.id)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                Section {
                    HStack(spacing: 6) {
                        if !currentSubPath.isEmpty {
                            Button {
                                currentSubPath = (currentSubPath as NSString).deletingLastPathComponent
                                Task { await loadFolders() }
                            } label: {
                                Image(systemName: "chevron.left")
                            }
                            .buttonStyle(.borderless)
                        }
                        Text(currentSubPath.isEmpty ? "工作区根目录" : currentSubPath)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                        Spacer()
                    }

                    if !folders.isEmpty {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 3) {
                                ForEach(folders, id: \.self) { folder in
                                    Button {
                                        currentSubPath = currentSubPath.isEmpty ? folder : "\(currentSubPath)/\(folder)"
                                        Task { await loadFolders() }
                                    } label: {
                                        HStack(spacing: 6) {
                                            Image(systemName: "folder.fill").foregroundStyle(SidebarPalette.soft).font(.caption)
                                            Text(folder).font(.callout)
                                            Spacer()
                                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                                        }
                                        .padding(.vertical, 3)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                        .frame(maxHeight: 150)
                    }
                } header: {
                    Text("项目目录")
                }

                Toggle("使用隔离 Git Worktree", isOn: $useWorktree)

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
                Button("创建并进入") {
                    Task { await submit() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(creating || selectedServerId.isEmpty)
                .keyboardShortcut(.defaultAction)
            }
            .padding(14)
        }
        .frame(width: 460)
        .task {
            selectedServerId = fleet.newConversationPresetServerId ?? fleet.selectedServerFilterId ?? fleet.profiles.first?.id ?? ""
            currentSubPath = fleet.newConversationPresetCwd ?? ""
            fleet.newConversationPresetServerId = nil
            fleet.newConversationPresetCwd = nil
            selectedAgent = availableAgents.first?.id ?? "claude"
            await loadFolders()
        }
    }

    private func loadFolders() async {
        guard !selectedServerId.isEmpty else { return }
        if let listing = await fleet.listDirs(serverProfileId: selectedServerId, path: currentSubPath) {
            folders = listing.folderNames.sorted()
        } else {
            folders = []
        }
    }

    private func submit() async {
        creating = true
        errorMessage = nil
        defer { creating = false }
        do {
            try await fleet.createAndOpenConversation(
                serverProfileId: selectedServerId,
                agent: selectedAgent.isEmpty ? "claude" : selectedAgent,
                cwd: currentSubPath.isEmpty ? nil : currentSubPath,
                worktree: useWorktree
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
