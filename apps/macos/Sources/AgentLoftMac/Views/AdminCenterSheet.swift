import LoftKit
import SwiftUI

/// Native server management workbench: Bots Editor, Skills, MCP Servers, and Remote Server System/Upgrade.
struct AdminCenterSheet: View {
    let serverProfileId: String
    @Bindable var fleet: FleetStore
    @Environment(\.dismiss) private var dismiss

    enum Tab: String, CaseIterable {
        case bots = "Bots"
        case skills = "Skills 技能"
        case mcp = "MCP 服务"
        case system = "服务端与升级"
    }

    @ViewState private var tab: Tab = .bots
    @ViewState private var statusBanner: String? = nil
    @ViewState private var errorBanner: String? = nil

    // Bots editor state
    @ViewState private var selectedBotId: String? = nil
    @ViewState private var botName: String = ""
    @ViewState private var botDesc: String = ""
    @ViewState private var botSoul: String = ""
    @ViewState private var botEngine: String = ""
    @ViewState private var botCwd: String = ""
    @ViewState private var savingBot: Bool = false

    // Skills state
    @ViewState private var skills: [SkillItemDTO] = []
    @ViewState private var machineSkills: [MachineSkillDTO] = []
    @ViewState private var skillQuery: String = ""
    @ViewState private var loadingSkills: Bool = false

    // MCP state
    @ViewState private var mcpServers: [McpServerDTO] = []
    @ViewState private var loadingMcp: Bool = false
    @ViewState private var showAddMcp: Bool = false
    @ViewState private var newMcpName: String = ""
    @ViewState private var newMcpType: String = "http"
    @ViewState private var newMcpUrl: String = ""
    @ViewState private var newMcpDesc: String = ""

    // System & upgrade state
    @ViewState private var sysMetrics: SystemMetricsDTO? = nil
    @ViewState private var versionInfo: ServerVersionInfoDTO? = nil
    @ViewState private var loadingSystem: Bool = false

    private var serverBots: [BotSummary] {
        fleet.botsByServer[serverProfileId] ?? []
    }

    private var serverAgents: [AgentDescriptor] {
        (fleet.agentsByServer[serverProfileId] ?? []).filter(\.enabled)
    }

    private var serverName: String {
        fleet.profiles.first(where: { $0.id == serverProfileId })?.name ?? "服务器"
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Label("管理中心 · \(serverName)", systemImage: "slider.horizontal.3")
                    .font(.headline)
                Spacer()
                Picker("", selection: $tab) {
                    ForEach(Tab.allCases, id: \.self) { t in
                        Text(t.rawValue).tag(t)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 380)

                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(14)

            if let errorBanner {
                HStack {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                    Text(errorBanner).font(.caption).foregroundStyle(.red)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 6)
            } else if let statusBanner {
                HStack {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                    Text(statusBanner).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 6)
            }

            Divider()

            switch tab {
            case .bots:
                botsPane
            case .skills:
                skillsPane
            case .mcp:
                mcpPane
            case .system:
                systemPane
            }
        }
        .frame(width: 780, height: 560)
        .task(id: tab) {
            errorBanner = nil
            statusBanner = nil
            switch tab {
            case .bots:
                if selectedBotId == nil, let first = serverBots.first {
                    selectBot(first)
                }
            case .skills:
                await loadSkills()
            case .mcp:
                await loadMcp()
            case .system:
                await loadSystem(refreshVersion: false)
            }
        }
        .sheet(isPresented: $showAddMcp) {
            addMcpSheet
        }
    }

    // MARK: - Bots Pane

    private var botsPane: some View {
        HSplitView {
            List(serverBots, selection: Binding(
                get: { selectedBotId },
                set: { id in
                    if let id, let bot = serverBots.first(where: { $0.id == id }) {
                        selectBot(bot)
                    }
                }
            )) { bot in
                HStack(spacing: 8) {
                    Text(bot.displayEmoji)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(bot.name).font(.callout.weight(.medium))
                        Text(bot.engine ?? "默认引擎").font(.caption2).foregroundStyle(.secondary)
                    }
                }
                .tag(bot.id)
            }
            .frame(minWidth: 190, maxWidth: 230)

            if let botId = selectedBotId {
                Form {
                    TextField("Bot 名称", text: $botName)
                    TextField("简介", text: $botDesc)
                    Picker("默认引擎", selection: $botEngine) {
                        ForEach(serverAgents) { a in
                            Text(a.label).tag(a.id)
                        }
                    }
                    TextField("默认工作目录（可选）", text: $botCwd)
                    Section("人设 / 系统提示词（可选，留空保持原配置）") {
                        TextEditor(text: $botSoul)
                            .font(.system(size: 12))
                            .frame(minHeight: 140)
                    }
                    HStack {
                        Button("删除 Bot", role: .destructive) {
                            Task { await deleteSelectedBot(id: botId) }
                        }
                        Spacer()
                        Button(savingBot ? "保存中…" : "保存修改") {
                            Task { await saveSelectedBot(id: botId) }
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(savingBot || botName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .formStyle(.grouped)
            } else {
                ContentUnavailableView("暂无 Bot", systemImage: "cpu", description: Text("可在主窗口按 ⌘⇧B 新建 Bot"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private func selectBot(_ bot: BotSummary) {
        selectedBotId = bot.id
        botName = bot.name
        botDesc = bot.description ?? ""
        botEngine = bot.engine ?? serverAgents.first?.id ?? "claude"
        botCwd = bot.cwd ?? ""
        botSoul = ""
    }

    private func saveSelectedBot(id: String) async {
        savingBot = true
        errorBanner = nil
        statusBanner = nil
        defer { savingBot = false }
        do {
            let trimmedSoul = botSoul.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedCwd = botCwd.trimmingCharacters(in: .whitespacesAndNewlines)
            _ = try await fleet.updateBot(
                serverProfileId: serverProfileId,
                botId: id,
                name: botName.trimmingCharacters(in: .whitespacesAndNewlines),
                description: botDesc.trimmingCharacters(in: .whitespacesAndNewlines),
                soul: trimmedSoul.isEmpty ? nil : trimmedSoul,
                engine: botEngine.isEmpty ? nil : botEngine,
                cwd: trimmedCwd.isEmpty ? nil : trimmedCwd
            )
            statusBanner = "已保存 Bot 配置"
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func deleteSelectedBot(id: String) async {
        errorBanner = nil
        do {
            try await fleet.deleteBot(serverProfileId: serverProfileId, botId: id)
            selectedBotId = serverBots.first(where: { $0.id != id })?.id
            if let nextId = selectedBotId, let nextBot = serverBots.first(where: { $0.id == nextId }) {
                selectBot(nextBot)
            }
            statusBanner = "已删除 Bot"
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    // MARK: - Skills Pane

    private var filteredSkills: [SkillItemDTO] {
        let q = skillQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return skills }
        return skills.filter {
            $0.name.lowercased().contains(q) || ($0.description ?? "").lowercased().contains(q)
        }
    }

    private var skillsPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                TextField("搜索技能名称或简介…", text: $skillQuery)
                    .textFieldStyle(.roundedBorder)
                Button("刷新") { Task { await loadSkills() } }
                    .disabled(loadingSkills)
            }
            .padding(10)
            Divider()

            if loadingSkills && skills.isEmpty {
                ProgressView("加载技能列表…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    Section("平台技能（\(filteredSkills.count)）") {
                        ForEach(filteredSkills) { skill in
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(skill.name).font(.callout.weight(.semibold))
                                        if let vis = skill.visibility {
                                            Text(vis)
                                                .font(.caption2)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(Capsule().fill(Color.secondary.opacity(0.14)))
                                        }
                                        if skill.updatePending == true {
                                            Text("有更新").font(.caption2).foregroundStyle(.orange)
                                        }
                                    }
                                    if let desc = skill.description, !desc.isEmpty {
                                        Text(desc).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                    }
                                }
                                Spacer()
                                if skill.installed == true {
                                    Toggle("启用", isOn: Binding(
                                        get: { skill.enabled ?? true },
                                        set: { next in
                                            Task { await toggleSkill(skill, enabled: next) }
                                        }
                                    ))
                                    .toggleStyle(.switch)
                                    .labelsHidden()
                                } else if skill.canInstall == true {
                                    Button("安装") {
                                        Task { await installSkill(skill) }
                                    }
                                    .controlSize(.small)
                                }
                                if skill.canDelete == true {
                                    Button(role: .destructive) {
                                        Task { await deleteSkill(skill) }
                                    } label: {
                                        Image(systemName: "trash")
                                    }
                                    .buttonStyle(.borderless)
                                }
                            }
                        }
                    }

                    if !machineSkills.isEmpty {
                        Section("宿主机本地技能（只读 · \(machineSkills.count)）") {
                            ForEach(machineSkills) { m in
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack {
                                        Text(m.name).font(.callout.weight(.medium))
                                        Spacer()
                                        if let agents = m.agents, !agents.isEmpty {
                                            Text(agents.joined(separator: ", "))
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                    if let desc = m.description, !desc.isEmpty {
                                        Text(desc).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func loadSkills() async {
        loadingSkills = true
        defer { loadingSkills = false }
        do {
            let resp = try await fleet.fetchSkills(serverProfileId: serverProfileId)
            skills = resp.skills
            machineSkills = resp.machine ?? []
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func toggleSkill(_ skill: SkillItemDTO, enabled: Bool) async {
        do {
            let updated = try await fleet.setSkillEnabled(serverProfileId: serverProfileId, skillId: skill.id, on: enabled)
            if let idx = skills.firstIndex(where: { $0.id == skill.id }) { skills[idx] = updated }
            statusBanner = "\(skill.name) 已\(enabled ? "启用" : "停用")"
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func installSkill(_ skill: SkillItemDTO) async {
        do {
            let updated = try await fleet.installSkill(serverProfileId: serverProfileId, skillId: skill.id, on: true)
            if let idx = skills.firstIndex(where: { $0.id == skill.id }) { skills[idx] = updated }
            statusBanner = "已安装 \(skill.name)"
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func deleteSkill(_ skill: SkillItemDTO) async {
        do {
            try await fleet.deleteSkill(serverProfileId: serverProfileId, skillId: skill.id)
            skills.removeAll { $0.id == skill.id }
            statusBanner = "已删除技能 \(skill.name)"
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    // MARK: - MCP Pane

    private var mcpPane: some View {
        VStack(spacing: 0) {
            HStack {
                Text("已配置 MCP 服务（\(mcpServers.count)）")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                Spacer()
                Button("刷新") { Task { await loadMcp() } }
                    .controlSize(.small)
                Button("添加 HTTP/SSE MCP…") {
                    newMcpName = ""
                    newMcpType = "http"
                    newMcpUrl = ""
                    newMcpDesc = ""
                    showAddMcp = true
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
            .padding(10)
            Divider()

            if loadingMcp && mcpServers.isEmpty {
                ProgressView("加载 MCP 服务…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if mcpServers.isEmpty {
                ContentUnavailableView("暂无自定义 MCP", systemImage: "network", description: Text("点击右上角添加远程 HTTP / SSE MCP 服务器"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(mcpServers) { srv in
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(srv.name).font(.callout.weight(.semibold))
                                Text(srv.type.uppercased())
                                    .font(.caption2.monospaced())
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                                if srv.shared == true {
                                    Text("共享").font(.caption2).foregroundStyle(.secondary)
                                }
                            }
                            if let target = srv.url ?? srv.command, !target.isEmpty {
                                Text(target).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                            }
                            if let desc = srv.description, !desc.isEmpty {
                                Text(desc).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Spacer()
                        if srv.mine == true {
                            Button(role: .destructive) {
                                Task { await deleteMcp(srv) }
                            } label: {
                                Image(systemName: "trash")
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                }
            }
        }
    }

    private var addMcpSheet: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("添加远程 MCP 服务器").font(.headline)
            Form {
                TextField("服务名（小写字母/数字/-/_）", text: $newMcpName)
                Picker("协议类型", selection: $newMcpType) {
                    Text("HTTP (Streamable)").tag("http")
                    Text("SSE").tag("sse")
                }
                TextField("服务地址 (https://...)", text: $newMcpUrl)
                TextField("简介（可选）", text: $newMcpDesc)
            }
            .formStyle(.grouped)
            HStack {
                Spacer()
                Button("取消") { showAddMcp = false }
                Button("添加") {
                    Task {
                        do {
                            let created = try await fleet.createMcpServer(
                                serverProfileId: serverProfileId,
                                name: newMcpName.trimmingCharacters(in: .whitespacesAndNewlines),
                                type: newMcpType,
                                url: newMcpUrl.trimmingCharacters(in: .whitespacesAndNewlines),
                                description: newMcpDesc.trimmingCharacters(in: .whitespacesAndNewlines)
                            )
                            mcpServers.append(created)
                            showAddMcp = false
                            statusBanner = "已添加 MCP：\(created.name)"
                        } catch {
                            errorBanner = error.localizedDescription
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(newMcpName.isEmpty || newMcpUrl.isEmpty)
            }
        }
        .padding(16)
        .frame(width: 440, height: 300)
    }

    private func loadMcp() async {
        loadingMcp = true
        defer { loadingMcp = false }
        do {
            let resp = try await fleet.fetchMcpServers(serverProfileId: serverProfileId)
            mcpServers = resp.servers
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func deleteMcp(_ srv: McpServerDTO) async {
        do {
            try await fleet.deleteMcpServer(serverProfileId: serverProfileId, mcpId: srv.id)
            mcpServers.removeAll { $0.id == srv.id }
            statusBanner = "已删除 MCP：\(srv.name)"
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    // MARK: - System Metrics & Upgrade Pane

    private var systemPane: some View {
        Form {
            Section("宿主机实时指标") {
                if let m = sysMetrics {
                    LabeledContent("主机与平台", value: "\(m.hostname) · \(m.platform) (\(m.arch))")
                    LabeledContent("CPU 使用率", value: String(format: "%.1f%%（%d 核）", m.cpu.percent, m.cpu.cores))
                    LabeledContent("系统内存", value: "\(formatBytes(m.memory.usedBytes)) / \(formatBytes(m.memory.totalBytes)) (\(String(format: "%.1f%%", m.memory.percent)))")
                    LabeledContent("服务端进程 RSS", value: "\(formatBytes(m.process.rssBytes)) · 运行 \(Int(m.process.uptimeSec / 60)) 分钟")
                    if let disk = m.disk {
                        LabeledContent("工作区磁盘", value: "\(formatBytes(disk.usedBytes)) / \(formatBytes(disk.totalBytes)) (\(String(format: "%.1f%%", disk.percent)))")
                    }
                } else if loadingSystem {
                    ProgressView("正在采样…").controlSize(.small)
                } else {
                    Text("无权限或服务端暂未返回系统指标").font(.caption).foregroundStyle(.secondary)
                }
            }

            Section("服务端版本与在线升级") {
                if let v = versionInfo {
                    LabeledContent("当前版本", value: "v\(v.version)")
                    if let latest = v.latest {
                        LabeledContent("最新版本", value: "v\(latest)\(v.updateAvailable == true ? "（可升级）" : "（已最新）")")
                    }
                    if let kind = v.installKind {
                        LabeledContent("安装方式", value: kind)
                    }
                    if let reason = v.reason, !reason.isEmpty {
                        Text(reason).font(.caption).foregroundStyle(.secondary)
                    }
                    HStack(spacing: 10) {
                        Button("刷新指标与版本") {
                            Task { await loadSystem(refreshVersion: true) }
                        }
                        if v.canUpgrade == true && v.updateAvailable == true {
                            Button(v.upgrading == true ? "升级中…" : "触发后台升级") {
                                Task { await triggerUpgrade() }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(v.upgrading == true)
                        }
                    }
                } else {
                    Button("检查服务端版本") {
                        Task { await loadSystem(refreshVersion: true) }
                    }
                }
            }
        }
        .formStyle(.grouped)
    }

    private func loadSystem(refreshVersion: Bool) async {
        loadingSystem = true
        defer { loadingSystem = false }
        async let metricsTask = try? fleet.fetchSystemMetrics(serverProfileId: serverProfileId)
        async let versionTask = try? fleet.fetchServerVersion(serverProfileId: serverProfileId, refresh: refreshVersion)
        sysMetrics = await metricsTask
        versionInfo = await versionTask
    }

    private func triggerUpgrade() async {
        do {
            let status = try await fleet.triggerServerUpgrade(serverProfileId: serverProfileId)
            statusBanner = status.upgrading == true ? "已开始后台升级服务端…" : "升级请求已提交"
            await loadSystem(refreshVersion: true)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func formatBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .memory)
    }
}
