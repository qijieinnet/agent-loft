import LoftKit
import SwiftUI

struct AddServerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore

    @ViewState private var name: String = ""
    @ViewState private var icon: String = "🖥️"
    @ViewState private var primaryURLText: String = "http://127.0.0.1:8800"
    @ViewState private var lanURLText: String = ""
    @ViewState private var username: String = ""
    @ViewState private var password: String = ""
    @ViewState private var cfClientId: String = ""
    @ViewState private var cfClientSecret: String = ""
    @ViewState private var showGatewayOptions: Bool = false
    @ViewState private var probedIdentity: ServerIdentity? = nil
    @ViewState private var errorMessage: String? = nil
    @ViewState private var working: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("连接服务器").font(.headline)
                Spacer()
                if let identity = probedIdentity {
                    Label(identity.serverId.prefix(14), systemImage: "checkmark.seal.fill")
                        .font(.caption.monospaced())
                        .foregroundStyle(.green)
                }
            }
            .padding()

            Divider()

            Form {
                TextField("主地址（本机或公网）", text: $primaryURLText)
                TextField("局域网备用地址（可选）", text: $lanURLText)
                HStack {
                    TextField("名称", text: $name)
                    TextField("图标", text: $icon)
                        .frame(width: 60)
                }
                TextField("用户名（单用户可留空）", text: $username)
                SecureField("密码", text: $password)

                DisclosureGroup("网关认证（Cloudflare Access）", isExpanded: $showGatewayOptions) {
                    TextField("CF-Access-Client-Id", text: $cfClientId)
                    SecureField("CF-Access-Client-Secret", text: $cfClientSecret)
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }
            .formStyle(.grouped)

            Divider()

            HStack {
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button("探测") {
                    Task { await probePrimary() }
                }
                .disabled(working || parsedEndpoints().isEmpty)

                Button("保存并连接") {
                    Task { await saveAndConnect() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(working || parsedEndpoints().isEmpty)
                .keyboardShortcut(.defaultAction)
            }
            .padding()
        }
        .frame(width: 460)
    }

    private func parsedEndpoints() -> [ServerEndpoint] {
        var list: [ServerEndpoint] = []
        if let url = normalizedURL(primaryURLText) {
            let kind: EndpointKind = isLoopback(url) ? .local : .wan
            list.append(ServerEndpoint(kind: kind, url: url))
        }
        if let lan = normalizedURL(lanURLText) {
            list.append(ServerEndpoint(kind: .lan, url: lan))
        }
        return list
    }

    private func normalizedURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withScheme = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        return URL(string: withScheme)
    }

    private func isLoopback(_ url: URL) -> Bool {
        guard let host = url.host()?.lowercased() else { return false }
        return host == "127.0.0.1" || host == "localhost" || host == "::1"
    }

    private func probePrimary() async {
        working = true
        errorMessage = nil
        defer { working = false }
        let endpoints = parsedEndpoints()
        let tempProfile = ServerProfile(name: name, endpoints: endpoints)
        var headers: [String: String] = [:]
        if !cfClientId.isEmpty { headers["CF-Access-Client-Id"] = cfClientId }
        if !cfClientSecret.isEmpty { headers["CF-Access-Client-Secret"] = cfClientSecret }
        do {
            let resolved = try await EndpointRaceRouter().resolve(profile: tempProfile, gatewayHeaders: headers)
            probedIdentity = resolved.identity
            if name.isEmpty, let serverName = resolved.identity.name {
                name = serverName
            }
            if let serverIcon = resolved.identity.icon, !serverIcon.isEmpty {
                icon = serverIcon
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveAndConnect() async {
        working = true
        errorMessage = nil
        defer { working = false }
        do {
            try await fleet.addOrUpdateServer(
                name: name,
                icon: icon,
                endpoints: parsedEndpoints(),
                identity: probedIdentity,
                cfAccessClientId: cfClientId,
                cfAccessClientSecret: cfClientSecret,
                username: username,
                password: password
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
