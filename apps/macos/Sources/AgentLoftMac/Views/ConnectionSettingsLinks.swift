import LoftKit
import SwiftUI

struct ConnectionAccess {
    var id = ""
    var secret = ""
    var empty: Bool { id.isEmpty && secret.isEmpty }
    private func valid(_ input: String) -> Bool {
        (1...1024).contains(input.utf8.count) && input.utf8.allSatisfy { (33...126).contains($0) }
    }
    var value: SettingValue? {
        let id = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let secret = secret.trimmingCharacters(in: .whitespacesAndNewlines)
        guard valid(id), valid(secret) else { return nil }
        return .object(["clientId": .string(id), "clientSecret": .string(secret)])
    }

    static func validInvite(_ code: String) -> Bool {
        code.utf8.count == 32 && code.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func endpoint(_ raw: String) -> String? {
        let address = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !address.contains("\\"), !address.contains(where: { $0.isNewline }),
              let url = URLComponents(string: address), url.scheme?.lowercased() == "https", let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else { return nil }
        return address
    }
}

private struct AccessFields: View {
    @Binding var token: ConnectionAccess
    var body: some View {
        VStack(alignment: .leading) {
            ConnectionCaption("在对端为 /api/services/* 配置 Cloudflare Access 的 Service Auth 策略。")
            TextField("Client ID", text: $token.id)
            SecureField("Client Secret", text: $token.secret)
            if !token.empty && token.value == nil { ConnectionCaption("请同时填写有效的 Client ID 和 Client Secret。") }
        }
    }
}

private func scopeSummary(_ value: SettingValue, _ options: [SettingValue]) -> String {
    let labels = value.cStrings.map { id in options.first { $0.cID == id }?["label"].string ?? id }
    return labels.isEmpty ? "无" : labels.joined(separator: "、")
}

private struct ScopeChecks: View {
    let options: [SettingValue]
    @Binding var selected: Set<String>
    var body: some View {
        ForEach(options, id: \.cID) { item in
            Toggle(isOn: Binding(get: { selected.contains(item.cID) }, set: { enabled in
                if enabled { selected.insert(item.cID) } else { selected.remove(item.cID) }
            })) {
                Text(verbatim: item.cText("label"))
                if let description = item["description"].string { Text(verbatim: description) }
            }.toggleStyle(.checkbox)
        }
    }
}

// Keep the originating sync form mounted while the user adds or repairs a channel.
struct ConnectionLinkManager: View {
    let parent: ConnectionSession
    @ViewState private var session: ConnectionSession
    @ViewState private var dirty = false
    @Environment(\.dismiss) private var dismiss

    init(parent: ConnectionSession) {
        self.parent = parent
        _session = ViewState(wrappedValue: ConnectionSession(fleet: parent.fleet, server: parent.server, page: "links"))
    }

    var body: some View {
        VStack {
            HStack {
                Text("实例通道").font(.headline)
                if session.busy { ProgressView().controlSize(.small) }
                Spacer()
                Button("刷新") { session.refresh() }
                Button("返回同步设置") {
                    if dirty {
                        session.confirm("放弃未保存的通道修改？", "已保存的通道不会受影响。", destructive: true) { dismiss() }
                    } else { dismiss() }
                }.keyboardShortcut(.cancelAction)
            }.padding(.horizontal).padding(.top)
            if !session.failure.isEmpty { Text(verbatim: session.failure).foregroundStyle(.red) }
            else if !session.notice.isEmpty { ConnectionCaption(session.notice) }
            Form {
                if session.data != .null { ConnectionLinks(session: session) }
            }.formStyle(.grouped).disabled(session.stale)
        }
        .frame(width: 620, height: 510)
        .disabled(session.busy)
        .interactiveDismissDisabled(dirty || session.saving)
        .onPreferenceChange(SettingsDirty.self) { [binding = $dirty] in binding.wrappedValue = $0 }
        .alert(session.prompt?.title ?? "", isPresented: Binding(get: { session.prompt != nil }, set: { if !$0 { session.prompt = nil } }), presenting: session.prompt) { prompt in
            Button("取消", role: .cancel) {}
            Button("确认", role: prompt.destructive ? .destructive : nil, action: prompt.action)
        } message: { prompt in Text(verbatim: prompt.message) }
        .onAppear { session.refresh() }
        .onDisappear { session.stop() }
        .onChange(of: session.busy) { _, busy in
            if !busy && !session.preferredLink.isEmpty {
                parent.preferredLink = session.preferredLink
                session.preferredLink = ""
                if !dirty { dismiss() }
            }
        }
    }
}

struct ConnectionLinks: View {
    let session: ConnectionSession
    @ViewState private var scopes = Set<String>()
    @ViewState private var invite: SettingValue = .null
    private var state: SettingValue { session.data }
    private var options: [SettingValue] { state["availableScopes"].array }
    private var selected: SettingValue { .array(scopes.sorted().map(SettingValue.string)) }

    var body: some View {
        Section("已连接的实例 · 本机 \(state.cText("selfName"))") {
            ConnectionCaption("记忆与备忘录可复用通道和服务令牌，但需分别授权和开启同步。")
            if state["outbound"].array.isEmpty { ConnectionCaption("还没有连接到其他实例。") }
            ForEach(state["outbound"].array, id: \.cID) { item in
                ConnectionOutbound(session: session, link: item, options: options)
            }
        }
        .settingsSection("outbound")
        Section("连接新实例") { ConnectionNewLink(session: session) }
        Section("允许其他实例连入") {
            ConnectionCaption("配对码 10 分钟内有效，仅可使用一次。请在另一台自己的实例填写本机 HTTPS 地址与配对码。")
            ScopeChecks(options: options, selected: $scopes)
            Button("生成配对码") {
                let selection = selected
                session.confirm("生成一次性配对码？", "持码实例将获准使用：\(scopeSummary(selection, options))。旧码会立即失效，请仅在自己的实例上使用。") {
                    session.change(["invite"], ["scopes": selection], notice: "已生成配对码") { invite = $0 }
                }
            }.disabled(scopes.isEmpty)
            if let code = invite["code"].string, let end = invite["expires"].double {
                ConnectionCode(value: code, expires: end).id(code)
                ConnectionCaption("此码授权：\(scopeSummary(invite["scopes"], options))。在另一实例填入本机 HTTPS 地址与此码，仅可使用一次。")
            }
        }
        .settingsSection("inbound")
        .onChange(of: options, initial: true) { _, updated in scopes = Set(updated.map(\.cID)) }
        Section("已配对的连入实例") {
            if state["inbound"].array.isEmpty { ConnectionCaption("还没有其他实例连入本机。") }
            ForEach(state["inbound"].array, id: \.cDevice) { peer in
                ConnectionPeer(session: session, peer: peer, options: options)
            }
        }
    }
}

private struct ConnectionNewLink: View {
    let session: ConnectionSession
    @ViewState private var address = ""
    @ViewState private var name = ""
    @ViewState private var code = ""
    @ViewState private var access = ConnectionAccess()
    private var suggestions: [SettingValue] {
        let connected = Set(session.data["outbound"].array.map { $0.cText("url") })
        return session.data["suggestedServers"].array.filter { !connected.contains($0.cText("url")) }
    }

    var body: some View {
        let url = ConnectionAccess.endpoint(address)
        let servers = suggestions
        let input = code.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        HStack {
            TextField("实例地址", text: $address, prompt: Text("https://loft.example.com"))
            if !servers.isEmpty {
                Menu("已有服务器") {
                    ForEach(servers.indices, id: \.self) { index in
                        let server = servers[index]
                        Button(server.cName.isEmpty ? server.cText("url") : server.cName) {
                            address = server.cText("url")
                            if label.isEmpty { name = server.cName }
                        }
                    }
                }.fixedSize()
            }
        }
        if !address.isEmpty && url == nil { ConnectionCaption("请填写不含账号、密码或查询参数的 HTTPS 地址。") }
        let duplicate = url.map { endpoint in
            let normalized = endpoint.hasSuffix("/") ? String(endpoint.dropLast()) : endpoint
            return session.data["outbound"].array.contains { $0.cText("url") == normalized }
        } ?? false
        if duplicate { ConnectionCaption("该地址已有通道，请在「管理通道」中重新配对。") }
        TextField("通道名称（可选）", text: $name, prompt: Text("默认使用对方实例名称"))
        if label.utf16.count > 60 { ConnectionCaption("通道名称不能超过 60 个字符。") }
        SecureField("对方实例配对码", text: $code)
        if !code.isEmpty && !ConnectionAccess.validInvite(input) { ConnectionCaption("请输入对方生成的 32 位小写十六进制配对码。") }
        DisclosureGroup("Cloudflare Access 服务令牌（可选）") { AccessFields(token: $access) }
        Button("连接实例") {
            guard let url else { return }
            session.confirm("连接实例？", "请核对对端地址：\(url)。配对码及填写的服务令牌将发送到该实例。") {
                var body: [String: SettingValue] = ["url": .string(url), "code": .string(input)]
                if !label.isEmpty { body["name"] = .string(label) }
                body["access"] = access.value
                session.change([], body, notice: "已建立实例通道") { result in
                    session.preferredLink = result["link"].cID
                    address = ""; name = ""; code = ""; access = ConnectionAccess()
                }
            }
        }.disabled(url == nil || duplicate || !ConnectionAccess.validInvite(input) || label.utf16.count > 60 || (!access.empty && access.value == nil))
        .preference(key: SettingsDirty.self, value: !address.isEmpty || !name.isEmpty || !code.isEmpty || !access.empty)
    }
}

private struct ConnectionOutbound: View {
    let session: ConnectionSession
    let link: SettingValue
    let options: [SettingValue]
    @ViewState private var name: String? = nil
    @ViewState private var access = ConnectionAccess()
    @ViewState private var code = ""
    private var configured: Bool { link["accessConfigured"].bool == true }

    var body: some View {
        let used = scopeSummary(link["usedBy"], options)
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(verbatim: link.cName).fontWeight(.medium)
                Spacer()
                Button("测试连通") {
                    session.run(writing: false) { api in
                        do {
                            let result = try await api.settings(session.path + [link.cID, "ping"], method: "POST", body: [:])
                            session.notice = "连通正常（\(result["latencyMs"].int ?? 0) ms）"
                        } catch { session.failure = connectionError(error) }
                    }
                }
                Button("移除通道", role: .destructive) {
                    session.confirm("移除「\(link.cName)」？", "将清除本机的通道凭据和服务令牌，并停止相关同步。本机数据保留。当前使用：\(used)。", destructive: true) {
                        session.change([link.cID], method: "DELETE", notice: "通道已移除")
                    }
                }
            }
            ConnectionCaption("\(link.cText("url")) · 最近通信 \(link["lastUsed"].cTime)")
            ConnectionCaption("授权：\(scopeSummary(link["scopes"], options)) · 使用中：\(used)" + (configured ? " · CF Access" : ""))
            if let error = link["lastError"].string { Text(verbatim: error).foregroundStyle(.red) }
            DisclosureGroup("管理通道") { management }
        }
        .preference(key: SettingsDirty.self, value: (name ?? link.cName) != link.cName || !access.empty || !code.isEmpty)
    }

    private var management: some View {
        let label = (name ?? link.cName).trimmingCharacters(in: .whitespacesAndNewlines)
        let input = code.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                TextField("通道名称", text: Binding(get: { name ?? link.cName }, set: { name = $0 }))
                Button("保存名称") { session.change([link.cID], ["name": .string(label)], method: "PATCH") { _ in name = nil } }
                    .disabled(label.isEmpty || label == link.cName || label.utf16.count > 60)
            }
            DisclosureGroup(configured ? "服务令牌（已配置）" : "服务令牌（未配置）") {
                AccessFields(token: $access)
                HStack {
                    Button("保存服务令牌") {
                        guard let value = access.value else { return }
                        session.confirm("保存服务令牌？", "令牌将用于访问 \(link.cText("url"))。") {
                            session.change([link.cID], ["access": value], method: "PATCH") { _ in access = ConnectionAccess() }
                        }
                    }.disabled(access.value == nil)
                    if configured {
                        Button("移除服务令牌", role: .destructive) {
                            session.confirm("移除令牌？", "「\(link.cName)」可能无法再通过 Cloudflare Access。", destructive: true) {
                                session.change([link.cID], ["access": .null], method: "PATCH") { _ in access = ConnectionAccess() }
                            }
                        }
                    }
                }
            }
            ConnectionCaption("凭据撤销或授权变更后，可在对端生成新的 32 位配对码，无需删除通道。")
            HStack {
                SecureField("新配对码", text: $code)
                Button("重新配对") {
                    session.confirm("更新通道凭据？", "将用新配对码重新连接 \(link.cText("url"))，保留已有服务令牌。") {
                        session.change([link.cID, "repair"], ["code": .string(input)]) { _ in code = "" }
                    }
                }.disabled(!ConnectionAccess.validInvite(input))
            }
        }.padding(.vertical, 6)
    }
}

private struct ConnectionPeer: View {
    let session: ConnectionSession
    let peer: SettingValue
    let options: [SettingValue]
    @ViewState private var draft: Set<String>? = nil
    private var current: Set<String> { Set(peer["scopes"].cStrings) }

    var body: some View {
        let title = "\(peer.cName.isEmpty ? "实例" : peer.cName)（\(peer.cDevice.prefix(8))）"
        let selected = draft ?? current
        VStack(alignment: .leading) {
            HStack {
                Text(verbatim: title)
                Spacer()
                Button("撤销凭据", role: .destructive) {
                    session.confirm("撤销「\(title)」的凭据？", "此实例将立即失去通道全部权限，本机数据保留。当前授权：\(scopeSummary(peer["scopes"], options))。", destructive: true) {
                        session.change(["inbound", peer.cDevice], method: "DELETE", notice: "已撤销凭据")
                    }
                }
            }
            ConnectionCaption("最近通信 \(peer["lastSeen"].cTime) · 已授权：\(scopeSummary(peer["scopes"], options))")
            DisclosureGroup("能力权限") {
                ScopeChecks(options: options, selected: Binding(get: { selected }, set: { draft = $0 }))
                Button("保存权限") {
                    let value = SettingValue.array(selected.sorted().map(SettingValue.string))
                    session.confirm("更改「\(title)」的权限？", "新的授权范围：\(scopeSummary(value, options))。") {
                        session.change(["inbound", peer.cDevice], ["scopes": value], method: "PATCH") { _ in draft = nil }
                    }
                }.disabled(selected.isEmpty || selected == current)
            }
        }
        .preference(key: SettingsDirty.self, value: selected != current)
    }
}
