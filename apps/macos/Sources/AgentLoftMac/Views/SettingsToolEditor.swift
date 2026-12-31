import AppKit
import LoftKit
import SwiftUI

struct ToolEditorTarget: Identifiable {
    enum Kind { case skill, mcp, variables, machine }
    let kind: Kind
    var existing: String? = nil
    var id: String { "\(kind):\(existing ?? "")" }
}

struct ToolField: Identifiable {
    let id = UUID()
    var name = ""
    var value = ""
    var secret = false
    var required = false
    var hosts = ""
    var set = false
    var clear = false
    var approve = false
    var pending: [String] = []
    var original = ""

    init(_ data: SettingValue = .null, skill: Bool = false) {
        name = data["name"].string ?? ""
        secret = data["secret"].bool == true
        required = data["required"].bool == true
        set = data["set"].bool == true
        hosts = data["hosts"].agentStrings.joined(separator: ", ")
        value = skill ? data["description"].string ?? "" : secret ? "" : data["value"].string ?? ""
        original = value
    }

    func definition(skill: Bool) -> SettingValue {
        var item: AgentFields = ["name": .string(name.trimmingCharacters(in: .whitespaces)), "secret": .bool(secret)]
        if skill {
            item["description"] = .string(value)
            item["required"] = .bool(required)
            if secret && !hosts.isEmpty {
                item["hosts"] = .agentList(hosts.split { ",，、".contains($0) || $0.isWhitespace }.map(String.init))
            }
        } else { item["value"] = .string(value) }
        return .object(item)
    }

    var change: SettingValue? {
        if clear { return .null }
        guard value != original else { return nil }
        return value.isEmpty ? .null : .string(value)
    }
}

struct SettingsToolEditor: View {
    @Environment(\.dismiss) private var dismiss
    let fleet: FleetStore
    let server: String
    let target: ToolEditorTarget
    let reload: () -> Void
    @ViewState private var fields: AgentFields = [:]
    @ViewState private var pairs: [ToolField] = []
    @ViewState private var users: [SettingValue] = []
    @ViewState private var stdio = false
    @ViewState private var ready = false
    @ViewState private var saving = false
    @ViewState private var error: String? = nil
    private var skill: Bool { target.kind == .skill || target.kind == .machine }
    private var existing: Bool { target.existing != nil }
    private var mine: Bool { !existing || fields["mine"]?.bool == true }
    private var values: Bool { target.kind == .variables || (!skill && !mine) }
    private var process: Bool { fields["type"]?.string == "stdio" }

    var body: some View {
        VStack(spacing: 0) {
            Form {
                if !ready && error == nil { ProgressView().controlSize(.small) }
                if ready {
                    if values { variableValues }
                    else if !mine || target.kind == .machine {
                        Section(fields["name"]?.string ?? "技能") {
                            MarkdownBlocksView(text: fields["body"]?.string ?? "").textSelection(.enabled)
                        }
                    } else {
                        Section {
                            TextField("名称", text: $fields.agentText("name")).disabled(existing)
                            TextField("说明", text: $fields.agentText("description"), axis: .vertical).lineLimit(2...4)
                        }
                        if skill { skillEditor } else { mcpEditor }
                        pairEditor
                    }
                }
                if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
            }.formStyle(.grouped)
            Divider()
            HStack {
                if saving { ProgressView().controlSize(.small) }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                if ready && (values || mine) && target.kind != .machine {
                    Button("保存") { Task { await save() } }.keyboardShortcut(.defaultAction)
                        .disabled(!values && (fields["name"]?.string ?? "").isEmpty)
                }
            }.padding(14)
        }.frame(width: 580, height: 510).disabled(saving).interactiveDismissDisabled(saving).task { await load() }
    }

    @ViewBuilder private var skillEditor: some View {
        Section("SKILL.md") {
            TextEditor(text: $fields.agentText("body")).font(.body.monospaced()).frame(minHeight: 170)
        }
        Section("共享范围") {
            Picker("可见性", selection: $fields.agentText("visibility", "private")) {
                Text("仅自己可见").tag("private"); Text("指定用户").tag("users"); Text("所有人可见").tag("all")
            }
            if fields["visibility"]?.string == "users" {
                ForEach(users, id: \.agentID) { user in Toggle(user.agentName, isOn: $fields.agentContains("sharedWith", user.agentID)) }
            }
        }
    }

    private var mcpEditor: some View {
        Section {
            Picker("类型", selection: $fields.agentText("type", "http")) {
                Text("HTTP").tag("http"); Text("SSE").tag("sse")
                if stdio || process { Text("本机进程").tag("stdio") }
            }.disabled(existing)
            if process {
                TextField("命令", text: $fields.agentText("command"))
                TextField("参数（每行一个）", text: $fields.agentText("arguments"), axis: .vertical)
            } else { TextField("地址", text: $fields.agentText("url")) }
            Toggle("调用前询问", isOn: $fields.agentFlag("ask"))
            Toggle("共享给所有人", isOn: $fields.agentFlag("shared"))
        }
    }

    private var pairEditor: some View {
        Section(skill ? "技能变量" : process ? "环境变量" : "请求头") {
            ForEach($pairs) { $pair in
                VStack(alignment: .leading) {
                    HStack {
                        TextField("名称", text: $pair.name)
                        if !skill && pair.secret { SecureField(pair.set ? "已填，留空不改" : "值", text: $pair.value) }
                        else { TextField(skill ? "说明" : "值", text: $pair.value) }
                        Toggle("密钥", isOn: $pair.secret).toggleStyle(.checkbox)
                        if skill { Toggle("必填", isOn: $pair.required).toggleStyle(.checkbox) }
                        Button(role: .destructive) { pairs.removeAll { $0.id == pair.id } } label: { Image(systemName: "trash") }
                    }
                    if skill && pair.secret { TextField("只允许发往（域名，逗号分隔）", text: $pair.hosts) }
                }
            }
            Button("添加一项", systemImage: "plus") { pairs.append(ToolField()) }
        }
    }

    private var variableValues: some View {
        Section(fields["name"]?.string ?? "变量") {
            if pairs.isEmpty { Text("无需填写变量").foregroundStyle(.secondary) }
            ForEach($pairs) { $pair in
                VStack(alignment: .leading) {
                    HStack {
                        Text(pair.name).font(.body.monospaced())
                        if pair.secret { SecureField(pair.set ? "已填写，留空不改" : "密钥", text: $pair.value).disabled(pair.clear) }
                        else { TextField("值", text: $pair.value).disabled(pair.clear) }
                        if pair.set { Toggle("清除", isOn: $pair.clear).toggleStyle(.checkbox) }
                    }
                    if !pair.pending.isEmpty {
                        Toggle("允许密钥发往：" + pair.pending.joined(separator: "、"), isOn: $pair.approve)
                    }
                }
            }
        }
    }

    nonisolated static func upload(_ url: URL) async throws -> SettingValue {
        try readPackage(url)
    }

    private nonisolated static func readPackage(_ url: URL) throws -> SettingValue {
        let attributes: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]
        var total = 0
        func bytes(_ file: URL) throws -> SettingValue {
            let value = try file.resourceValues(forKeys: attributes)
            guard value.isRegularFile == true, value.isSymbolicLink != true else { throw LoftAPIError.conflict("请选择常规文件") }
            total += value.fileSize ?? 0
            guard total <= 10 * 1024 * 1024 else { throw LoftAPIError.conflict("技能包不能超过 10 MB") }
            return .string(try Data(contentsOf: file).base64EncodedString())
        }
        if url.hasDirectoryPath {
            guard let files = FileManager.default.enumerator(at: url, includingPropertiesForKeys: Array(attributes),
                                                             options: [.skipsHiddenFiles]) else { throw CocoaError(.fileReadUnknown) }
            var items: [SettingValue] = []
            for case let file as URL in files where !file.hasDirectoryPath {
                let relative = file.pathComponents.dropFirst(url.pathComponents.count).joined(separator: "/")
                items.append(.object(["path": .string(relative), "data": try bytes(file)]))
            }
            return .object(["files": .array(items)])
        }
        if ["zip", "skill"].contains(url.pathExtension.lowercased()) { return .object(["zip": try bytes(url)]) }
        guard url.pathExtension.lowercased() == "md" else { throw LoftAPIError.conflict("请选择技能文件夹、SKILL.md 或压缩包") }
        return .object(["files": .array([.object(["path": .string("SKILL.md"), "data": try bytes(url)])])])
    }

    private func load() async {
        do {
            let api = try fleet.sessionClient(server)
            if target.kind == .machine, let name = target.existing {
                fields = try await api.settings(["skills", "machine"], query: [.init(name: "name", value: name)]).object
                fields["body"] = fields["skillMd"]
            } else if target.kind == .mcp {
                let result = try await api.settings(["mcp"])
                stdio = result["stdio"].bool == true
                if let id = target.existing {
                    guard let row = result["servers"].array.first(where: { $0.agentID == id }) else { throw LoftAPIError.invalidResponse }
                    fields = row.object
                    fields["arguments"] = .string(row["args"].agentStrings.joined(separator: "\n"))
                    pairs = row[process ? "env" : "headers"].array.filter { mine || $0["secret"].bool == true }.map { ToolField($0) }
                }
            } else {
                let list = try await api.settings(["skills"])
                users = list["users"].array
                if let id = target.existing {
                    let item = try await api.settings(["skills", id])
                    fields = item.object
                    if target.kind == .variables {
                        let summary = list["skills"].array.first { $0.agentID == id } ?? item
                        pairs = item["vars"].array.map { field in
                            var pair = ToolField(field)
                            let value = list["vars"][pair.name]
                            pair.set = value["set"].bool == true
                            pair.value = pair.secret ? "" : value["value"].string ?? ""
                            pair.original = pair.value
                            pair.pending = summary["hosts"][pair.name]["pending"].agentStrings
                            return pair
                        }
                    } else { pairs = item["vars"].array.map { ToolField($0, skill: true) } }
                }
            }
            ready = true
        } catch { self.error = error.localizedDescription }
    }

    private func save() async {
        saving = true
        defer { saving = false }
        do {
            let api = try fleet.sessionClient(server)
            if values, let id = target.existing {
                var changes: AgentFields = [:]
                for pair in pairs { if let value = pair.change { changes[pair.name] = value } }
                let approvals = pairs.filter(\.approve).map(\.name)
                if !changes.isEmpty || !approvals.isEmpty {
                    if target.kind == .variables {
                        try await api.settings(["skills", "vars"], method: "PUT", body: ["values": .object(changes), "approve": .agentList(approvals), "skill": .string(id)])
                    } else { try await api.settings(["mcp", id, "values"], method: "PUT", body: ["values": .object(changes)]) }
                }
            } else {
                var payload: AgentFields = ["description": fields["description"] ?? .string("")]
                if !existing { payload["name"] = .string(fields["name"]?.string?.trimmingCharacters(in: .whitespaces).lowercased() ?? "") }
                if skill {
                    payload["body"] = fields["body"] ?? .string("")
                    payload["visibility"] = fields["visibility"] ?? .string("private")
                    payload["sharedWith"] = fields["visibility"] == .string("users") ? fields["sharedWith"] ?? .array([]) : .array([])
                } else {
                    if !existing { payload["type"] = fields["type"] ?? .string("http") }
                    payload["ask"] = fields["ask"] ?? .bool(false)
                    payload["shared"] = fields["shared"] ?? .bool(false)
                    if process {
                        payload["command"] = fields["command"]
                        payload["args"] = .agentList((fields["arguments"]?.string ?? "").split(separator: "\n").map(String.init))
                    } else { payload["url"] = fields["url"] }
                }
                payload[skill ? "vars" : process ? "env" : "headers"] = .array(pairs.filter { !$0.name.isEmpty }.map { $0.definition(skill: skill) })
                try await api.settings([skill ? "skills" : "mcp"] + [target.existing].compactMap { $0 },
                                       method: existing ? "PATCH" : "POST", body: payload)
            }
            reload()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
