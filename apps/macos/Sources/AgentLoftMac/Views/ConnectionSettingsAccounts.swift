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
    @ViewState private var registrationURL: URL? = nil
    @ViewState private var retry = false
    @ViewState private var attempt = 0

    var body: some View {
        VStack(spacing: 12) {
            Text(scan.weixin ? "扫码连接微信" : "扫码创建飞书机器人").font(.headline)
            if let image {
                Image(nsImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 215, height: 215)
                    .padding(10).background(.white).privacySensitive().accessibilityLabel("扫码授权二维码")
            }
            if let registrationURL { Link("打开飞书授权链接", destination: registrationURL) }
            Text(verbatim: status).fixedSize(horizontal: false, vertical: true)
            if verify {
                HStack {
                    SecureField("手机上显示的数字", text: $code)
                    Button("验证") { submit() }
                        .disabled(sending || !(1...12).contains(code.utf8.count) || !code.utf8.allSatisfy { (48...57).contains($0) })
                }
            }
            ConnectionCaption(scan.weixin ? "使用微信 8.0.70 以上版本扫码并在手机上确认，需已开通 ClawBot 插件。若手机提示环境存在风险，请稍后再试。" : "用飞书扫码授权。扫码人将成为机器人 Owner；停止等待不会撤回已提交的授权。")
            if retry {
                Button(loginID.isEmpty ? "重新生成二维码" : "重新查询授权状态") {
                    retry = false
                    attempt += 1
                }
            }
            Button(scan.weixin ? "取消扫码" : "停止等待") { dismiss() }.keyboardShortcut(.cancelAction)
        }
        .padding(20).frame(width: 390)
        .task(id: attempt) { await poll() }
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
            var result: SettingValue
            if loginID.isEmpty {
                status = "正在生成二维码…"
                result = try await api.settings(scan.path, method: "POST", body: scan.registration)
                guard !result.cID.isEmpty else { throw LoftAPIError.invalidResponse }
                if Task.isCancelled {
                    if scan.weixin {
                        let path = scan.path + [result.cID]
                        Task { _ = try? await api.settings(path, method: "DELETE") }
                    }
                    return
                }
                loginID = result.cID
            } else {
                status = "正在查询授权状态…"
                result = try await api.settings(scan.path + [loginID])
            }
            var displayed = ""
            while !Task.isCancelled {
                if let url = result["qrUrl"].string, url != displayed {
                    if !scan.weixin, let target = URL(string: url), target.scheme == "https", let host = target.host(),
                       ["feishu.cn", "larksuite.com"].contains(where: { host == $0 || host.hasSuffix("." + $0) }) {
                        registrationURL = target
                    }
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
                    let success = state == "already" ? "这个微信已经连接。" : "微信已连接，请在 ClawBot 里发送消息。"
                    session.run(scan.weixin ? success : "已创建飞书机器人", bootstrap: true)
                    return
                case "wait", "pending": verify = false; status = result["message"].string ?? "等待扫码…"
                case "scaned": verify = false; status = "已扫码，请在手机上确认。"
                case "need_verifycode", "verify_wrong":
                    verify = true
                    status = state == "verify_wrong" ? "数字不对，请重新输入。" : "请输入手机微信上显示的数字。"
                default:
                    loginID = ""
                    image = nil
                    registrationURL = nil
                    retry = true
                    verify = false
                    status = scan.weixin ? (result["message"].string ?? "连接失败") :
                        (["access_denied": "已拒绝授权", "expired": "二维码已过期", "timeout": "等待超时"][state] ?? "创建失败，请重新扫码。")
                    return
                }
                try await Task.sleep(for: .seconds(scan.weixin ? 2 : 3))
                result = try await api.settings(scan.path + [loginID])
            }
        } catch {
            guard !Task.isCancelled else { return }
            if case LoftAPIError.serverError(404, _) = error {
                loginID = ""
                image = nil
                registrationURL = nil
            }
            status = connectionError(error)
            verify = false
            retry = true
        }
    }
}

struct ConnectionBindings: View {
    let session: ConnectionSession
    @ViewState private var code: FeishuLinkCodeResponse? = nil
    @Environment(\.openSettingsPage) private var openPage

    var body: some View {
        let links = session.data["links"].array
        let bots = session.data["bots"].array
        Section("飞书账号") {
            if links.isEmpty && bots.isEmpty {
                if session.fleet.currentUserByServer[session.server]?.role == "admin" {
                    ConnectionCaption("请先添加飞书应用，再回来生成个人绑定码。")
                    Button("机器人管理") { openPage("feishu") }
                } else { ConnectionCaption("尚无可绑定的飞书机器人，请联系管理员添加。") }
            } else {
                ConnectionCaption("绑定后，私聊使用你的个人记忆和工具，/sessions 只列你的会话，/web 能接上你自己的 Web 会话。群聊不受影响。")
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
                                session.run(bootstrap: true) { api in
                                    let result = try await api.settings(session.path, method: "DELETE", body: ["botId": link["botId"], "openId": link["openId"]])
                                    session.notice = result["ok"].bool == true ? "已解除绑定" : "此绑定已不存在。"
                                }
                            }
                        }
                    }
                }
                ConnectionCaption("绑定码 10 分钟内有效，重新生成会使旧码失效。绑定完成后请刷新查看。")
                Button(links.isEmpty ? "生成绑定码" : "再绑一个") {
                    session.run(reload: false) { api in code = try await api.createFeishuLinkCode() }
                }
                if let code {
                    ConnectionCode(value: "/bind " + code.code, expires: Double(code.expiresAt)).id(code.code)
                    ConnectionCaption("在飞书私聊机器人（\(bots.isEmpty ? "飞书机器人" : bots.map(\.cName).joined(separator: "、"))）发送此命令。首次使用需管理员批准配对。请勿转发。")
                }
            }
        }.settingsSection("feishu").onChange(of: links) { code = nil }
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
                            session.run("微信已断开", reload: false, bootstrap: true) { api in
                                session.data = try await api.settings(session.path, method: "DELETE")
                                botDraft = nil
                                expertDraft = nil
                            }
                        }
                    }
                }
            }
        }
        .onChange(of: data) { old, updated in
            let accountChanged = updated["linked"].bool != true || old["boundAt"] != updated["boundAt"]
            if let value = botDraft, accountChanged || value == updated.cText("boundConvKey") ||
                (!value.isEmpty && !updated["bots"].array.contains { $0.cText("convKey") == value && $0["unavailable"] == .null }) { botDraft = nil }
            if let value = expertDraft, accountChanged || value == updated.cText("expert") ||
                !updated["experts"].array.contains(where: { $0.cID == value }) { expertDraft = nil }
        }
        if linked { botPicker; expertPicker }
        else { ConnectionCaption("连接微信后可绑定个人或共享 Bot 对话。").settingsSection("bot") }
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
                ConnectionCaption("绑定后直接进入所选 Bot 对话，复用其人设、记忆、状态本与定时任务。可用 /bot 切换，/detach 解绑。")
                if let issue = data["boundBotUnavailable"].string { Text(verbatim: issue).foregroundStyle(.orange) }
                Button("保存绑定") {
                    let body: [String: SettingValue] = target.map { ["botId": $0["botId"], "convKey": $0["convKey"]] } ?? ["botId": .null]
                    let previous = bots.first { $0.cText("convKey") == current }?.cText("label") ?? data["boundBotName"].string ?? "普通微信对话"
                    session.confirm("切换微信消息去向？", "将从「\(previous)」切换到「\(target?.cText("label") ?? "普通微信对话")」，原对话保留。") {
                        session.change([], body, method: "PATCH", notice: "", bootstrap: true) { result in
                            session.data = result
                            botDraft = nil
                        }
                    }
                }.disabled(draft == current || (!draft.isEmpty && (target == nil || target?["unavailable"].string != nil)))
            }
            .settingsSection("bot")
            .preference(key: SettingsDirty.self, value: draft != current)
        } else {
            ConnectionCaption("暂无可绑定的 Bot 对话。").settingsSection("bot")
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
                    session.change([], ["expert": .string(selected)], method: "PATCH", notice: "", bootstrap: true) { result in
                        session.data = result
                        expertDraft = nil
                    }
                }
            }.disabled(!valid || selected == current)
        }
        .preference(key: SettingsDirty.self, value: selected != current)
    }
}
