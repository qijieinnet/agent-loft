import AppKit
import LoftKit
import SwiftUI

struct AdminCenterSheet: View {
    let serverProfileId: String
    @Bindable var fleet: FleetStore
    enum Tab: String { case skills, mcp, users }
    let section: Tab
    @Environment(\.settingsAnchor) private var anchor
    @Environment(\.openSettingsPage) private var openPage
    @ViewState private var action = PersonalAction()
    @ViewState private var data: SettingValue = .null
    @ViewState private var tool: ToolEditorTarget? = nil
    @ViewState private var oauthTarget: McpOAuthTarget? = nil
    @ViewState private var member: MemberTarget? = nil
    @ViewState private var skillTab = "mine"
    @ViewState private var skillQuery = ""
    @ViewState private var installed: [SettingValue] = []
    @ViewState private var shared: [SettingValue] = []
    @ViewState private var loadedRevision: Int? = nil
    @ViewState private var pendingRefresh = false
    @ViewState private var pendingNotice: String? = nil
    private var context: PersonalContext { PersonalContext(fleet: fleet, server: serverProfileId) }
    private var revision: Int { section == .skills ? fleet.skillsRevisionByServer[serverProfileId] ?? 0 : 0 }
    private var me: String { data["me"].string ?? "" }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            Divider()
            PersonalForm(action: action, load: load) {
                if data != .null {
                    switch section {
                    case .skills: skillList
                    case .mcp: mcpList
                    case .users: usersList
                    }
                }
            }
        }
        .sheet(item: $tool) { target in
            SettingsToolEditor(context: context, target: target, list: data, reload: reloadAfterSave) { server in
                oauthTarget = .init(server: server)
            }
        }
        .sheet(item: $oauthTarget) { target in
            McpOAuthSheet(context: context, server: target.server, onAuthorized: reloadAfterSave)
        }
        .sheet(item: $member) { target in
            if target.devices {
                MemberDevices(context: context, user: target.user, me: me) { action.run(load) }
            } else {
                MemberAccessEditor(context: context, member: target.user, resources: data["resources"],
                                   isMe: target.user.agentID == me, onSave: reloadAfterSave)
            }
        }
        .onChange(of: anchor, initial: true) { _, key in
            if section == .skills { skillTab = key == "shared" ? "shared" : "mine"; skillQuery = "" }
        }
        .task(id: revision) {
            guard section == .skills, loadedRevision != nil else { return }
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            guard revision != loadedRevision else { return }
            refreshSkills()
        }
        .onChange(of: action.busy) { _, busy in
            guard !busy else { return }
            if let notice = pendingNotice {
                pendingNotice = nil
                pendingRefresh = false
                reloadAfterSave(notice)
            } else if pendingRefresh { pendingRefresh = false; refreshSkills() }
        }
    }

    private var toolbar: some View {
        HStack {
            if section == .skills {
                TextField("搜索名称、说明或作者", text: $skillQuery).textFieldStyle(.roundedBorder)
            } else if section == .mcp { Text("MCP 服务（\(data["servers"].array.count)）") }
            else { Text("服务器账号（\(data["users"].array.count)）") }
            Spacer()
            Button("刷新") { action.run(load) }
            Group {
                switch section {
                case .skills:
                    Button("上传…") { pickUpload() }.settingsSection("upload")
                    Button("新建技能") { tool = .init(kind: .skill) }.buttonStyle(.borderedProminent)
                case .mcp:
                    Button("添加 MCP…") { tool = .init(kind: .mcp) }.buttonStyle(.borderedProminent)
                case .users:
                    Button("添加成员…") { member = .init() }.buttonStyle(.borderedProminent)
                }
            }.disabled(data == .null)
        }.padding(12).disabled(action.busy)
    }

    private func refreshSkills() {
        guard !action.busy else { pendingRefresh = true; return }
        guard revision != loadedRevision else { return }
        action.run(load)
    }

    private func reloadAfterSave(_ notice: String) {
        if action.busy { pendingNotice = notice; return }
        action.run {
            action.notice = notice
            try await load()
        }
    }

    private func load() async throws {
        let requested = revision
        let response = try await context.api.settings([section.rawValue])
        try Task.checkCancellation()
        if section == .skills {
            let sorted = response["skills"].array.sorted { $0.agentName.localizedStandardCompare($1.agentName) == .orderedAscending }
            installed = sorted.filter { $0["installed"].bool == true }
            shared = sorted.filter { $0["mine"].bool == false }
            if skillTab == "machine" && response["machine"] == .null { skillTab = "mine" }
            loadedRevision = requested
            if requested != revision { pendingRefresh = true }
        }
        data = response
    }

    private var expertLink: some View {
        Button("选择加载的专家") { openPage("experts") }.buttonStyle(.link)
    }

    // MARK: Skills

    @ViewBuilder private var skillList: some View {
        let machines = data["machine"].array
        Section {
            HStack {
                Text("技能由专家选择加载，共享技能的变量由每人单独填写。")
                    .font(.callout).foregroundStyle(.secondary)
                Spacer()
                expertLink
            }
            Picker("技能来源", selection: $skillTab) {
                Text("我的技能 \(installed.count)").tag("mine")
                Text("共享技能 \(shared.count)").tag("shared")
                if data["machine"] != .null { Text("本机技能 \(machines.count)").tag("machine") }
            }.pickerStyle(.segmented).labelsHidden().settingsSection("shared")
                .onChange(of: skillTab) { skillQuery = "" }
            if skillTab == "machine" {
                Text("服务器原有的技能，只有管理员的会话能用。要共享给别人，请新建或上传技能包再设置共享范围。")
                    .font(.callout).foregroundStyle(.secondary)
            } else if skillTab == "shared" {
                Text("安装前可查看正文和附带文件。作者更新后需确认新版，撤回共享后将无法使用。")
                    .font(.callout).foregroundStyle(.secondary)
            }
        }
        let source = skillTab == "machine" ? machines : skillTab == "shared" ? shared : installed
        let query = skillQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let rows = query.isEmpty ? source : source.filter { row in
            row.agentName.localizedCaseInsensitiveContains(query) || row["description"].string?.localizedCaseInsensitiveContains(query) == true ||
                row["ownerName"].string?.localizedCaseInsensitiveContains(query) == true
        }
        if rows.isEmpty {
            if !query.isEmpty { Text("没有找到匹配的技能") }
            else if skillTab == "shared" { Text("还没有别人共享给你的技能") }
            else if skillTab == "machine" { Text("服务器上暂无本机技能") }
            else { Text("还没有技能。可新建、上传技能包、安装共享技能，或在对话中让智能体把做法存成技能。") }
        } else if skillTab == "machine" {
            ForEach(rows, id: \.agentName) { row in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Button(row.agentName) { tool = .init(kind: .machine, item: row) }.buttonStyle(.link)
                        Spacer()
                        Text(row["agents"].agentStrings.map { AgentSettingsContext.label($0) }.joined(separator: " · ")).font(.caption)
                    }
                    Text(row["dir"].string ?? "").font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                    Text(row["description"].string ?? "").font(.callout)
                }
            }
        } else {
            ForEach(rows, id: \.agentID) { row in skillRow(row) }
        }
    }

    private func skillRow(_ row: SettingValue) -> some View {
        let mine = row["mine"].bool == true
        let installed = row["installed"].bool == true
        let pending = row["updatePending"].bool == true
        let enabled = row["enabled"].bool == true
        let canInstall = row["canInstall"].bool == true
        let count = row["vars"].array.count
        let author = row["ownerName"].string ?? ""
        let detail = ToolEditorTarget(kind: .detail, item: row)
        return VStack(alignment: .leading, spacing: 5) {
            HStack {
                Button(row.agentName) { tool = detail }.buttonStyle(.link).fontWeight(.semibold)
                Spacer()
                if skillTab == "mine" {
                    Toggle("启用 \(row.agentName)", isOn: Binding(get: { enabled }, set: { next in
                        action.save {
                            try await context.api.settings(["skills", row.agentID, "enable"], method: "POST", body: ["on": .bool(next)])
                            action.notice = "\(row.agentName) 已\(next ? "启用" : "停用")"
                            try await load()
                        }
                    })).labelsHidden().toggleStyle(.switch).controlSize(.small)
                } else if installed {
                    Text(enabled ? "已安装" : "已安装 · 已停用").font(.caption).foregroundStyle(.secondary)
                } else if canInstall {
                    Button("安装") { install(row) }.controlSize(.small)
                }
                Menu {
                    Button("查看") { tool = detail }
                    if installed && count > 0 { Button("填写变量…") { tool = .init(kind: .variables, item: row) } }
                    if mine {
                        Button("编辑…") { tool = .init(kind: .skill, item: row) }
                        Button("共享…") { tool = .init(kind: .sharing, item: row) }
                        Button("用文件替换…") { pickUpload(replacing: row) }
                    } else if installed {
                        Button("卸载…", role: .destructive) {
                            action.confirm("卸载「\(row.agentName)」？", "此技能由 \(author) 创建。卸载后不再加载；只要作者仍共享给你，就能重新安装。", "卸载") {
                                try await context.api.settings(["skills", row.agentID, "install"], method: "POST", body: ["on": .bool(false)])
                                action.notice = "已卸载 \(row.agentName)"
                                try await load()
                            }
                        }
                    }
                    if row["canDelete"].bool == true {
                        Button(mine ? "删除…" : "下架…", role: .destructive) {
                            let label = mine ? "删除" : "下架"
                            let count = row["installs"].int ?? 0
                            let impact = mine ? (count > 0 ? "安装它的 \(count) 人也将无法使用。" : "") : "作者和所有安装者都将无法再用。"
                            action.confirm("\(label)技能「\(row.agentName)」？", "删除后无法恢复。" + impact, label) {
                                try await context.api.settings(["skills", row.agentID], method: "DELETE")
                                action.notice = "已\(label)技能 \(row.agentName)"
                                try await load()
                            }
                        }
                    }
                } label: { Image(systemName: "ellipsis") }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("管理 \(row.agentName)")
            }
            Text(skillMetadata(row)).font(.caption).foregroundStyle(.secondary)
            Text(row["description"].string ?? "").font(.callout).lineLimit(3)
            if pending {
                Button("作者已更新，查看并确认后才会继续加载") { tool = detail }.buttonStyle(.link)
            } else if installed, let attention = row.skillAttention(data["vars"]) {
                Button(attention) { tool = .init(kind: .variables, item: row) }.buttonStyle(.link)
            }
        }
    }

    private func skillMetadata(_ row: SettingValue) -> String {
        let mine = row["mine"].bool == true
        var parts = [mine ? "我创建的" : (row["ownerName"].string ?? "") + " 创建"]
        parts.append(!mine && row["canInstall"].bool != true ? "分享给了别人（管理员可查看、下架）" : row.skillVisibility)
        if let count = row["installs"].int, count > 0 { parts.append("\(count) 人安装") }
        if row["source"].string == "agent" { parts.append("智能体生成") }
        if !row["vars"].array.isEmpty { parts.append("\(row["vars"].array.count) 个变量") }
        return parts.joined(separator: " · ")
    }

    private func install(_ row: SettingValue) {
        action.save {
            let next = try await context.api.settings(["skills", row.agentID, "install"], method: "POST", body: ["on": .bool(true)])
            action.notice = "已安装 \(next.agentName)"
            try await load()
            if next.skillAttention(data["vars"]) != nil { tool = .init(kind: .variables, item: next) }
        }
    }

    private func pickUpload(replacing target: SettingValue? = nil) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = target == nil ? "上传" : "选择"
        panel.message = "请选择 .zip、.skill、SKILL.md 或技能文件夹（不含隐藏文件）。SKILL.md 开头要有 name 和 description；可在 agent-loft.json 声明 vars。"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        if let target {
            action.confirm("用文件替换「\(target.agentName)」？", "将用 \(url.lastPathComponent) 覆盖技能正文和附带文件，名称不变。已安装的用户需要确认新版。", "替换") {
                let upload = try await SkillUpload.read(url)
                try await context.api.settings(["skills", target.agentID], method: "PATCH", body: ["upload": upload])
                action.notice = "已替换 \(target.agentName)"
                try await load()
            }
        } else {
            action.save {
                let upload = try await SkillUpload.read(url)
                let result = try await context.api.settings(["skills"], method: "POST", body: ["upload": upload, "visibility": .string("private")])
                action.notice = "已导入 \(result.agentName)，请确认说明和变量"
                skillTab = "mine"; skillQuery = ""
                tool = .init(kind: .skill, item: result)
                try await load()
            }
        }
    }

    // MARK: MCP

    @ViewBuilder private var mcpList: some View {
        Section {
            Text("远程 MCP 支持 OAuth 登录与共享（密钥和 OAuth 各自独立）。其他用户调用共享工具时必须确认。")
                .font(.callout).foregroundStyle(.secondary)
            if data["stdio"].bool != true { Text("本机进程仅管理员可添加。") }
            expertLink
        }
        let servers = data["servers"].array
        if servers.isEmpty { Text("还没有 MCP。点击「添加 MCP」接入远程 OAuth MCP（如 Notion）或本机进程。") }
        ForEach(servers, id: \.agentID) { server in mcpRow(server) }
    }

    private func mcpRow(_ server: SettingValue) -> some View {
        let mine = server["mine"].bool == true
        let type = server["type"].string ?? ""
        let process = type == "stdio"
        let secrets = server[process ? "env" : "headers"].array.filter { $0["secret"].bool == true }
        let oauth = server["oauth"]
        let oauthOn = oauth["enabled"].bool == true
        let oauthStatus = oauth["status"].string ?? "disconnected"
        let oauthAuthed = oauthOn && oauthStatus == "authorized"
        let used = server["usedBy"].agentStrings.joined(separator: "、")
        let address = process ? ([server["command"].string ?? ""] + server["args"].agentStrings).joined(separator: " ") : server["url"].string ?? ""
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(server.agentName).fontWeight(.semibold)
                McpOAuthPill(oauth: oauth)
                Text(process ? "本机进程" : type.uppercased()).font(.caption.monospaced()).foregroundStyle(.secondary)
                if !mine { Text("\(server["ownerName"].string ?? "") 共享").font(.caption).foregroundStyle(.secondary) }
                else if server["shared"].bool == true { Text("已共享").font(.caption).foregroundStyle(.secondary) }
                Spacer()
                if oauthOn && !oauthAuthed {
                    Button(oauthStatus == "expired" || oauthStatus == "error" ? "重新授权" : "登录授权") {
                        oauthTarget = .init(server: server)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
                if oauthOn && (oauthAuthed || oauthStatus == "expired" || oauthStatus == "error") {
                    Menu("OAuth") {
                        Button("重新授权…") { oauthTarget = .init(server: server) }
                        Divider()
                        Button("断开授权…", role: .destructive) {
                            action.confirm("断开「\(server.agentName)」的 OAuth 授权？", "将清除你保存的访问令牌，重新授权前该 MCP 无法调用。", "断开授权") {
                                try await context.api.settings(["mcp", server.agentID, "oauth"], method: "DELETE")
                                action.notice = "已断开 OAuth 授权：\(server.agentName)"
                                try await load()
                            }
                        }
                    }.fixedSize().controlSize(.small)
                }
                if mine || !secrets.isEmpty {
                    Button(mine ? "编辑…" : "填写我的密钥…") { tool = .init(kind: .mcp, item: server) }.controlSize(.small)
                } else if !oauthOn { Text("无需填写密钥").font(.caption).foregroundStyle(.secondary) }
                if mine {
                    Button(role: .destructive) {
                        action.confirm("删除 MCP「\(server.agentName)」？", used.isEmpty ? "删除后无法恢复。" : "\(used) 正在使用它，删除后这些专家将失去此服务提供的工具。", "删除") {
                            try await context.api.settings(["mcp", server.agentID], method: "DELETE")
                            action.notice = "已删除 MCP：\(server.agentName)"
                            try await load()
                        }
                    } label: { Image(systemName: "trash") }.buttonStyle(.borderless).accessibilityLabel("删除 \(server.agentName)")
                }
            }
            Text(address).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
            if let description = server["description"].string, !description.isEmpty { Text(description).font(.callout) }
            Text((!mine || server["ask"].bool == true ? "调用前询问 · " : "") + (used.isEmpty ? "未分配专家" : used + " 在用"))
                .font(.caption).foregroundStyle(.secondary)
            if server["runnable"].bool == false { Text("已停用：本机进程只有管理员能管理，请新建 HTTP 服务或删除。").foregroundStyle(.orange) }
            if !mine && secrets.contains(where: { $0["set"].bool != true }) { Text("尚有密钥未填写").foregroundStyle(.orange) }
            if oauthOn && !oauthAuthed, let err = oauth["lastError"].string, !err.isEmpty { Text(err).font(.caption).foregroundStyle(.orange) }
        }
    }

    // MARK: Members

    @ViewBuilder private var usersList: some View {
        Section {
            Text("每个人只看得到自己的对话、授权和通知。管理员能改所有设置，还能看到飞书机器人的对话。")
            Label("仅给信任的人开通账号。所有智能体共用服务器系统用户和模型订阅，成员可能通过智能体读取他人的对话和配置密钥。", systemImage: "exclamationmark.triangle")
                .foregroundStyle(.orange)
            HStack {
                Button("终端与桌面总开关") { openPage("remote") }
                Button("设备控制总开关") { openPage("device-control") }
            }.buttonStyle(.link)
        }.font(.callout)
        ForEach(data["users"].array, id: \.agentID) { user in memberRow(user) }
    }

    private func memberRow(_ user: SettingValue) -> some View {
        let isMe = user.agentID == me
        let admin = user["role"].string == "admin"
        let disabled = user["disabled"].bool == true
        let name = user.agentName
        let path = ["users", user.agentID]
        let linked = user["feishuLinks"].int ?? 0
        return VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text(name).fontWeight(.semibold)
                Text(admin ? "管理员" : "成员").font(.caption)
                if isMe { Text("当前账号").font(.caption).foregroundStyle(.green) }
                if disabled { Text("已停用").font(.caption).foregroundStyle(.red) }
                Spacer()
                if !isMe { Button(admin ? "身份与密码…" : "使用权限…") { member = .init(user: user) }.controlSize(.small) }
                Menu("管理") {
                    Button("登录设备…") { member = .init(user: user, devices: true) }
                    Button(isMe ? "重置密码…" : "修改身份、权限或密码…") { member = .init(user: user) }
                    if !isMe {
                        if disabled {
                            Button("启用账号") { action.save { try await setDisabled(false, path: path) } }
                        } else {
                            Button("停用账号…", role: .destructive) {
                                action.confirm("停用「\(name)」？", "设备会立刻下线，之后无法登录。对话和记忆保留，浏览器控制会话和配置将被清除。随时可以再启用。", "停用") {
                                    try await setDisabled(true, path: path)
                                }
                            }
                        }
                    }
                    Divider()
                    if linked > 0 {
                        Button("解除飞书绑定…", role: .destructive) {
                            action.confirm("解除「\(name)」的飞书绑定？", "将解绑 \(linked) 个飞书账号，和机器人的私聊交还管理员。", "解除绑定") {
                                try await remove(path + ["feishu"], notice: "已解除飞书绑定")
                            }
                        }
                    }
                    Button("清空记忆…", role: .destructive) {
                        action.confirm("清空「\(name)」的记忆？", "「关于我」和所有记住的事都会删除，不能恢复。管理员看不到记忆内容，只能清空。", "清空") {
                            try await remove(path + ["memory"], notice: "已清空记忆")
                        }
                    }
                    if !isMe {
                        Button("删除用户…", role: .destructive) {
                            action.confirm("删除用户「\(name)」？", "设备会下线，私人记忆、Bot 私聊和个人归档会删除。共用 Bot 优先交给最早加入的可用成员，只有停用成员时交给其中最早加入者；无其他成员的 Bot 会删除。工作台对话归管理员。", "删除") {
                                try await remove(path, notice: "已删除用户 \(name)")
                            }
                        }
                    }
                }.fixedSize().controlSize(.small)
            }
            Text("创建于 \(user["createdAt"].personalDate) · \(user["devices"].int ?? 0) 台设备已登录 · 飞书绑定 \(linked)")
                .font(.caption).foregroundStyle(.secondary)
            if !admin {
                let access = MemberDraft.capabilities.compactMap { key, title in
                    user[key].bool == true && (key != "gitRemote" || user["files"].bool == true) ? title : nil
                }
                if !access.isEmpty { Text(access.joined(separator: " · ")).font(.caption) }
            }
        }
    }

    private func setDisabled(_ disabled: Bool, path: [String]) async throws {
        try await context.api.settings(path, method: "PATCH", body: ["disabled": .bool(disabled)])
        action.notice = disabled ? "已停用" : "已启用"
        try await load()
    }

    private func remove(_ path: [String], notice: String) async throws {
        try await context.api.settings(path, method: "DELETE")
        action.notice = notice
        try await load()
    }
}
