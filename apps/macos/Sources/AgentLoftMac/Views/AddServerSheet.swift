import LoftKit
import SwiftUI

/// Pure, testable endpoint & gateway-origin editor for Add/Edit Server sheet (fixes P0-01 & P1-08).
enum ServerEndpointEditor {
    static func normalizedURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withScheme = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        return URL(string: withScheme)
    }

    static func isLoopback(_ url: URL) -> Bool {
        guard let host = url.host()?.lowercased() else { return false }
        return host == "127.0.0.1" || host == "localhost" || host == "::1"
    }

    /// Populates form fields without converting LAN-only or Overlay-only profiles into WAN primary endpoints.
    /// Prefers `.wan` over `.local` when a merged profile contains both, so editing never hides WAN or wipes gateway origins.
    static func initialFormFields(for existing: ServerProfile?) -> (primaryURLText: String, lanURLText: String) {
        guard let existing else {
            return ("http://127.0.0.1:8800", "")
        }
        let primary = (existing.endpoints.first(where: { $0.kind == .wan })
            ?? existing.endpoints.first(where: { $0.kind == .local }))?.url.absoluteString ?? ""
        let lan = existing.endpoints.first(where: { $0.kind == .lan })?.url.absoluteString ?? ""
        return (primary, lan)
    }

    /// Updates primary & first LAN endpoints in-place while preserving ALL original IDs, kinds, labels, priorities, and extra endpoints.
    static func buildEndpoints(primaryURLText: String, lanURLText: String, existing: ServerProfile?) -> [ServerEndpoint] {
        let primaryURL = normalizedURL(primaryURLText)
        let lanURL = normalizedURL(lanURLText)

        if let existing {
            var updated = existing.endpoints
            let primaryIndex = updated.firstIndex(where: { $0.kind == .wan })
                ?? updated.firstIndex(where: { $0.kind == .local })
            if let primaryURL {
                let kind: EndpointKind = isLoopback(primaryURL) ? .local : .wan
                if let idx = primaryIndex {
                    let prev = updated[idx]
                    updated[idx] = ServerEndpoint(id: prev.id, kind: kind, url: primaryURL, label: prev.label, priority: prev.priority)
                } else {
                    updated.insert(ServerEndpoint(kind: kind, url: primaryURL), at: 0)
                }
            } else if let idx = primaryIndex, updated.count > 1 {
                updated.remove(at: idx)
            }

            let lanIndex = updated.firstIndex(where: { $0.kind == .lan })
            if let lanURL {
                if let idx = lanIndex {
                    let prev = updated[idx]
                    updated[idx] = ServerEndpoint(id: prev.id, kind: .lan, url: lanURL, label: prev.label, priority: prev.priority)
                } else {
                    updated.append(ServerEndpoint(kind: .lan, url: lanURL))
                }
            } else if let idx = lanIndex, updated.count > 1, updated.filter({ $0.kind == .lan }).count == 1 {
                updated.remove(at: idx)
            }
            return updated
        }

        var list: [ServerEndpoint] = []
        if let url = primaryURL {
            let kind: EndpointKind = isLoopback(url) ? .local : .wan
            list.append(ServerEndpoint(kind: kind, url: url))
        }
        if let lan = lanURL {
            list.append(ServerEndpoint(kind: .lan, url: lan))
        }
        return list
    }

    /// Authorizes ONLY the explicitly configured primary HTTPS WAN origin — NEVER secondary/backup WAN endpoints (fixes P0-01).
    static func allowedGatewayOrigins(primaryURLText: String) -> [String] {
        guard let url = normalizedURL(primaryURLText), !isLoopback(url) else {
            return []
        }
        let ep = ServerEndpoint(kind: .wan, url: url)
        guard ep.isHTTPS else { return [] }
        return [ep.canonicalOrigin]
    }

    /// Returns true ONLY when the edited form still targets the exact same single authorized HTTPS WAN origin
    /// AND the exact same CF-Access-Client-Id as `existing`. Changing the host or Client ID strictly forbids
    /// reusing the stored Keychain secret during probe (fixes P0-01).
    static func canReuseStoredCFSecret(
        existing: ServerProfile?,
        candidatePrimaryURLText: String,
        candidateClientId: String
    ) -> Bool {
        guard let existing else { return false }
        let existingOrigins = existing.runtimeScopedGateway().allowedOrigins.map { $0.lowercased() }
        let candidateOrigins = allowedGatewayOrigins(primaryURLText: candidatePrimaryURLText).map { $0.lowercased() }
        guard existingOrigins.count == 1, existingOrigins == candidateOrigins else { return false }
        let oldClientId = (existing.gateway.cfAccessClientId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let newClientId = candidateClientId.trimmingCharacters(in: .whitespacesAndNewlines)
        return !oldClientId.isEmpty && oldClientId == newClientId
    }
}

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
    @ViewState private var pendingCertPin: (host: String, fingerprint: String, kind: TOFUTrustDelegate.ObservedTLSIssueKind)? = nil
    @ViewState private var trustedCertPins: [String: String] = [:]
    @ViewState private var gatewayLoginURL: URL? = nil
    @ViewState private var capturedGatewayCookies: [HTTPCookie] = []
    @ViewState private var showGatewayWebSheet: Bool = false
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

            if editingProfile == nil, let plan = fleet.legacyImportPlan, plan.hasImportableServers {
                HStack(spacing: 8) {
                    Image(systemName: "square.and.arrow.down.on.square.fill")
                        .foregroundStyle(SidebarPalette.text)
                    Text("检测到旧版桌面端有 \(plan.importableCandidates.count) 台服务器")
                        .font(.caption)
                    Spacer()
                    Button("一键导入") {
                        dismiss()
                        DispatchQueue.main.async {
                            fleet.showLegacyImportSheet = true
                        }
                    }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(SidebarPalette.text.opacity(0.1))
                Divider()
            }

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

                if let pin = pendingCertPin {
                    VStack(alignment: .leading, spacing: 6) {
                        if case .certificateValidationFailed(let reason) = pin.kind {
                            Label("\(reason)（\(pin.host)）", systemImage: "exclamationmark.shield.fill")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.red)
                            Text("SHA-256：\(pin.fingerprint)")
                                .font(.caption2.monospaced())
                                .textSelection(.enabled)
                        } else {
                            let title = pin.kind == .pinnedFingerprintMismatch
                                ? "服务器 TLS 证书指纹已变更（\(pin.host)），请核对指纹谨防中间人攻击"
                                : "检测到未受信任的 TLS 证书（\(pin.host)）"
                            Label(title, systemImage: pin.kind == .pinnedFingerprintMismatch ? "exclamationmark.shield.fill" : "lock.shield")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(pin.kind == .pinnedFingerprintMismatch ? .red : .orange)
                            Text("SHA-256：\(pin.fingerprint)")
                                .font(.caption2.monospaced())
                                .textSelection(.enabled)
                            Button(pin.kind == .pinnedFingerprintMismatch ? "更新信任指纹并继续" : "信任此指纹并继续") {
                                trustedCertPins[pin.host.lowercased()] = pin.fingerprint.lowercased()
                                pendingCertPin = nil
                                errorMessage = nil
                                Task { await probePrimary() }
                            }
                            .controlSize(.small)
                            .buttonStyle(.borderedProminent)
                        }
                    }
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 8).fill((pin.kind == .untrustedCertificate ? Color.orange : Color.red).opacity(0.1)))
                }

                if let identity = probedIdentity, identity.protocolVersion < 1 {
                    VStack(alignment: .leading, spacing: 6) {
                        Label("检测到旧版服务端（低于 v0.2.273）", systemImage: "arrow.up.circle.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.orange)
                        Text("原生客户端需要服务端 v0.2.273+ 的原生协议接口，可一键升级后自动连接。")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        if let existing = editingProfile {
                            Button("一键升级服务端") {
                                dismiss()
                                DispatchQueue.main.async {
                                    fleet.pendingServerUpgradeProfile = existing
                                }
                            }
                            .controlSize(.small)
                            .buttonStyle(.borderedProminent)
                        }
                    }
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Color.orange.opacity(0.1)))
                }

                if let gwURL = gatewayLoginURL {
                    VStack(alignment: .leading, spacing: 6) {
                        Label("需要完成网关登录（如 Cloudflare Access）", systemImage: "person.badge.shield.checkmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.orange)
                        HStack(spacing: 8) {
                            Button("打开网关登录窗口") {
                                showGatewayWebSheet = true
                            }
                            .controlSize(.small)
                            .buttonStyle(.borderedProminent)
                            Button("或填写 Service Token") {
                                showGatewayOptions = true
                            }
                            .controlSize(.small)
                        }
                        Text(gwURL.absoluteString)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                    }
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Color.orange.opacity(0.1)))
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
        .sheet(isPresented: $showGatewayWebSheet) {
            if let gwURL = gatewayLoginURL {
                GatewayLoginSheet(
                    serverName: name.isEmpty ? (gwURL.host() ?? "服务器") : name,
                    serverIcon: icon,
                    startURL: gwURL,
                    trustedCertPins: trustedCertPins,
                    onUseServiceToken: {
                        showGatewayOptions = true
                    },
                    onCookiesCaptured: { cookies in
                        // Stage captured cookies in the sheet until user explicitly clicks Save (fixes P2-02);
                        // never mutate live session or Keychain cookies if the user cancels editing.
                        capturedGatewayCookies = cookies
                        gatewayLoginURL = nil
                        errorMessage = nil
                        Task { await probePrimary() }
                    }
                )
            }
        }
        .onAppear {
            guard !loaded else { return }
            loaded = true
            let fields = ServerEndpointEditor.initialFormFields(for: editingProfile)
            primaryURLText = fields.primaryURLText
            lanURLText = fields.lanURLText
            if let existing = editingProfile {
                name = existing.name
                icon = existing.icon.isEmpty ? "🖥️" : existing.icon
                allowInsecureLANHTTP = existing.allowInsecureRemoteHTTP
                cfClientId = existing.gateway.cfAccessClientId ?? ""
                trustedCertPins = existing.trustedTLSCertFingerprints
                showGatewayOptions = !cfClientId.isEmpty
            }
        }
    }

    private var hasNonLoopbackHTTP: Bool {
        parsedEndpoints().contains { !$0.isLoopback && !$0.isHTTPS }
    }

    private func parsedEndpoints() -> [ServerEndpoint] {
        ServerEndpointEditor.buildEndpoints(
            primaryURLText: primaryURLText,
            lanURLText: lanURLText,
            existing: editingProfile
        )
    }

    private func allowedGatewayOrigins() -> [String] {
        ServerEndpointEditor.allowedGatewayOrigins(primaryURLText: primaryURLText)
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
                allowedOrigins: allowedGatewayOrigins()
            ),
            allowInsecureRemoteHTTP: allowInsecureLANHTTP
        )
        let delegate = TOFUTrustDelegate(pinnedHostFingerprints: trustedCertPins)
        let cfg = URLSessionConfiguration.ephemeral
        if let existingId = editingProfile?.id {
            fleet.restoreGatewayCookies(forProfileId: existingId, into: cfg.httpCookieStorage)
        }
        for cookie in capturedGatewayCookies {
            cfg.httpCookieStorage?.setCookie(cookie)
        }
        let probeSession = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
        defer { probeSession.invalidateAndCancel() }
        let effectiveCFSecret: String?
        if !cfClientSecret.isEmpty {
            effectiveCFSecret = cfClientSecret
        } else if let existing = editingProfile,
                  ServerEndpointEditor.canReuseStoredCFSecret(
                    existing: existing,
                    candidatePrimaryURLText: primaryURLText,
                    candidateClientId: cfClientId
                  ) {
            effectiveCFSecret = fleet.loadBoundCFSecret(for: existing)
        } else {
            effectiveCFSecret = nil
        }
        do {
            let resolved = try await EndpointRaceRouter(prober: URLEndpointProber(session: probeSession)).resolveWithDiagnostics(
                profile: tempProfile,
                cfAccessClientSecret: effectiveCFSecret
            )
            pendingCertPin = nil
            gatewayLoginURL = nil
            probedIdentity = resolved.identity
            if name.isEmpty, let serverName = resolved.identity.name {
                name = serverName
            }
            if let serverIcon = resolved.identity.icon, !serverIcon.isEmpty {
                icon = serverIcon
            }
        } catch EndpointProbeError.gatewayLoginRequired(let gwURL) {
            gatewayLoginURL = gwURL
            errorMessage = nil
        } catch let failure as EndpointRaceFailure {
            if let gwURL = failure.gatewayLoginURL {
                gatewayLoginURL = gwURL
            }
            for ep in endpoints where ep.isHTTPS {
                if let host = ep.url.host()?.lowercased(),
                   failure.tlsFailedHosts.contains(host),
                   let issue = failure.tlsIssuesByHost[host] ?? delegate.lastObservedIssue(forHost: host),
                   trustedCertPins[host] != issue.fingerprint.lowercased() {
                    pendingCertPin = (host: host, fingerprint: issue.fingerprint, kind: issue.kind)
                    break
                }
            }
            errorMessage = failure.gatewayLoginURL == nil ? failure.localizedDescription : nil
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
                allowedGatewayOrigins: allowedGatewayOrigins(),
                trustedTLSCertFingerprints: trustedCertPins,
                allowInsecureRemoteHTTP: allowInsecureLANHTTP,
                initialGatewayCookies: capturedGatewayCookies,
                username: username,
                password: password
            )
            dismiss()
        } catch EndpointProbeError.gatewayLoginRequired(let gwURL) {
            gatewayLoginURL = gwURL
            errorMessage = nil
        } catch let tlsErr as LoftTLSUntrustedError {
            pendingCertPin = (host: tlsErr.host, fingerprint: tlsErr.fingerprint, kind: tlsErr.kind)
            errorMessage = tlsErr.localizedDescription
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
