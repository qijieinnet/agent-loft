import LoftKit
import SwiftUI

struct InstanceNetworkDraft {
    let config: SettingValue
    var lan: Bool
    var port: String
    var originalPort: Int? { config["web"]["port"].int }
    var host: String { config["web"]["host"].string ?? "" }
    var canDisable: Bool { config["network"]["local"].bool == true || Self.loopback(host) }

    init(_ config: SettingValue) {
        self.config = config
        lan = !Self.loopback(config["web"]["host"].string ?? "")
        port = config["web"]["port"].int.map(String.init) ?? ""
    }

    static func loopback(_ host: String) -> Bool {
        let name = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return name == "localhost" || name == "::1" || name.hasPrefix("127.")
    }

    func patch() throws -> [String: SettingValue] {
        guard let value = Int(port), (1...65535).contains(value) else { throw InstanceIssue("端口须为 1 至 65535 之间的整数") }
        guard lan || canDisable else { throw InstanceIssue("请在服务端本机关闭局域网访问") }
        var result: [String: SettingValue] = [:]
        if lan == Self.loopback(host) { result["host"] = .string(lan ? "0.0.0.0" : "127.0.0.1") }
        if value != originalPort { result["port"] = .number(Double(value)) }
        return result
    }

    func direct(_ url: URL) -> Bool {
        // The instance listener speaks HTTP. A TLS endpoint is always a proxy, even on the same port.
        url.scheme?.lowercased() == "http" && (url.port ?? 80) == originalPort
    }

    static func movedEndpoints(_ endpoints: [ServerEndpoint], from url: URL, port: Int) throws -> [ServerEndpoint] {
        var result = endpoints
        guard let i = result.firstIndex(where: { $0.canonicalOrigin == ServerEndpoint.originString(for: url) }),
              var parts = URLComponents(url: result[i].url, resolvingAgainstBaseURL: false) else {
            throw InstanceIssue("当前连接地址已变更，请重新打开网络设置")
        }
        parts.port = port
        guard let moved = parts.url else { throw InstanceIssue("无法生成新连接地址") }
        result[i].url = moved
        return result
    }
}

struct InstanceNetwork: View {
    let scope: InstanceScope
    @ViewState var draft: InstanceNetworkDraft
    private var direct: Bool { scope.endpoint.map { draft.direct($0.url) } ?? false }

    var body: some View {
        Form {
            Section("访问范围") {
                Toggle("允许局域网内的其他设备访问", isOn: $draft.lan).disabled(!draft.canDisable)
                if !draft.canDisable {
                    Text("当前从其他设备连接，请在服务端本机关闭局域网访问。")
                        .font(.caption).foregroundStyle(.orange)
                }
                if draft.lan {
                    let addresses = draft.config["network"]["lan"].array.compactMap(\.string)
                    if addresses.isEmpty { Text("暂未检测到局域网地址").foregroundStyle(.secondary) }
                    ForEach(addresses, id: \.self) { ip in
                        Text(verbatim: "http://\(ip):\(draft.port)").font(.body.monospaced()).textSelection(.enabled)
                    }
                } else { Text("仅本机可访问，本机反向代理与隧道不受影响。").foregroundStyle(.secondary) }
            }
            Section("监听地址") {
                LabeledContent("已配置", value: "\(draft.host):\(draft.originalPort.map(String.init) ?? "")")
                TextField("监听端口", text: $draft.port)
                if Int(draft.port) != draft.originalPort {
                    Text(direct ? "保存后将用新端口重新连接此服务器。" : "请同步修改反向代理或隧道的目标端口，否则可能无法连接。")
                        .font(.caption).foregroundStyle(.orange)
                }
                Button("保存网络设置") { save() }.disabled((try? draft.patch().isEmpty) == true)
            }
        }.formStyle(.grouped)
    }

    private func save() {
        do {
            let patch = try draft.patch()
            scope.actions.run("网络设置已保存", confirm: "立即更改监听地址？", detail: "新的访问范围和端口将立即生效，可能中断其他设备的连接。") {
                let client = try scope.client
                let url = await client.currentBaseURL()
                guard let profile = scope.profile else { throw LoftAPIError.missingCredentials }
                let endpoints: [ServerEndpoint]?
                if let port = patch["port"]?.int, draft.direct(url) {
                    endpoints = try InstanceNetworkDraft.movedEndpoints(profile.endpoints, from: url, port: port)
                } else { endpoints = nil }
                let next = try await client.settings(["config"], method: "PUT", body: ["web": .object(patch)])
                draft = .init(next)
                if let endpoints {
                    do {
                        try await scope.fleet.addOrUpdateServer(existingProfileId: profile.id, name: profile.name,
                            icon: profile.icon, endpoints: endpoints, identity: nil,
                            cfAccessClientId: profile.gateway.cfAccessClientId, cfAccessClientSecret: nil,
                            allowedGatewayOrigins: profile.gateway.allowedOrigins,
                            trustedTLSCertFingerprints: profile.trustedTLSCertFingerprints,
                            allowInsecureRemoteHTTP: profile.allowInsecureRemoteHTTP, username: nil, password: "")
                    } catch {
                        throw InstanceIssue("服务端已切换到端口 \(draft.port)，请编辑本机连接地址重新连接：\(error.localizedDescription)")
                    }
                }
            }
        } catch { scope.actions.error = error.localizedDescription }
    }
}

struct InstanceServerRow: Identifiable {
    let id: String
    let savedID: String?
    let savedURL: String?
    var icon: String
    var name: String
    var address: String
    var saved: Bool { savedURL == address }

    init(_ value: SettingValue = .null) {
        savedID = value["id"].string
        id = savedID ?? UUID().uuidString
        savedURL = value["url"].string
        name = value["name"].string ?? ""
        icon = value["icon"].string ?? ""
        address = savedURL ?? ""
    }

    func payload() throws -> SettingValue {
        var item: [String: SettingValue] = ["name": .string(name), "icon": .string(icon),
                                           "url": .string(try InstanceServersDraft.origin(address))]
        if let savedID { item["id"] = .string(savedID) }
        // cleanServers preserves native endpoints and identity only for unchanged id + URL pairs.
        return .object(item)
    }
}

struct InstanceServersDraft {
    private let saved: SettingValue
    var name: String
    var icon: String
    var rows: [InstanceServerRow]
    var embedders: [String]
    var newOrigin = ""

    init(_ value: SettingValue) {
        saved = value
        name = value["selfName"].string ?? ""
        icon = value["selfIcon"].string ?? ""
        rows = value["list"].array.map(InstanceServerRow.init)
        embedders = value["embedders"].array.compactMap(\.string)
    }

    static func origin(_ raw: String) throws -> String {
        guard let url = ServerEndpointEditor.normalizedURL(raw), let scheme = url.scheme?.lowercased(),
              ["https", "http"].contains(scheme), let host = url.host(), !host.isEmpty,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              ["", "/"].contains(url.path), url.port.map({ (1...65535).contains($0) }) != false else {
            throw InstanceIssue("请只填写 HTTP(S) 域名和端口，不含路径、账号密码或参数")
        }
        return ServerEndpoint.originString(for: url)
    }

    mutating func addOrigin() throws {
        let value = try Self.origin(newOrigin)
        if !embedders.contains(value) { embedders.append(value) }
        newOrigin = ""
    }

    func patch(embedding: Bool, current: String?) throws -> [String: SettingValue] {
        if embedding {
            let value = SettingValue.array(embedders.map(SettingValue.string))
            return saved["embedders"] == value ? [:] : ["embedders": value]
        }
        var result: [String: SettingValue] = [:]
        if name != saved["selfName"].string { result["selfName"] = .string(name) }
        if icon != saved["selfIcon"].string { result["selfIcon"] = .string(icon) }
        let items = try rows.map { try $0.payload() }
        var seen = Set<String>()
        for item in items {
            guard let origin = item["url"].string, origin != current else { throw InstanceIssue("无需将当前服务器加入自己的列表") }
            guard seen.insert(origin).inserted else { throw InstanceIssue("服务器地址重复：\(origin)") }
        }
        let savedRows = saved["list"].array
        if items.count != savedRows.count || !zip(items, savedRows).allSatisfy({ item, original in
            item.object.allSatisfy { original[$0.key] == $0.value }
        }) { result["list"] = .array(items) }
        return result
    }

    mutating func accept(_ value: SettingValue, embedding: Bool) {
        var next = Self(value)
        if embedding { next.rows = rows; next.name = name; next.icon = icon }
        else { next.embedders = embedders; next.newOrigin = newOrigin }
        self = next
    }
}

struct InstanceServers: View {
    let scope: InstanceScope
    @ViewState var draft: InstanceServersDraft
    @ViewState private var login: ServerProfile? = nil
    private var current: String? { scope.endpoint?.canonicalOrigin }

    var body: some View {
        Form {
            Section("这台服务器") {
                HStack {
                    TextField("图标", text: $draft.icon).frame(width: 90)
                    TextField("名称", text: $draft.name, prompt: Text("留空使用主机名"))
                }
                if let current { Text(verbatim: current).textSelection(.enabled).foregroundStyle(.secondary) }
            }
            Section("切换服务器") {
                Text("Web 切换适用于同主域名的 HTTPS 服务。保存后，用目标实例的管理员账号授权嵌入。")
                    .font(.caption).foregroundStyle(.secondary)
                ForEach($draft.rows) { $row in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            TextField("图标", text: $row.icon).frame(width: 90)
                            TextField("名称", text: $row.name)
                        }
                        TextField("地址", text: $row.address, prompt: Text("https://nas.example.com"))
                        controls(row)
                    }.textFieldStyle(.roundedBorder)
                }
                HStack {
                    Button("添加服务器", systemImage: "plus") { draft.rows.append(.init()) }.disabled(draft.rows.count >= 12)
                    Spacer()
                    Button("保存服务器列表") { save(false) }
                        .disabled((try? draft.patch(embedding: false, current: current).isEmpty) == true)
                }
            }
            Section("允许被嵌入") {
                ForEach(draft.embedders, id: \.self) { origin in
                    HStack {
                        Text(verbatim: origin).textSelection(.enabled)
                        Spacer()
                        Button("移除", role: .destructive) { draft.embedders.removeAll { $0 == origin } }
                    }
                }
                HStack {
                    TextField("允许的地址", text: $draft.newOrigin, prompt: Text("https://loft.example.com"))
                        .onSubmit { addOrigin() }
                    Button("添加") { addOrigin() }.disabled(draft.newOrigin.isEmpty)
                }
                Button("保存嵌入授权") { save(true) }
                    .disabled(draft.newOrigin.isEmpty && (try? draft.patch(embedding: true, current: current).isEmpty) == true)
            }
        }
        .formStyle(.grouped)
        .sheet(item: $login) { profile in AddServerSheet(fleet: scope.fleet, editingProfile: profile) }
    }

    @ViewBuilder private func controls(_ row: InstanceServerRow) -> some View {
        if let i = draft.rows.firstIndex(where: { $0.id == row.id }) {
            HStack {
                Button("上移", systemImage: "arrow.up") { draft.rows.swapAt(i, i - 1) }
                    .labelStyle(.iconOnly).disabled(i == 0)
                Button("下移", systemImage: "arrow.down") { draft.rows.swapAt(i, i + 1) }
                    .labelStyle(.iconOnly).disabled(i + 1 == draft.rows.count)
                Spacer()
                if row.saved, let url = URL(string: row.address) {
                    let profile = scope.fleet.profiles.first { p in
                        p.id != scope.server && p.endpoints.contains { $0.canonicalOrigin == row.address }
                    }
                    if let profile, scope.fleet.statuses[profile.id]?.isConnected == true {
                        Button("切换工作台") { scope.fleet.selectedServerFilterId = profile.id }
                        Button("授权嵌入") { authorize(profile, origin: row.address) }
                    } else {
                        Button("登录以授权") {
                            login = profile ?? ServerProfile(name: row.name, icon: row.icon, endpoints: [
                                ServerEndpoint(kind: ServerEndpointEditor.isLoopback(url) ? .local : .wan, url: url)
                            ])
                        }
                    }
                } else { Text("保存后可授权").foregroundStyle(.secondary) }
                Button("移除", role: .destructive) { draft.rows.remove(at: i) }
            }.controlSize(.small)
        }
    }

    private func authorize(_ profile: ServerProfile, origin: String) {
        guard let current, current != origin else { return }
        scope.actions.run("已允许 \(current) 嵌入 \(origin)", confirm: "允许跨服务器嵌入？",
                          detail: "将在 \(profile.name)（\(origin)）中授权 \(current) 嵌入它的页面。切换时仍需登录该实例。") {
            let peer = try scope.fleet.sessionClient(profile.id)
            let cfg = try await peer.settings(["config"])
            guard case .array(var list) = cfg["servers"]["embedders"] else { throw LoftAPIError.invalidResponse }
            guard !list.contains(.string(current)) else { return }
            list.append(.string(current))
            _ = try await peer.settings(["config"], method: "PUT", body: ["servers": .object(["embedders": .array(list)])])
        }
    }

    private func addOrigin() {
        do { try draft.addOrigin() } catch { scope.actions.error = error.localizedDescription }
    }

    private func save(_ embedding: Bool) {
        do {
            if embedding && !draft.newOrigin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { try draft.addOrigin() }
            let patch = try draft.patch(embedding: embedding, current: current)
            guard !patch.isEmpty else { return }
            scope.actions.run("已保存", confirm: embedding ? "更新嵌入授权？" : "更新服务器切换列表？",
                              detail: embedding ? "仅信任的地址应获准嵌入本实例页面。" : "这会改变实例成员可切换的服务器。Web 工作台刷新后生效。") {
                let config = try await scope.save(["servers": .object(patch)])
                draft.accept(config["servers"], embedding: embedding)
            }
        } catch { scope.actions.error = error.localizedDescription }
    }
}
