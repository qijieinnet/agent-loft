import LoftKit
import SwiftUI

struct AddServerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    var editingProfile: ServerProfile? = nil

    @ViewState private var name: String = ""
    @ViewState private var icon: String = "🖥️"
    @ViewState private var primaryURLText: String = "http://127.0.0.1:8800"
    @ViewState private var lanURLText: String = ""
    @ViewState private var allowInsecureLANHTTP: Bool = false
    @ViewState private var username: String = ""
    @ViewState private var password: String = ""
    @ViewState private var cfClientId: String = ""
    @ViewState private var cfClientSecret: String = ""
    @ViewState private var showGatewayOptions: Bool = false
    @ViewState private var probedIdentity: ServerIdentity? = nil
    @ViewState private var errorMessage: String? = nil
    @ViewState private var working: Bool = false
    @ViewState private var loaded = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(editingProfile == nil ? "连接服务器" : "编辑 / 重新登录服务器").font(.headline)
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
                TextField("主地址（本机或公网 HTTPS）", text: $primaryURLText)
                TextField("局域网备用地址（可选）", text: $lanURLText)
                if hasNonLoopbackHTTP {
                    Toggle("允许非本机明文 HTTP（仅限可信局域网，绝不发送网关密钥）", isOn: $allowInsecureLANHTTP)
                        .font(.caption)
                }
                HStack {
                    TextField("名称", text: $name)
                    TextField("图标", text: $icon)
                        .frame(width: 60)
                }
                TextField("用户名（单用户可留空）", text: $username)
                SecureField("密码", text: $password)

                DisclosureGroup("网关认证（仅发送至公网 HTTPS 主地址）", isExpanded: $showGatewayOptions) {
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

                Button(editingProfile == nil ? "保存并连接" : "更新并重连") {
                    Task { await saveAndConnect() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(working || parsedEndpoints().isEmpty)
                .keyboardShortcut(.defaultAction)
            }
            .padding()
        }
        .frame(width: 480)
        .onAppear {
            guard !loaded else { return }
            loaded = true
            if let existing = editingProfile {
                name = existing.name
                icon = existing.icon.isEmpty ? "🖥️" : existing.icon
                if let primary = existing.endpoints.first(where: { $0.kind == .wan || $0.kind == .local }) ?? existing.endpoints.first {
                    primaryURLText = primary.url.absoluteString
                }
                if let lan = existing.endpoints.first(where: { $0.kind == .lan }) {
                    lanURLText = lan.url.absoluteString
                }
                allowInsecureLANHTTP = existing.allowInsecureRemoteHTTP
                cfClientId = existing.gateway.cfAccessClientId ?? ""
                showGatewayOptions = !cfClientId.isEmpty
            }
        }
    }

    private var hasNonLoopbackHTTP: Bool {
        parsedEndpoints().contains { !$0.isLoopback && !$0.isHTTPS }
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
        // Preserve any extra endpoints (e.g., overlay / Tailscale / additional LANs) from the existing profile (fixes P1-08)
        if let existing = editingProfile {
            let existingURLs = Set(list.map { $0.url.absoluteString.lowercased() })
            for ep in existing.endpoints where ep.kind == .overlay || (ep.kind != .wan && ep.kind != .local && ep.kind != .lan) {
                if !existingURLs.contains(ep.url.absoluteString.lowercased()) {
                    list.append(ep)
                }
            }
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

    private func allowedGatewayOrigins(from endpoints: [ServerEndpoint]) -> [String] {
        endpoints.filter { $0.kind == .wan && $0.isHTTPS }.map(\.canonicalOrigin)
    }

    private func probePrimary() async {
        working = true
        errorMessage = nil
        defer { working = false }
        let endpoints = parsedEndpoints()
        let tempProfile = ServerProfile(
            serverId: editingProfile?.serverId,
            trustedFingerprint: editingProfile?.trustedFingerprint,
            name: name,
            endpoints: endpoints,
            gateway: GatewayAuthConfig(
                cfAccessClientId: cfClientId.isEmpty ? nil : cfClientId,
                allowedOrigins: allowedGatewayOrigins(from: endpoints)
            ),
            allowInsecureRemoteHTTP: allowInsecureLANHTTP
        )
        let delegate = TOFUTrustDelegate(pinnedHostFingerprints: editingProfile?.trustedTLSCertFingerprints ?? [:])
        let probeSession = URLSession(configuration: .ephemeral, delegate: delegate, delegateQueue: nil)
        defer { probeSession.invalidateAndCancel() }
        do {
            let resolved = try await EndpointRaceRouter(prober: URLEndpointProber(session: probeSession)).resolve(
                profile: tempProfile,
                cfAccessClientSecret: cfClientSecret.isEmpty ? nil : cfClientSecret
            )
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
        let endpoints = parsedEndpoints()
        do {
            try await fleet.addOrUpdateServer(
                existingProfileId: editingProfile?.id,
                name: name,
                icon: icon,
                endpoints: endpoints,
                identity: probedIdentity,
                cfAccessClientId: cfClientId,
                cfAccessClientSecret: cfClientSecret,
                allowedGatewayOrigins: allowedGatewayOrigins(from: endpoints),
                allowInsecureRemoteHTTP: allowInsecureLANHTTP,
                username: username,
                password: password
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
