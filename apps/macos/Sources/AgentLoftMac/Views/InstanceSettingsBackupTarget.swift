import LoftKit
import SwiftUI

struct InstanceBackupTarget: Identifiable {
    private let saved: SettingValue
    let id: String
    var existingID: String? { saved["id"].string }
    var hasSecret: Bool { saved["hasSecret"].bool == true }
    var s3: Bool { kind == "s3" }
    var kind: String
    var name: String
    var endpoint: String
    var prefix: String
    var bucket: String
    var region: String
    var style: String
    var username: String
    var secret = ""
    var enabled: Bool
    var prune: Bool

    init(_ value: SettingValue = .null) {
        saved = value
        id = value["id"].string ?? UUID().uuidString
        name = value["name"].string ?? ""
        endpoint = value["endpoint"].string ?? ""
        prefix = value["prefix"].string ?? ""
        bucket = value["bucket"].string ?? ""
        region = value["region"].string ?? "us-east-1"
        style = value["pathStyle"].string ?? "auto"
        username = value["username"].string ?? ""
        kind = value["kind"].string ?? "webdav"
        enabled = value["enabled"].bool != false
        prune = value["syncPrune"].bool != false
    }

    func payload() -> [String: SettingValue] {
        func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
        var changes: [String: SettingValue] = [
            "kind": .string(kind), "name": .string(trimmed(name)), "endpoint": .string(trimmed(endpoint)),
            "prefix": .string(trimmed(prefix)), "username": .string(trimmed(username)),
            "enabled": .bool(enabled), "syncPrune": .bool(prune)
        ]
        if s3 {
            changes["bucket"] = .string(trimmed(bucket))
            changes["region"] = .string(trimmed(region))
            changes["pathStyle"] = .string(style)
        }
        changes = changes.filter { saved[$0.key] != $0.value }
        if let existingID { changes["id"] = .string(existingID) }
        if !secret.isEmpty { changes["secret"] = .string(secret) }
        return changes
    }

    // The endpoint replaces the list, but merges each entry by id; leave untouched targets opaque.
    static func replacing(_ targets: [SettingValue], id: String?, with replacement: [String: SettingValue]?) -> SettingValue {
        var result: [SettingValue] = []
        for target in targets {
            if let id, target["id"].string == id {
                if let replacement { result.append(.object(replacement)) }
            } else { result.append(.object(["id": target["id"]])) }
        }
        if id == nil, let replacement { result.append(.object(replacement)) }
        return .array(result)
    }

    static func testSummary(_ value: SettingValue) -> String {
        var details = ["连接成功，读写与删除正常"]
        if let delay = value["latencyMs"].int { details.append("\(delay) ms") }
        if let count = value["remoteCount"].int { details.append("远端 \(count) 份") }
        return details.joined(separator: " · ")
    }
}

struct InstanceBackupTargetEditor: View {
    let scope: InstanceScope
    @Binding var status: SettingValue
    @ViewState var draft: InstanceBackupTarget
    @ViewState private var actions = InstanceActions()
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Section("远端同步目标") {
                    TextField("显示名称", text: $draft.name)
                    Picker("存储类型", selection: $draft.kind) {
                        Text("WebDAV").tag("webdav")
                        Text("S3 / 兼容存储").tag("s3")
                    }.disabled(draft.existingID != nil)
                    TextField("服务地址", text: $draft.endpoint,
                              prompt: Text(draft.s3 ? "AWS 默认端点可留空" : "https://nas.example.com/dav/"))
                    TextField("目录前缀", text: $draft.prefix, prompt: Text("可选"))
                    if draft.s3 {
                        TextField("存储桶", text: $draft.bucket)
                        TextField("区域", text: $draft.region)
                        Picker("寻址方式", selection: $draft.style) {
                            Text("自动识别").tag("auto")
                            Text("Path-Style").tag("path")
                            Text("Virtual-Host").tag("virtual")
                        }
                    }
                    TextField(draft.s3 ? "Access Key ID" : "用户名", text: $draft.username)
                    SecureField(draft.s3 ? "Secret Access Key" : "密码 / 应用专用密码", text: $draft.secret,
                                prompt: Text(draft.hasSecret ? "已保存，留空不变" : "请输入密钥"))
                    if draft.hasSecret {
                        Text("更改地址、账号或存储桶后须重填密钥。").font(.caption).foregroundStyle(.secondary)
                    }
                }
                Section("同步策略") {
                    Toggle("全量备份后自动上传", isOn: $draft.enabled)
                    Toggle("同步清理远端过期备份（7 天 / 4 周 / 12 个月）", isOn: $draft.prune)
                }
            }.formStyle(.grouped)
            Divider()
            HStack {
                Button("测试连接") { submit(test: true) }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(draft.existingID == nil ? "添加目标" : "保存目标") { submit(test: false) }
                    .keyboardShortcut(.defaultAction)
                    .disabled(draft.existingID != nil && draft.payload().count == 1)
            }.padding()
        }
        .instanceFeedback(actions)
        .interactiveDismissDisabled(actions.busy)
        .frame(width: 490, height: draft.s3 ? 565 : 480)
    }

    private func submit(test: Bool) {
        let payload = draft.payload()
        let insecure = draft.endpoint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("http://")
        let detail = (insecure ? "此地址使用明文 HTTP，凭据可能泄露。" : "") + (test ? "将验证目标存储的读写删权限。" : "启用后，实例备份将自动上传，按设置清理过期归档。")
        actions.run(confirm: test && !insecure ? nil : (test ? "测试明文连接？" : "保存远端存储目标？"), detail: detail) {
            if test {
                let result = try await scope.client.settings(["system", "backup", "test"], method: "POST", body: payload)
                actions.notice = InstanceBackupTarget.testSummary(result)
            } else {
                let list = InstanceBackupTarget.replacing(status["config"]["targets"].array, id: draft.existingID, with: payload)
                status = try await scope.client.settings(["system", "backup", "config"], method: "PUT", body: ["targets": list])
                scope.actions.notice = "同步目标已保存"
                dismiss()
            }
        }
    }
}
