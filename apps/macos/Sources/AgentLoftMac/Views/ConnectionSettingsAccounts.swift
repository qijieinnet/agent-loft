import AppKit
import CoreImage.CIFilterBuiltins
import LoftKit
import SwiftUI

struct ConnectionScan: Identifiable {
    let id = UUID()
    var registration: [String: SettingValue]? = nil
    var onRegistered: (@MainActor () -> Void)? = nil
    var weixin: Bool { registration == nil }
    var path: [String] { weixin ? ["account", "weixin", "login"] : ["feishu", "register"] }
}

struct ConnectionScanSheet: View {
    let scan: ConnectionScan
    let session: ConnectionSession
    @Environment(\.dismiss) private var dismiss
    @ViewState private var code = ""
    @ViewState private var status = "正在生成二维码…"
    @ViewState private var verify = false
    @ViewState private var sending = false
    @ViewState private var image: NSImage? = nil
    @ViewState private var loginID = ""
    @ViewState private var client: LoftAPIClient? = nil

    var body: some View {
        VStack(spacing: 12) {
            Text(scan.weixin ? "扫码连接微信" : "扫码创建飞书机器人").font(.headline)
            if let image {
                Image(nsImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 215, height: 215)
                    .padding(10).background(.white).privacySensitive().accessibilityLabel("扫码授权二维码")
            }
            Text(verbatim: status).fixedSize(horizontal: false, vertical: true)
            if verify {
                HStack {
                    SecureField("手机上显示的数字", text: $code)
                    Button("验证") { submit() }
                        .disabled(sending || !(1...12).contains(code.utf8.count) || !code.utf8.allSatisfy { (48...57).contains($0) })
                }
            }
            ConnectionCaption(scan.weixin ? "使用微信 8.0.70 以上版本扫码并在手机上确认，需已开通 ClawBot 插件。若手机提示环境存在风险，请稍后再试。" : "用飞书扫码授权。扫码人将成为机器人 Owner；停止等待不会撤回已提交的授权。")
            Button(scan.weixin ? "取消扫码" : "停止等待") { dismiss() }.keyboardShortcut(.cancelAction)
        }
        .padding(20).frame(width: 390)
        .task { await poll() }
        .onDisappear {
            guard scan.weixin, !loginID.isEmpty, let client else { return }
            let path = scan.path + [loginID]
            Task { _ = try? await client.settings(path, method: "DELETE") }
        }
    }

    private func submit() {
        guard let client else { return }
        sending = true
        Task {
            defer { sending = false }
            do {
                _ = try await client.settings(scan.path + [loginID, "verify"], method: "POST", body: ["code": .string(code)])
                verify = false
                code = ""
                status = "正在验证…"
            } catch { status = connectionError(error) }
        }
    }

    private func poll() async {
        do {
            let api = try session.fleet.sessionClient(session.server)
            client = api
            var result = try await api.settings(scan.path, method: "POST", body: scan.registration)
            loginID = result.cID
            var displayed = ""
            while !Task.isCancelled {
                if let url = result["qrUrl"].string, url != displayed {
                    let filter = CIFilter.qrCodeGenerator()
                    filter.message = Data(url.utf8)
                    guard let qr = filter.outputImage,
                          let cg = CIContext().createCGImage(qr, from: qr.extent) else { throw LoftAPIError.invalidResponse }
                    image = NSImage(cgImage: cg, size: qr.extent.size)
                    displayed = url
                    code = ""
                    verify = false
                }
                let state = result.cText(scan.weixin ? "state" : "status")
                switch state {
                case "confirmed", "already", "success":
                    loginID = ""
                    dismiss()
                    scan.onRegistered?()
                    session.run(scan.weixin ? "微信已连接，请在 ClawBot 里发送消息。" : "已创建飞书机器人", bootstrap: true)
                    return
                case "wait", "pending": status = result["message"].string ?? "等待扫码…"
                case "scaned": verify = false; status = "已扫码，请在手机上确认。"
                case "need_verifycode", "verify_wrong":
                    verify = true
                    status = state == "verify_wrong" ? "数字不对，请重新输入。" : "请输入手机微信上显示的数字。"
                default:
                    loginID = ""
                    image = nil
                    verify = false
                    status = scan.weixin ? (result["message"].string ?? "连接失败") :
                        (["access_denied": "已拒绝授权", "expired": "二维码已过期", "timeout": "等待超时"][state] ?? "创建失败，请重新扫码。")
                    return
                }
                try await Task.sleep(for: .seconds(scan.weixin ? 2 : 3))
                result = try await api.settings(scan.path + [loginID])
            }
        } catch {
            if !Task.isCancelled { status = connectionError(error); image = nil; verify = false }
        }
    }
}

struct ConnectionBindings: View {
    let session: ConnectionSession
    @ViewState private var code: FeishuLinkCodeResponse? = nil

    var body: some View {
        let links = session.data["links"].array
        let bots = session.data["bots"].array
        Section("飞书账号") {
            if links.isEmpty && bots.isEmpty {
                ConnectionCaption("尚无可绑定的飞书机器人，请先由管理员在「机器人管理」添加应用。")
            } else {
                ConnectionCaption("绑定后，与机器人的私聊将使用你的个人记忆和工具，群聊不受影响。")
                ForEach(links.indices, id: \.self) { index in
                    let link = links[index]
                    HStack {
                        VStack(alignment: .leading) {
                            Text(verbatim: link.cText("botName"))
                            ConnectionCaption("\(link.cText("openIdShort")) · 绑定于 \(link["boundAt"].cTime)")
                        }
                        Spacer()
                        Button("解除绑定", role: .destructive) {
                            session.confirm("解除飞书绑定？", "与「\(link.cText("botName"))」的私聊将不再使用你的记忆和工具。", destructive: true) {
                                session.run("已解除绑定", bootstrap: true) { api in
                                    _ = try await api.unlinkFeishu(botId: link.cText("botId"), openId: link.cText("openId"))
                                }
                            }
                        }
                    }
                }
                Button(links.isEmpty ? "生成绑定码" : "再绑一个") {
                    session.run(reload: false) { api in code = try await api.createFeishuLinkCode() }
                }.disabled(bots.isEmpty)
                if let code {
                    ConnectionCode(value: "/bind " + code.code, expires: Double(code.expiresAt)).id(code.code)
                    ConnectionCaption("在飞书私聊机器人（\(bots.map(\.cName).joined(separator: "、"))）发送此命令。首次使用需管理员批准配对。请勿转发。")
                }
            }
        }.onChange(of: links) { code = nil }
    }
}

struct ConnectionWeixin: View {
    let session: ConnectionSession
    @ViewState private var botDraft: String? = nil
    @ViewState private var expertDraft: String? = nil
    private var data: SettingValue { session.data }

    var body: some View {
        let linked = data["linked"].bool == true
        Section("微信 ClawBot") {
            if linked {
                let state = data["status"].cText("state")
                let labels = ["connecting": "连接中", "connected": "已连接", "reconnecting": "重连中", "expired": "登录失效，请重新扫码", "stopped": "未运行"]
                LabeledContent(data.cText("wechatShort"), value: labels[state] ?? state)
                ConnectionCaption("绑定于 \(data["boundAt"].cTime) · 上次收到消息 \(data["lastInboundAt"].cTime)")
                if let delivery = data["status"]["delivery"].string, ["failed", "unconfirmed"].contains(delivery) {
                    Text(delivery == "failed" ? "最近一次回复未能发出" : "最近一次回复已受理，手机可能未收到。").foregroundStyle(.orange)
                }
            }
            HStack {
                Button(linked ? "重新扫码" : "扫码连接微信") {
                    if linked {
                        session.confirm("重新扫码？", "新的连接将替换原来的微信账号。") { session.scan = ConnectionScan() }
                    } else { session.scan = ConnectionScan() }
                }
                if linked {
                    Spacer()
                    Button("断开", role: .destructive) {
                        session.confirm("断开微信？", "将停止收发微信消息，手机上的 ClawBot 入口需要自行移除。", destructive: true) {
                            session.run("微信已断开") { api in
                                _ = try await api.unlinkWeixin()
                                botDraft = nil
                                expertDraft = nil
                            }
                        }
                    }
                }
            }
        }
        if linked { botPicker; expertPicker }
        Section {
            DisclosureGroup("使用说明与限制") {
                ConnectionCaption("扫码账号可使用你的记忆和工具。支持文字、图片、文件和可转文字的语音；授权与提问可回复数字。微信中可发 /bot 切换 Bot、/detach 解绑、/expert 切换专家。")
                ConnectionCaption("消息经过腾讯服务器。约 24 小时不发消息后可能无法收到主动推送；请勿频繁扫码，以免触发风控。")
            }
        }
    }

    @ViewBuilder private var botPicker: some View {
        let bots = data["bots"].array
        let current = data.cText("boundConvKey")
        let draft = botDraft ?? current
        let target = bots.first { $0.cText("convKey") == draft }
        if !bots.isEmpty || !current.isEmpty {
            Section("Bot 对话入口") {
                Picker("微信绑定 Bot", selection: Binding(get: { draft }, set: { botDraft = $0 })) {
                    Text("不绑定（普通微信对话）").tag("")
                    ForEach(bots.indices, id: \.self) { index in
                        let bot = bots[index]
                        let reason = bot["unavailable"].string
                        Text(verbatim: bot.cText("label") + (reason.map { "（不可用：\($0)）" } ?? ""))
                            .tag(bot.cText("convKey")).disabled(reason != nil)
                    }
                    if target == nil && !draft.isEmpty { Text("当前对话不可用").tag(draft).disabled(true) }
                }
                if let issue = data["boundBotUnavailable"].string { Text(verbatim: issue).foregroundStyle(.orange) }
                Button("保存绑定") {
                    let body: [String: SettingValue] = target.map { ["botId": $0["botId"], "convKey": $0["convKey"]] } ?? ["botId": .null]
                    session.confirm("切换微信消息去向？", "之后的消息将进入「\(target?.cText("label") ?? "普通微信对话")」，原对话保留。") {
                        session.change([], body, method: "PATCH", bootstrap: true) { _ in botDraft = nil }
                    }
                }.disabled(draft == current || (!draft.isEmpty && (target == nil || target?["unavailable"].string != nil)))
            }
        }
    }

    private var expertPicker: some View {
        let choices = data["experts"].array
        let current = data.cText("expert")
        let selected = expertDraft ?? current
        let valid = choices.contains { $0.cID == selected }
        return Section("普通微信对话") {
            Picker("微信专家", selection: Binding(get: { selected }, set: { expertDraft = $0 })) {
                if !valid { Text(choices.isEmpty ? "没有可用专家" : "请选择专家").tag(selected).disabled(true) }
                ForEach(choices, id: \.cID) { Text(verbatim: $0.cText("label")).tag($0.cID) }
            }.disabled(choices.isEmpty)
            if let bot = data["boundBotName"].string { ConnectionCaption("当前已绑定「\(bot)」，解绑后才会使用此专家。") }
            Button("切换并开启新会话") {
                session.confirm("切换微信专家？", "这会结束当前普通微信会话并开启新会话。") {
                    session.change([], ["expert": .string(selected)], method: "PATCH", bootstrap: true) { _ in expertDraft = nil }
                }
            }.disabled(!valid || selected == current)
        }
    }
}
