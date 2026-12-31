import AppKit
import LoftKit
import SwiftUI

struct AdminCenterSheet: View {
    let serverProfileId: String
    var initialBotId: String? = nil
    @Bindable var fleet: FleetStore
    enum Tab { case bots, skills, mcp, users, system }
    var section: Tab = .bots
    @ViewState private var confirmUpgrade = false
    @ViewState private var removingUser: UserAccountDTO? = nil
    @ViewState private var selectedUser: UserAccountDTO? = nil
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
    @ViewState private var tool: ToolEditorTarget? = nil
    @ViewState private var deleteTarget: ToolEditorTarget? = nil

    // System & upgrade state
    @ViewState private var sysMetrics: SystemMetricsDTO? = nil
    @ViewState private var versionInfo: ServerVersionInfoDTO? = nil
    @ViewState private var loadingSystem: Bool = false

    // Users & password state
    @ViewState private var users: [UserAccountDTO] = []
    @ViewState private var currentUserId: String? = nil
    @ViewState private var loadingUsers: Bool = false
    @ViewState private var showAddUser: Bool = false
    @ViewState private var newUserName: String = ""
    @ViewState private var newUserPassword: String = ""
    @ViewState private var newUserRole: String = "member"

    private var serverBots: [BotSummary] {
        fleet.botsByServer[serverProfileId] ?? []
    }

    private var serverAgents: [AgentDescriptor] {
        (fleet.agentsByServer[serverProfileId] ?? []).filter(\.enabled)
    }

    var body: some View {
        VStack(spacing: 0) {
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

            switch section {
            case .bots:
                botsPane
            case .skills:
                skillsPane
            case .mcp:
                mcpPane
            case .users:
                usersPane
            case .system:
                systemPane
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .alert("升级并重启服务端？", isPresented: $confirmUpgrade) {
            Button("取消", role: .cancel) {}
            Button("升级", role: .destructive) { Task { await triggerUpgrade() } }
        } message: { Text("服务器「\(fleet.profiles.first { $0.id == serverProfileId }?.name ?? serverProfileId)」的所有连接将短暂中断。") }
        .alert("移除成员「\(removingUser?.name ?? "")」？", isPresented: Binding(get: { removingUser != nil }, set: { if !$0 { removingUser = nil } }), presenting: removingUser) { user in
            Button("取消", role: .cancel) {}
            Button("移除", role: .destructive) { Task { await removeUser(user) } }
        }
        .sheet(item: $selectedUser) { user in
            MemberAccessEditor(fleet: fleet, server: serverProfileId, member: user) { Task { await loadUsers() } }
        }
        .task(id: section) {
            errorBanner = nil
            statusBanner = nil
            switch section {
            case .bots:
                if selectedBotId == nil, let first = serverBots.first(where: { $0.id == initialBotId }) ?? serverBots.first {
                    selectBot(first)
                }
            case .skills:
                await loadSkills()
            case .mcp:
                await loadMcp()
            case .users:
                await loadUsers()
            case .system:
                await loadSystem(refreshVersion: false)
            }
        }
        .sheet(item: $tool) { item in
            SettingsToolEditor(fleet: fleet, server: serverProfileId, target: item) {
                Task { if section == .mcp { await loadMcp() } else { await loadSkills() } }
            }
        }
        .alert("确认删除？", isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }), presenting: deleteTarget) { target in
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) {
                if target.kind == .skill, let skill = skills.first(where: { $0.id == target.existing }) {
                    Task { await deleteSkill(skill) }
                } else if target.kind == .mcp, let service = mcpServers.first(where: { $0.id == target.existing }) {
                    Task { await deleteMcp(service) }
                }
            }
        } message: { target in
            Text("删除后，使用它的专家将无法再调用「" + (target.kind == .skill ? skills.first { $0.id == target.existing }?.name ?? "技能" : mcpServers.first { $0.id == target.existing }?.name ?? "MCP") + "」。")
        }
        .sheet(isPresented: $showAddUser) {
            addUserSheet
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
        botEngine = bot.engine ?? bot.agent ?? serverAgents.first?.id ?? "claude"
        botCwd = bot.cwd ?? ""
        botSoul = bot.soul ?? ""
    }

    private func saveSelectedBot(id: String) async {
        savingBot = true
        errorBanner = nil
        statusBanner = nil
        defer { savingBot = false }
        do {
            let original = serverBots.first { $0.id == id }
            let trimmedSoul = botSoul.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedCwd = botCwd.trimmingCharacters(in: .whitespacesAndNewlines)
            _ = try await fleet.updateBot(
                serverProfileId: serverProfileId,
                botId: id,
                name: botName.trimmingCharacters(in: .whitespacesAndNewlines),
                description: botDesc.trimmingCharacters(in: .whitespacesAndNewlines),
                soul: trimmedSoul.isEmpty ? nil : trimmedSoul,
                engine: botEngine.isEmpty || botEngine == (original?.engine ?? original?.agent) ? nil : botEngine,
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
                Button("上传…") { importSkill() }
                Button("新建技能") { tool = .init(kind: .skill) }.buttonStyle(.borderedProminent)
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
                                Menu {
                                    Button(skill.mine == true ? "编辑技能" : "查看技能") { tool = .init(kind: .skill, existing: skill.id) }
                                    if skill.installed == true {
                                        Button("填写变量…") { tool = .init(kind: .variables, existing: skill.id) }
                                        if skill.mine != true {
                                            Button("卸载") { Task { await changeInstallation(skill, update: false) } }
                                        }
                                    }
                                    if skill.updatePending == true {
                                        Button("接受更新") { Task { await changeInstallation(skill, update: true) } }
                                    }
                                    if skill.canDelete == true {
                                        Button("删除", role: .destructive) { deleteTarget = .init(kind: .skill, existing: skill.id) }
                                    }
                                } label: { Image(systemName: "ellipsis") }
                                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                            }
                        }
                    }

                    if !machineSkills.isEmpty {
                        Section("宿主机本地技能（只读 · \(machineSkills.count)）") {
                            ForEach(machineSkills) { m in
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack {
                                        Button(m.name) { tool = .init(kind: .machine, existing: m.name) }.buttonStyle(.link)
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

    private func importSkill() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Task {
            do {
                let data = try await SettingsToolEditor.upload(url)
                try await fleet.sessionClient(serverProfileId).settings(["skills"], method: "POST",
                        body: ["upload": data, "visibility": .string("private")])
                await loadSkills()
            } catch { errorBanner = error.localizedDescription }
        }
    }

    private func changeInstallation(_ item: SkillItemDTO, update: Bool) async {
        do {
            let client = try fleet.sessionClient(serverProfileId)
            if update { try await client.settings(["skills", item.id, "accept"], method: "POST", body: [:]) }
            else { _ = try await client.installSkill(id: item.id, on: false) }
            await loadSkills()
        } catch { errorBanner = error.localizedDescription }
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
                Button("添加 MCP…") { tool = .init(kind: .mcp) }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
            .padding(10)
            Divider()

            if loadingMcp && mcpServers.isEmpty {
                ProgressView("加载 MCP 服务…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if mcpServers.isEmpty {
                ContentUnavailableView("暂无自定义 MCP", systemImage: "network")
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
                                    .background(Capsule().fill(SidebarPalette.text.opacity(0.14)))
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
                        Button(srv.mine == true ? "编辑" : "我的密钥") { tool = .init(kind: .mcp, existing: srv.id) }
                        if srv.mine == true {
                            Button(role: .destructive) {
                                deleteTarget = .init(kind: .mcp, existing: srv.id)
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

    // MARK: - Users & Password Pane

    private var usersPane: some View {
        VStack(spacing: 0) {
            HStack {
                Text("服务器账号与权限（\(users.count)）")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                Spacer()
                Button("刷新") { Task { await loadUsers() } }
                    .controlSize(.small)
                Button("添加成员…") {
                    newUserName = ""
                    newUserPassword = ""
                    newUserRole = "member"
                    showAddUser = true
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
            .padding(10)
            Divider()

            Form {
                if loadingUsers && users.isEmpty {
                    ProgressView("加载用户列表…").controlSize(.small)
                } else if !users.isEmpty {
                    Section("成员列表（管理员可见）") {
                        ForEach(users) { user in
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(user.name).font(.callout.weight(.semibold))
                                        Text(user.role == "admin" ? "管理员" : "成员")
                                            .font(.caption2)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(Capsule().fill(user.role == "admin" ? SidebarPalette.text.opacity(0.16) : Color.secondary.opacity(0.14)))
                                        if user.id == currentUserId {
                                            Text("当前账号").font(.caption2).foregroundStyle(.green)
                                        }
                                        if user.disabled == true {
                                            Text("已停用").font(.caption2).foregroundStyle(.red)
                                        }
                                    }
                                    Text("设备 \(user.devices ?? 0) · 飞书绑定 \(user.feishuLinks ?? 0)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                if user.id != currentUserId {
                                    Button("权限") { selectedUser = user }.controlSize(.small)
                                    Button(user.disabled == true ? "启用" : "停用") {
                                        Task { await toggleUserDisabled(user) }
                                    }
                                    .controlSize(.small)
                                    Button(role: .destructive) {
                                        removingUser = user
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
            .formStyle(.grouped)
        }
    }

    private var addUserSheet: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("添加服务器成员").font(.headline)
            Form {
                TextField("用户名", text: $newUserName)
                SecureField("初始密码", text: $newUserPassword)
                Picker("角色", selection: $newUserRole) {
                    Text("成员").tag("member")
                    Text("管理员").tag("admin")
                }
            }
            .formStyle(.grouped)
            HStack {
                Spacer()
                Button("取消") { showAddUser = false }
                Button("创建") {
                    Task {
                        do {
                            let created = try await fleet.createUser(
                                serverProfileId: serverProfileId,
                                name: newUserName.trimmingCharacters(in: .whitespacesAndNewlines),
                                password: newUserPassword,
                                role: newUserRole
                            )
                            users.append(created)
                            showAddUser = false
                            statusBanner = "已创建用户：\(created.name)"
                        } catch {
                            errorBanner = error.localizedDescription
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(newUserName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || newUserPassword.isEmpty)
            }
        }
        .padding(16)
        .frame(width: 400, height: 260)
    }

    private func loadUsers() async {
        loadingUsers = true
        defer { loadingUsers = false }
        do {
            let resp = try await fleet.fetchUsers(serverProfileId: serverProfileId)
            users = resp.users
            currentUserId = resp.me
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func toggleUserDisabled(_ user: UserAccountDTO) async {
        do {
            let updated = try await fleet.updateUser(serverProfileId: serverProfileId, userId: user.id, disabled: !(user.disabled ?? false))
            if let idx = users.firstIndex(where: { $0.id == user.id }) { users[idx] = updated }
            statusBanner = "\(user.name) 已\(updated.disabled == true ? "停用" : "启用")"
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    private func removeUser(_ user: UserAccountDTO) async {
        do {
            try await fleet.deleteUser(serverProfileId: serverProfileId, userId: user.id)
            users.removeAll { $0.id == user.id }
            statusBanner = "已删除用户：\(user.name)"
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
                                confirmUpgrade = true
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
