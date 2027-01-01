import AppKit
import LoftKit
import SwiftUI

struct AdminEditBar: View {
    @Environment(\.dismiss) private var dismiss
    let label: String
    let dirty: Bool
    let busy: Bool
    let error: String?
    let disabled: Bool
    let save: () -> Void
    @ViewState private var discarding = false

    var body: some View {
        Divider()
        HStack {
            Button("取消") { if dirty { discarding = true } else { dismiss() } }.keyboardShortcut(.cancelAction)
            if let error { Text(error).foregroundStyle(.red).font(.callout).textSelection(.enabled) }
            Spacer()
            if busy { ProgressView().controlSize(.small) }
            Button(label, action: save).keyboardShortcut(.defaultAction).disabled(disabled)
        }.padding(14).disabled(busy)
        .alert("放弃未保存的修改？", isPresented: $discarding) {
            Button("继续编辑", role: .cancel) {}
            Button("放弃修改", role: .destructive) { dismiss() }
        }
        .interactiveDismissDisabled(dirty || busy)
        .preference(key: SettingsDirty.self, value: dirty)
        .settingsSaving(busy)
    }
}

struct SettingsToolEditor: View {
    @Environment(\.dismiss) private var dismiss
    let context: PersonalContext
    let target: ToolEditorTarget
    let list: SettingValue
    let reload: (String) -> Void
    var onOAuthStart: ((SettingValue) -> Void)? = nil
    @ViewState private var mode: ToolEditorTarget.Kind? = nil
    @ViewState private var item: SettingValue = .null
    @ViewState private var error: String? = nil
    @ViewState private var busy = false
    @ViewState private var retry = 0

    var body: some View {
        VStack(spacing: 0) {
            if let mode, mode != .detail && mode != .machine {
                ToolEditForm(context: context, kind: mode, item: item, list: list, reload: reload, onOAuthStart: onOAuthStart)
            } else {
                VStack(spacing: 0) {
                    if mode == .detail {
                        SkillDetail(context: context, item: item, values: list["vars"]) { mode = .variables }
                    } else if mode == .machine {
                        Form {
                            Section(item.agentName) {
                                Text(item["dir"].string ?? "").font(.caption.monospaced()).foregroundStyle(.secondary)
                                Text(verbatim: item["skillMd"].string ?? "").font(.body.monospaced())
                            }
                        }.formStyle(.grouped).textSelection(.enabled)
                    } else if let error {
                        ContentUnavailableView {
                            Label("读取技能失败", systemImage: "exclamationmark.triangle")
                        } description: { Text(error) } actions: { Button("重试") { retry += 1 } }
                    } else { ProgressView("正在读取技能…").frame(maxHeight: .infinity) }
                    Divider()
                    HStack {
                        Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction)
                        if busy { ProgressView().controlSize(.small) }
                        if let error, mode != nil { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                        Spacer()
                        if mode == .detail {
                            if item["mine"].bool == true {
                                Button("共享…") { mode = .sharing }
                                Button("编辑…") { mode = .skill }
                            } else if item["updatePending"].bool == true {
                                Button("确认使用新版") { Task { await install(accept: true) } }.buttonStyle(.borderedProminent)
                            } else if item["installed"].bool != true && item["canInstall"].bool == true {
                                Button("安装") { Task { await install(accept: false) } }.buttonStyle(.borderedProminent)
                            }
                        }
                    }.padding(14)
                }.disabled(busy).interactiveDismissDisabled(busy).settingsSaving(busy)
            }
        }.frame(width: 610, height: 535)
        .task(id: retry) {
            error = nil
            do {
                let row = target.item
                switch target.kind {
                case .machine:
                    item = try await context.api.settings(["skills", "machine"], query: [.init(name: "name", value: row.agentName)])
                case .mcp, .variables: item = row
                case .skill, .detail, .sharing:
                    if row != .null {
                        item = try await context.api.settings(["skills", row.agentID])
                        if target.kind != .detail && item["mine"].bool != true { throw LoftAPIError.conflict("只有作者能编辑此技能") }
                    }
                }
                mode = target.kind
            } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
    }

    private func install(accept: Bool) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let next = try await context.api.settings(["skills", item.agentID, accept ? "accept" : "install"], method: "POST",
                                                      body: accept ? [:] : ["on": .bool(true)])
            reload(accept ? "已确认，新消息起加载新版" : "已安装 \(next.agentName)")
            if next.skillAttention(list["vars"]) != nil { item = next; mode = .variables }
            else { dismiss() }
        } catch { self.error = error.localizedDescription }
    }
}

private struct SkillDetail: View {
    let context: PersonalContext
    let item: SettingValue
    let values: SettingValue
    let variables: () -> Void
    @ViewState private var path: String? = nil
    @ViewState private var preview: String? = nil
    @ViewState private var error: String? = nil

    var body: some View {
        Form {
            Section(item.agentName) {
                let author = item["mine"].bool == true ? "我创建的" : (item["ownerName"].string ?? "") + " 创建"
                Text("\(author) · \(item.skillVisibility) · 更新于 \(item["updatedAt"].personalDate)").font(.caption).foregroundStyle(.secondary)
                if item["updatePending"].bool == true {
                    Text("作者已更新技能。请检查说明、正文、变量和附带文件，确认之前会话不会加载此技能。")
                        .foregroundStyle(.orange)
                }
                Text(item["description"].string ?? "")
            }
            if !item["vars"].array.isEmpty {
                Section("变量") {
                    ForEach(item["vars"].array, id: \.agentName) { field in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(field.agentName).monospaced()
                                if field["required"].bool == true { Text("必填") }
                                if values[field.agentName]["set"].bool == true { Text("已填").foregroundStyle(.green) }
                            }
                            if field["secret"].bool == true {
                                let hosts = field["hosts"].agentStrings
                                Text(hosts.isEmpty ? "密钥" : "受保护：只发往 " + hosts.joined(separator: "、")).font(.caption)
                            }
                            if let note = field["description"].string, !note.isEmpty { Text(note).foregroundStyle(.secondary) }
                        }
                    }
                    if item["installed"].bool == true { Button("填写变量…", action: variables) }
                }
            }
            Section("SKILL.md") {
                MarkdownBlocksView(text: item["body"].string ?? "", approvalFontSize: 13)
            }
            let files = item["files"].array
            if !files.isEmpty {
                Section("附带文件（\(files.count)）") {
                    ForEach(files, id: \.skillPath) { file in
                        Button {
                            preview = nil; error = nil; path = path == file.skillPath ? nil : file.skillPath
                        } label: {
                            HStack {
                                Text(file.skillPath).monospaced()
                                Spacer()
                                Text(ByteCountFormatter.string(fromByteCount: Int64(file["size"].int ?? 0), countStyle: .file))
                            }
                        }.buttonStyle(.link)
                        if path == file.skillPath {
                            if let preview { Text(verbatim: preview).font(.callout.monospaced()) }
                            else if let error { Text(error).foregroundStyle(.red) }
                            else { ProgressView().controlSize(.small) }
                        }
                    }
                }
            }
        }.formStyle(.grouped).textSelection(.enabled)
        .task(id: path) {
            guard let path else { return }
            do {
                let response = try await context.api.settings(["skills", item.agentID, "file"], query: [.init(name: "path", value: path)])
                try Task.checkCancellation()
                preview = response["text"].string ?? "二进制文件，不预览"
            } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
    }
}

private extension SettingValue {
    var skillPath: String { self["path"].string ?? "" }
}

private struct ToolEditForm: View {
    @Environment(\.dismiss) private var dismiss
    let context: PersonalContext
    let kind: ToolEditorTarget.Kind
    let item: SettingValue
    let list: SettingValue
    let reload: (String) -> Void
    let onOAuthStart: ((SettingValue) -> Void)?
    @ViewState private var draft: ToolDraft
    @ViewState private var original: ToolDraft
    @ViewState private var saving = false
    @ViewState private var error: String? = nil
    @ViewState private var confirm = false
    @ViewState private var oauthAdvancedExpanded: Bool
    @ViewState private var extraHeadersExpanded: Bool
    private var creating: Bool { item == .null }
    private var skill: Bool { kind == .skill }
    private var values: Bool { kind == .variables || (kind == .mcp && item["mine"].bool == false) }
    private var canStdio: Bool { list["stdio"].bool == true }
    private var blocked: Bool { kind == .mcp && !values && draft.process && !canStdio }

    init(context: PersonalContext, kind: ToolEditorTarget.Kind, item: SettingValue, list: SettingValue, reload: @escaping (String) -> Void, onOAuthStart: ((SettingValue) -> Void)? = nil) {
        self.context = context
        self.kind = kind
        self.item = item
        self.list = list
        self.reload = reload
        self.onOAuthStart = onOAuthStart
        let initial = ToolDraft(kind: kind, item: item, list: list)
        _draft = ViewState(wrappedValue: initial)
        _original = ViewState(wrappedValue: initial)
        let hasAdv = !(initial.fields["oauthClientId"]?.string ?? "").isEmpty || !(initial.fields["oauthScope"]?.string ?? "").isEmpty
        _oauthAdvancedExpanded = ViewState(wrappedValue: hasAdv)
        _extraHeadersExpanded = ViewState(wrappedValue: !initial.pairs.isEmpty)
    }

    var body: some View {
        let dirty = draft != original
        VStack(spacing: 0) {
            Form {
                if values { variableValues }
                else if kind == .sharing { visibility }
                else {
                    Section(creating ? (skill ? "新建技能" : "添加 MCP") : "编辑 \(item.agentName)") {
                        TextField("名称", text: $draft.fields.agentText("name"), prompt: Text(skill ? "例如 weather-report" : "例如 akshare")).disabled(!creating)
                        TextField("说明", text: $draft.fields.agentText("description"), axis: .vertical).lineLimit(2...4)
                        Text(skill ? "名称全站唯一，创建后不能修改。说明用于判断何时使用此技能。" : "创建后名称和类型不能修改。工具名为 mcp__名字__工具名。")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    if skill { skillEditor } else { mcpEditor }
                    pairEditor(skill || !draft.process ? $draft.pairs : $draft.environment)
                }
            }.formStyle(.grouped).disabled(saving || blocked)
            if blocked { Text("只有管理员能修改本机进程，请新建 HTTP 服务或删除此项。").foregroundStyle(.orange) }
            AdminEditBar(label: creating ? (skill ? "创建" : (draft.oauthEnabled ? "添加并登录" : "添加")) : "保存", dirty: dirty,
                         busy: saving, error: error, disabled: blocked || !dirty) {
                if confirmation != nil { confirm = true } else { Task { await save() } }
            }
        }
        .alert("确认保存修改？", isPresented: $confirm) {
            Button("取消", role: .cancel) {}
            Button("确认保存", role: .destructive) { Task { await save() } }
        } message: { Text(confirmation ?? "") }
        .onChange(of: draft) { error = nil }
    }

    private var confirmation: String? {
        if values {
            let removed = draft.pairs.filter { $0.change == .null }.map(\.name)
            if !removed.isEmpty { return "将清除 \(removed.joined(separator: "、"))。" + (kind == .variables ? "所有使用同名变量的技能都会受影响。" : "") }
        } else if kind == .mcp {
            if original.shared && !draft.shared { return "取消共享将删除其他人填写的密钥，其他专家将无法再使用这个服务。" }
            if !original.shared && draft.shared { return "所有账号都将看到命令、地址、参数及普通变量和请求头。请先将敏感项标成密钥。" }
        } else if !creating && (draft.fields["visibility"] != original.fields["visibility"] || draft.fields["sharedWith"] != original.fields["sharedWith"]) {
            return "新的共享范围内可以查看并安装技能正文和所有附带文件，范围外的用户将无法再用。"
        }
        return nil
    }

    @ViewBuilder private var skillEditor: some View {
        visibility
        Section("正文（SKILL.md）") {
            TextEditor(text: $draft.fields.agentText("body")).font(.body.monospaced()).frame(minHeight: 175)
            if !item["files"].array.isEmpty {
                Text("另有 \(item["files"].array.count) 个附带文件。如需更改，请用「用文件替换」上传完整技能包。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private var visibility: some View {
        let users = list["users"].array
        let missing = item["sharedWith"].agentStrings.filter { id in !users.contains { $0.agentID == id } }
        return Section(kind == .sharing ? "共享 \(item.agentName)" : "共享范围") {
            Picker("可见性", selection: $draft.fields.agentText("visibility", "private")) {
                Text("仅自己可见").tag("private"); Text("指定用户").tag("users"); Text("所有人可见").tag("all")
            }
            if draft.fields["visibility"] == .string("users") {
                if users.isEmpty && missing.isEmpty { Text("暂无其他用户，请先添加用户或选择所有人可见。") }
                ForEach(users, id: \.agentID) { user in Toggle(user.agentName, isOn: $draft.fields.agentContains("sharedWith", user.agentID)) }
                ForEach(missing, id: \.self) { id in Toggle("\(id)（当前不可登录）", isOn: $draft.fields.agentContains("sharedWith", id)) }
            }
            Text("共享正文和附带文件，变量与密钥由每人单独填写。缩小范围后，不在范围内的用户无法再使用。")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private var mcpEditor: some View {
        Section("连接与认证") {
            Picker("类型", selection: $draft.fields.agentText("type", "http")) {
                if canStdio || draft.process { Text("本机进程（stdio）").tag("stdio") }
                Text("HTTP").tag("http"); Text("SSE").tag("sse")
            }.disabled(!creating)
            if draft.process {
                TextField("命令", text: $draft.fields.agentText("command"), prompt: Text("例如 npx、python"))
                Text("参数（每行一个）")
                TextEditor(text: $draft.fields.agentText("arguments")).font(.body.monospaced()).frame(minHeight: 65)
            } else {
                TextField("地址", text: $draft.fields.agentText("url"), prompt: Text("https://mcp.notion.com/mcp"))
                Picker("认证方式", selection: $draft.fields.agentFlag("oauthEnabled")) {
                    Text("请求头 / 无认证").tag(false)
                    Text("OAuth 登录").tag(true)
                }.pickerStyle(.segmented)
                if draft.oauthEnabled {
                    if !creating && item["oauth"]["enabled"].bool == true {
                        HStack {
                            McpOAuthPill(oauth: item["oauth"])
                            if let issuer = item["oauth"]["issuer"].string, !issuer.isEmpty {
                                Text(issuer).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer()
                            if let onOAuthStart {
                                Button(item["oauth"]["status"].string == "authorized" ? "重新授权…" : "登录授权…") {
                                    let target = item
                                    dismiss()
                                    onOAuthStart(target)
                                }.controlSize(.small)
                            }
                        }
                    } else {
                        HStack(spacing: 6) {
                            Text("1 自动发现").padding(.horizontal, 8).padding(.vertical, 3).background(.quaternary.opacity(0.6), in: Capsule())
                            Text("→").foregroundStyle(.tertiary)
                            Text("2 浏览器授权").padding(.horizontal, 8).padding(.vertical, 3).background(.quaternary.opacity(0.6), in: Capsule())
                            Text("→").foregroundStyle(.tertiary)
                            Text("3 自动刷新令牌").padding(.horizontal, 8).padding(.vertical, 3).background(.quaternary.opacity(0.6), in: Capsule())
                        }.font(.caption)
                    }
                    DisclosureGroup("高级选项（预注册客户端，可选）", isExpanded: $oauthAdvancedExpanded) {
                        VStack(alignment: .leading, spacing: 8) {
                            TextField("Client ID", text: $draft.fields.agentText("oauthClientId"), prompt: Text("留空自动动态注册（DCR）"))
                            HStack {
                                SecureField(
                                    draft.fields["oauthHasSecret"] == .bool(true) ? "已保存，留空不改" : "Client Secret（可选）",
                                    text: $draft.fields.agentText("oauthClientSecret")
                                ).disabled(draft.fields["oauthClearSecret"] == .bool(true))
                                if draft.fields["oauthHasSecret"] == .bool(true) {
                                    Toggle("清除", isOn: $draft.fields.agentFlag("oauthClearSecret")).toggleStyle(.checkbox)
                                }
                            }
                            TextField("Scope", text: $draft.fields.agentText("oauthScope"), prompt: Text("留空按服务端元数据自动协商"))
                        }.padding(.top, 4)
                    }
                }
            }
            Toggle("调用工具前先询问我", isOn: $draft.fields.agentFlag("ask"))
            Toggle("共享给所有账号（密钥与 OAuth 各自独立）", isOn: $draft.fields.agentFlag("shared"))
        }
    }

    private func pairEditor(_ pairs: Binding<[ToolField]>) -> some View {
        let content = VStack(alignment: .leading, spacing: 8) {
            ForEach(pairs) { $pair in
                VStack(alignment: .leading) {
                    HStack {
                        TextField("名称", text: Binding(get: { pair.name }, set: { pair.name = skill ? ToolField.variableName($0) : $0 }))
                        if !skill && pair.secret { SecureField(pair.set ? "已填，留空不改" : "值", text: $pair.value) }
                        else { TextField(skill ? "说明" : "值", text: $pair.value) }
                        Toggle("密钥", isOn: $pair.secret).toggleStyle(.checkbox)
                        if skill { Toggle("必填", isOn: $pair.required).toggleStyle(.checkbox) }
                        Button(role: .destructive) {
                            let id = pair.id
                            pairs.wrappedValue.removeAll { $0.id == id }
                        } label: { Image(systemName: "trash") }.accessibilityLabel("删除此项")
                    }
                    if skill && pair.secret { TextField("只允许发往", text: $pair.hosts, prompt: Text("域名或 IP，可带端口，逗号分隔")) }
                }.textFieldStyle(.roundedBorder)
            }
            Button("添加一项", systemImage: "plus") { pairs.wrappedValue.append(ToolField()) }
            Text(skill ? "普通变量在环境中用 $变量名 引用。密钥填了发送地址才受保护，智能体看不到值；请用 skill_request 在地址或请求头中引用 {{变量名}}。" : "密钥不回显，同名密钥留空不改；删除该项即可移除。")
                .font(.caption).foregroundStyle(.secondary)
        }
        return Section(skill ? "技能变量" : draft.process ? "环境变量" : draft.oauthEnabled ? "附加请求头" : "请求头") {
            if !skill && draft.oauthEnabled {
                DisclosureGroup("附加请求头（可选）", isExpanded: $extraHeadersExpanded) {
                    content.padding(.top, 6)
                }
            } else {
                content
            }
        }
    }

    private var variableValues: some View {
        Section(item.agentName + (kind == .variables ? " 的变量" : " 的密钥")) {
            Text(kind == .variables ? "同名变量共用一个值。普通变量会注入能跑命令的会话，智能体能读到。受保护密钥只能由 agent-loft 代发到指定地址。" : "\(item["ownerName"].string ?? "") 共享的 MCP。密钥只给你自己的会话用，作者看不到；不填就不带这一项。")
                .font(.caption).foregroundStyle(.secondary)
            if draft.pairs.isEmpty { Text("无需填写").foregroundStyle(.secondary) }
            ForEach($draft.pairs) { $pair in
                VStack(alignment: .leading, spacing: 6) {
                    Text(pair.name + (pair.required ? " *" : "")).monospaced()
                    HStack {
                        if pair.secret || pair.guarded {
                            SecureField(pair.set ? "已填，留空不改" : "填你自己的值", text: $pair.value).disabled(pair.clear)
                        } else { TextField(pair.set && pair.original.isEmpty ? "已填，留空不改" : "值", text: $pair.value).disabled(pair.clear) }
                        if pair.set { Toggle("清除", isOn: $pair.clear).toggleStyle(.checkbox) }
                    }.textFieldStyle(.roundedBorder)
                    if !pair.description.isEmpty { Text(pair.description).font(.caption).foregroundStyle(.secondary) }
                    if pair.secret && !pair.hosts.isEmpty {
                        if !pair.allowed.isEmpty { Text("已允许发往：" + pair.allowed.joined(separator: "、")).font(.caption) }
                        Text("填写新值即同意发往 \(pair.hosts)，并需重新确认其他共享技能的地址。")
                            .font(.caption).foregroundStyle(.secondary)
                    } else if pair.guarded {
                        Text("此值受保护，不会作为普通环境变量交给智能体。若要作为普通变量，需先解除同名技能变量的保护并重新填写。")
                            .font(.caption).foregroundStyle(.orange)
                    }
                    if !pair.pending.isEmpty && pair.value.isEmpty && !pair.clear {
                        Toggle("保存后允许密钥发往：" + pair.pending.joined(separator: "、"), isOn: $pair.approve).toggleStyle(.checkbox)
                    }
                }
            }
        }
    }

    private func save() async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let api = try context.api
            if values {
                let skillID = kind == .variables ? item.agentID : nil
                let payload = try draft.credentials(skillID: skillID)
                if payload.isEmpty { dismiss(); return }
                try await api.settings(skillID != nil ? ["skills", "vars"] : ["mcp", item.agentID, "values"], method: "PUT", body: payload)
            } else if kind == .sharing {
                try await api.settings(["skills", item.agentID], method: "PATCH", body: draft.visibility())
            } else {
                let path = [skill ? "skills" : "mcp"] + (creating ? [] : [item.agentID])
                let saved = try await api.settings(path, method: creating ? "POST" : "PATCH", body: draft.definition(skill: skill, creating: creating))
                if !skill && creating && draft.oauthEnabled, let onOAuthStart {
                    reload("已添加「\(saved.agentName)」，请完成 OAuth 授权")
                    dismiss()
                    onOAuthStart(saved)
                    return
                }
            }
            reload(creating ? "已添加，可到「专家与引擎」中选择加载" : kind == .sharing ? "已更新共享范围" : "已保存，新消息起生效")
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
