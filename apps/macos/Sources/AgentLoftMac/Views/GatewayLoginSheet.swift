import AppKit
import LoftKit
import SwiftUI
import WebKit

struct PendingGatewayLogin: Identifiable, Equatable {
    var id: String { "\(profile.id)::\(startURL.absoluteString)" }
    let profile: ServerProfile
    let startURL: URL
}

/// Ephemeral macOS system WebKit sheet used strictly to complete interactive Cloudflare Access /
/// reverse-proxy SSO login and capture the resulting gateway cookies (`CF_Authorization`, etc.)
/// into our isolated per-server `URLSession` + Keychain. Destroyed immediately upon completion.
struct GatewayLoginSheet: View {
    @Environment(\.dismiss) private var dismiss
    let serverName: String
    let serverIcon: String
    let startURL: URL
    let trustedCertPins: [String: String]
    let onUseServiceToken: (() -> Void)?
    let onCookiesCaptured: ([HTTPCookie]) -> Void

    @ViewState private var currentURLText: String = ""
    @ViewState private var isLoading: Bool = true
    @ViewState private var statusHint: String = "请在下方完成网关认证，完成后将自动连接"
    @ViewState private var reloadTrigger: Int = 0
    @ViewState private var completed: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text(serverIcon.isEmpty ? "🌐" : serverIcon)
                    .font(.title3)
                VStack(alignment: .leading, spacing: 2) {
                    Text("网关登录 · \(serverName)")
                        .font(.headline)
                    Text(currentURLText.isEmpty ? startURL.absoluteString : currentURLText)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer()
                if isLoading {
                    ProgressView().controlSize(.small)
                }
                if let onUseServiceToken {
                    Button("改用 Service Token") {
                        dismiss()
                        DispatchQueue.main.async {
                            onUseServiceToken()
                        }
                    }
                    .controlSize(.small)
                }
                Button {
                    reloadTrigger &+= 1
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .controlSize(.small)
                .help("重新加载服务器入口")
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)

            Divider()

            GatewayWebViewRepresentable(
                startURL: startURL,
                trustedCertPins: trustedCertPins,
                reloadTrigger: reloadTrigger,
                onStateChange: { urlText, loading in
                    currentURLText = urlText
                    isLoading = loading
                },
                onAuthenticated: { cookies in
                    guard !completed else { return }
                    completed = true
                    statusHint = "网关认证已完成，正在连接…"
                    onCookiesCaptured(cookies)
                    dismiss()
                }
            )
            .frame(minWidth: 520, minHeight: 560)

            Divider()

            HStack(spacing: 8) {
                Image(systemName: "lock.shield")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(statusHint)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .frame(width: 560, height: 660)
    }
}

private struct GatewayWebViewRepresentable: NSViewRepresentable {
    let startURL: URL
    let trustedCertPins: [String: String]
    let reloadTrigger: Int
    let onStateChange: (String, Bool) -> Void
    let onAuthenticated: ([HTTPCookie]) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            startURL: startURL,
            trustedCertPins: trustedCertPins,
            onStateChange: onStateChange,
            onAuthenticated: onAuthenticated
        )
    }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        context.coordinator.attach(webView: webView)
        webView.load(URLRequest(url: startURL))
        return webView
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {
        if context.coordinator.lastReloadTrigger != reloadTrigger {
            context.coordinator.lastReloadTrigger = reloadTrigger
            nsView.load(URLRequest(url: startURL))
        }
    }

    static func dismantleNSView(_ nsView: WKWebView, coordinator: Coordinator) {
        coordinator.stop()
        nsView.navigationDelegate = nil
        nsView.stopLoading()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        let startURL: URL
        let trustedCertPins: [String: String]
        let onStateChange: (String, Bool) -> Void
        let onAuthenticated: ([HTTPCookie]) -> Void
        var lastReloadTrigger: Int = 0

        private weak var webView: WKWebView?
        private var pollTask: Task<Void, Never>?
        private var finished = false
        private var probing = false

        init(
            startURL: URL,
            trustedCertPins: [String: String],
            onStateChange: @escaping (String, Bool) -> Void,
            onAuthenticated: @escaping ([HTTPCookie]) -> Void
        ) {
            self.startURL = startURL
            self.trustedCertPins = trustedCertPins
            self.onStateChange = onStateChange
            self.onAuthenticated = onAuthenticated
        }

        func attach(webView: WKWebView) {
            self.webView = webView
            pollTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(700))
                    guard let self, !self.finished else { break }
                    await self.checkCookiesAndProbe()
                }
            }
        }

        func stop() {
            finished = true
            pollTask?.cancel()
            pollTask = nil
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            onStateChange(webView.url?.absoluteString ?? startURL.absoluteString, true)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            onStateChange(webView.url?.absoluteString ?? startURL.absoluteString, false)
            Task { await checkCookiesAndProbe() }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            onStateChange(webView.url?.absoluteString ?? startURL.absoluteString, false)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            onStateChange(webView.url?.absoluteString ?? startURL.absoluteString, false)
        }

        func webView(
            _ webView: WKWebView,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping @MainActor (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let serverTrust = challenge.protectionSpace.serverTrust else {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            let host = challenge.protectionSpace.host.lowercased()
            if let pinned = trustedCertPins[host] {
                if let actual = TOFUTrustDelegate.leafCertificateSHA256(from: serverTrust),
                   actual == pinned {
                    completionHandler(.useCredential, URLCredential(trust: serverTrust))
                } else {
                    completionHandler(.cancelAuthenticationChallenge, nil)
                }
                return
            }
            completionHandler(.performDefaultHandling, nil)
        }

        private func checkCookiesAndProbe() async {
            guard !finished, !probing, let webView else { return }
            probing = true
            defer { probing = false }

            guard let targetHost = startURL.host()?.lowercased(), !targetHost.isEmpty else { return }
            let allCookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
            let matching = Self.matchingCookies(allCookies, forHost: targetHost)

            let hasCFAuth = matching.contains { $0.name.lowercased() == "cf_authorization" && !$0.value.isEmpty }
            let currentHost = webView.url?.host()?.lowercased()
            let currentPath = webView.url?.path ?? ""
            let returnedToOrigin = (currentHost == targetHost) && !currentPath.hasPrefix("/cdn-cgi/access/")

            guard hasCFAuth || (returnedToOrigin && !matching.isEmpty) else { return }

            // Verify that `GET /api/me` with these cookies actually passes the gateway (returns JSON, not HTML).
            let verified = await verifyGatewayPassed(cookies: matching)
            if verified {
                finished = true
                pollTask?.cancel()
                onAuthenticated(matching)
            }
        }

        private func verifyGatewayPassed(cookies: [HTTPCookie]) async -> Bool {
            guard var comps = URLComponents(url: startURL, resolvingAgainstBaseURL: false) else { return false }
            comps.path = "/api/me"
            comps.query = nil
            guard let meURL = comps.url else { return false }

            let config = URLSessionConfiguration.ephemeral
            config.httpCookieStorage?.setCookies(cookies, for: startURL, mainDocumentURL: startURL)
            let delegate = TOFUTrustDelegate(pinnedHostFingerprints: trustedCertPins)
            let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
            defer { session.invalidateAndCancel() }

            var req = URLRequest(url: meURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 5)
            req.httpMethod = "GET"
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            do {
                let (_, resp) = try await session.data(for: req)
                guard let http = resp as? HTTPURLResponse else { return false }
                let ct = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
                return (200..<300).contains(http.statusCode) && ct.contains("application/json")
            } catch {
                return false
            }
        }

        static func matchingCookies(_ cookies: [HTTPCookie], forHost host: String) -> [HTTPCookie] {
            let normalizedHost = host.lowercased()
            return cookies.filter { cookie in
                let domain = cookie.domain.lowercased()
                if domain == normalizedHost { return true }
                if domain.hasPrefix(".") {
                    let bare = String(domain.dropFirst())
                    return normalizedHost == bare || normalizedHost.hasSuffix(domain)
                }
                return normalizedHost.hasSuffix(".\(domain)")
            }
        }
    }
}

/// Interactive sheet shown when a server is running < v0.2.273 (missing M0 native protocol).
/// Allows one-click remote/local upgrade via legacy `/api/login` + `/api/server/upgrade?background=1`
/// or local Terminal upgrade.
struct LegacyServerUpgradeSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    let profile: ServerProfile

    @ViewState private var username: String = ""
    @ViewState private var password: String = ""
    @ViewState private var working: Bool = false
    @ViewState private var statusText: String = ""
    @ViewState private var errorMessage: String? = nil

    private var isLocalServer: Bool {
        profile.endpoints.contains { $0.kind == .local || $0.isLoopback }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.title2)
                    .foregroundStyle(SidebarPalette.text)
                VStack(alignment: .leading, spacing: 2) {
                    Text("升级服务端 · \(profile.icon) \(profile.name)")
                        .font(.headline)
                    Text("原生客户端需要服务端 v0.2.273 及以上版本")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }
            .padding()

            Divider()

            Form {
                if isLocalServer {
                    Section("本机快捷升级（免输密码）") {
                        HStack {
                            Text("在终端升级 ~/.local 中的 agent-loft 并重启服务")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button(working ? "升级中…" : "终端一键升级") {
                                Task { await runLocalTerminalUpgrade() }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(working)
                        }
                    }
                }

                Section("在线升级（通过服务端自带升级接口）") {
                    TextField("用户名（单用户可留空）", text: $username)
                    SecureField("服务端登录密码", text: $password)
                }

                if !statusText.isEmpty {
                    HStack(spacing: 8) {
                        if working { ProgressView().controlSize(.small) }
                        Text(statusText)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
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
                Button(working ? "正在升级…" : "登录并在线升级") {
                    Task { await runOnlineUpgrade() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(working || password.isEmpty)
                .keyboardShortcut(.defaultAction)
            }
            .padding()
        }
        .frame(width: 480)
    }

    private func runOnlineUpgrade() async {
        working = true
        errorMessage = nil
        statusText = "正在登录并触发服务端升级…"
        defer { working = false }
        do {
            try await fleet.upgradeLegacyServerOnline(
                profile: profile,
                username: username,
                password: password
            ) { msg in
                statusText = msg
            }
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
            statusText = ""
        }
    }

    private func runLocalTerminalUpgrade() async {
        working = true
        errorMessage = nil
        statusText = "正在终端中升级本机服务端…"
        defer { working = false }
        do {
            try await fleet.upgradeLocalServerInTerminal()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
            statusText = ""
        }
    }
}
