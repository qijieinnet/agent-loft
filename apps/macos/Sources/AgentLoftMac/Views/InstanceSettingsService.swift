import AppKit
import LoftKit
import SwiftUI

struct InstanceService: View {
    let scope: InstanceScope
    @ViewState private var backup = false
    @ViewState private var system: SettingValue = .null
    @ViewState private var loadError: String? = nil
    @ViewState private var restarting = false

    var body: some View {
        VStack(spacing: 0) {
            Picker("服务维护", selection: $backup) {
                Text("运行状态与升级").tag(false)
                Text("全量备份与云同步").tag(true)
            }
            .labelsHidden().pickerStyle(.segmented).padding(.horizontal).padding(.vertical, 8)
            if backup {
                InstanceBackup(scope: scope)
            } else {
                HStack {
                    if restarting { ProgressView("正在等待服务重启…").controlSize(.small) }
                    else if let loadError { Text(loadError).foregroundStyle(.red) }
                    else if system == .null { ProgressView().controlSize(.small) }
                    else {
                        let managed = system["underSystemd"].bool == true
                        Text("Node \(system["node"].string ?? "") · \(managed ? "系统服务" : "前台运行，请在终端重启")")
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("刷新服务状态", systemImage: "arrow.clockwise") { Task { await load() } }.labelStyle(.iconOnly)
                    Button("重启服务", role: .destructive) { restart() }
                        .disabled(system["underSystemd"].bool != true || restarting || loadError != nil)
                }
                .padding(.horizontal).padding(.bottom, 8)
                .task { await load() }
                AdminCenterSheet(serverProfileId: scope.server, fleet: scope.fleet, section: .system)
            }
        }
    }

    private func load() async {
        do {
            system = try await scope.client.settings(["system"])
            loadError = nil
        } catch { loadError = error.localizedDescription }
    }

    private func restart() {
        scope.actions.run(confirm: "重启服务？", detail: "\(scope.profile?.name ?? "本实例") 正在进行的对话将中断。") {
            restarting = true
            defer { restarting = false }
            _ = try await scope.client.settings(["system", "restart"], method: "POST")
            try await Task.sleep(for: .seconds(5))
            await load()
        }
    }
}

private struct InstanceBackup: View {
    let scope: InstanceScope
    @ViewState private var state: SettingValue = .null
    @ViewState private var loadError: String? = nil
    @ViewState private var changes: [String: SettingValue] = [:]
    @ViewState private var password = ""
    @ViewState private var editing: InstanceBackupTarget? = nil
    private var config: SettingValue { state["config"] }
    private var targets: [SettingValue] { config["targets"].array }
    private var enabledTargets: Bool { targets.contains { $0["enabled"].bool == true } }
    private var encrypted: Bool { config["hasEncryptionPassword"].bool == true }
    private var active: Bool { state["running"].bool == true || state["syncing"].bool == true }
    private var poll: Bool { active && loadError == nil && !scope.actions.busy && editing == nil }

    var body: some View {
        Form {
            if let loadError {
                Text(loadError).foregroundStyle(.red)
                Button("重新加载备份状态") { Task { await refresh() } }
            } else if state == .null { ProgressView("读取备份状态…").controlSize(.small) }
            if state != .null {
                summary
                options
                Section("WebDAV / S3 远端同步") {
                    ForEach(targets.indices, id: \.self) { i in targetRow(targets[i]) }
                    Button("添加 WebDAV / S3", systemImage: "plus") { editing = .init() }
                        .disabled(targets.count >= 16 || active)
                }
                if !state["backups"].array.isEmpty {
                    Section("本地备份文件") {
                        let files = state["backups"].array
                        ForEach(files.indices, id: \.self) { i in fileRow(files[i]) }
                    }
                }
            }
        }
        .formStyle(.grouped)
        .task { await refresh() }
        .task(id: poll) {
            while poll && !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(2500)) } catch { return }
                await refresh()
            }
        }
        .sheet(item: $editing) { target in
            InstanceBackupTargetEditor(scope: scope, status: $state, draft: target)
        }
    }

    private var summary: some View {
        Section("实例全量备份") {
            HStack {
                Button(state["running"].bool == true ? "备份中…" : "现在备份") { backupNow() }
                    .buttonStyle(.borderedProminent).disabled(active)
                Button(state["syncing"].bool == true ? "同步中…" : "立即同步") { sync(nil) }
                    .disabled(active || !enabledTargets || state["last"] == .null)
                Spacer()
                if active { ProgressView().controlSize(.small) }
                Button("刷新备份", systemImage: "arrow.clockwise") { scope.actions.run { await refresh() } }.labelStyle(.iconOnly)
            }
            LabeledContent("本地归档", value: "\(state["count"].int ?? 0) 份")
            if state["last"] != .null { LabeledContent("最近备份", value: fileDetails(state["last"])) }
            Text(state["dir"].string ?? "").font(.callout.monospaced()).textSelection(.enabled)
            Text("按 7 天、4 周、12 个月保留。在服务端使用 agent-loft restore <归档> 恢复。")
                .foregroundStyle(.secondary).font(.caption).textSelection(.enabled)
            if let skipped = state["skippedCount"].int, skipped > 0 { Text("上次跳过了 \(skipped) 个符号链接或临时文件。") }
            if let error = state["error"]["message"].string { Text(error).foregroundStyle(.red) }
            if enabledTargets && !encrypted && config["allowUnencryptedRemote"].bool != true {
                Text("远端同步默认要求加密。请先设置口令并生成加密归档。").foregroundStyle(.orange)
            }
        }
    }

    private func option(_ key: String) -> Binding<Bool> {
        Binding(get: { (changes[key] ?? config[key]).bool == true }, set: { on in
            changes[key] = config[key].bool == on ? nil : .bool(on)
        })
    }

    private var options: some View {
        Section("备份内容与加密") {
            Toggle("每日自动全量备份", isOn: option("enabled"))
            Toggle("本地备忘录", isOn: option("includeMemos"))
            Toggle("同时备份回收站", isOn: option("includeMemoTrash")).disabled(!option("includeMemos").wrappedValue)
            Toggle("实例核心配置（用户、专家、技能、MCP、定时任务等）", isOn: option("includeConfig"))
            Toggle("资料库与上传附件", isOn: option("includeUploads"))
            Toggle("允许未加密归档同步到远端", isOn: option("allowUnencryptedRemote"))
            SecureField("归档加密口令", text: $password, prompt: Text(encrypted ? "已启用 AES-256-GCM，留空不变" : "6 至 256 个字符"))
            Text("新口令仅用于将来的归档，请妥善保管，遗忘后无法恢复。")
                .font(.caption).foregroundStyle(.secondary)
            HStack {
                Button("保存备份选项") { saveOptions() }.disabled(changes.isEmpty && password.isEmpty)
                if encrypted {
                    Button("关闭加密", role: .destructive) {
                        scope.actions.run("后续备份将不再加密", confirm: "清除备份加密口令？", detail: "新备份可能含有明文配置与密钥。已生成的加密归档不受影响。") {
                            try await save(["clearEncryptionPassword": .bool(true)])
                            password = ""
                        }
                    }
                }
            }
        }.disabled(active)
    }

    private func saveOptions() {
        var patch = changes.filter { config[$0.key] != $0.value }
        if !password.isEmpty {
            guard (6...256).contains(password.utf16.count) else { scope.actions.error = "口令须为 6 至 256 个字符"; return }
            patch["encryptionPassword"] = .string(password)
        }
        guard !patch.isEmpty else { changes = [:]; return }
        let plain = patch["allowUnencryptedRemote"] == .bool(true)
        let warning = plain ? "未加密归档可能包含账号、配置和密钥，仅应同步到可信私有存储。" : "仅对后续备份生效，已生成的归档不变。"
        scope.actions.run(password.isEmpty ? "备份选项已保存" : "已保存，请点击「现在备份」生成加密归档", confirm: "更改备份选项？", detail: warning) {
            try await save(patch)
            changes = [:]
            password = ""
        }
    }

    private func targetRow(_ target: SettingValue) -> some View {
        let id = target["id"].string ?? ""
        let name = target["name"].string ?? ""
        let kind = target["kind"].string == "s3" ? "S3 · \(target["bucket"].string ?? "")" : "WebDAV"
        let syncState = state["sync"][id]
        return VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text(name).fontWeight(.medium)
                Spacer()
                Button("测试") {
                    scope.actions.run {
                        let result = try await scope.client.settings(["system", "backup", "test"], method: "POST", body: ["id": .string(id)])
                        scope.actions.notice = InstanceBackupTarget.testSummary(result)
                    }
                }
                Button("同步") { sync(target) }.disabled(state["last"] == .null)
                Button("编辑") { editing = .init(target) }
                Button("删除", role: .destructive) {
                    scope.actions.run("已移除远端目标", confirm: "移除「\(name)」？", detail: "不会删除远端已上传的文件。") {
                        try await save(["targets": InstanceBackupTarget.replacing(targets, id: id, with: nil)])
                    }
                }
            }.controlSize(.small).disabled(active)
            Text("\(kind) · \(target["enabled"].bool == true ? "自动同步" : "已暂停") · \(target["syncPrune"].bool == true ? "自动轮转" : "仅上传")")
            Text((target["endpoint"].string ?? "") + (target["prefix"].string ?? "")).textSelection(.enabled)
            if let error = syncState["lastError"].string { Text(error).foregroundStyle(.red) }
            else if let timestamp = syncState["lastSyncAt"].double {
                Text("上次同步：\(date(timestamp)) · \(syncState["lastFile"].string ?? "")")
                if let count = syncState["remoteCount"].int { Text("远端 \(count) 份") }
            } else { Text("尚未同步") }
        }.font(.callout)
    }

    private func fileRow(_ file: SettingValue) -> some View {
        let name = file["name"].string ?? ""
        return HStack {
            VStack(alignment: .leading, spacing: 4) {
                Text(name).textSelection(.enabled)
                Text(fileDetails(file)).foregroundStyle(.secondary).font(.caption)
            }
            Spacer()
            Button("下载") {
                let panel = NSSavePanel()
                panel.nameFieldStringValue = (name as NSString).lastPathComponent
                panel.message = file["encrypted"].bool == true ? "保存加密备份" : "归档未加密，可能含有账号和密钥，请保存至安全位置。"
                guard panel.runModal() == .OK, let destination = panel.url else { return }
                scope.actions.run("已下载 \(name)") {
                    try await scope.client.downloadInstanceBackup(named: name, to: destination)
                }
            }
        }
    }

    private func date(_ milliseconds: Double) -> String {
        Date(timeIntervalSince1970: milliseconds / 1000).formatted(date: .abbreviated, time: .shortened)
    }

    private func fileDetails(_ file: SettingValue) -> String {
        var parts = [file["format"].string == "full" ? "全量" : "仅数据库", file["encrypted"].bool == true ? "已加密" : "未加密"]
        if let bytes = file["size"].int { parts.append(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)) }
        if let at = file["at"].double { parts.append(date(at)) }
        return parts.joined(separator: " · ")
    }

    private func backupNow() {
        let detail = enabledTargets ? "将按已保存选项打包实例，并同步到已启用的远端目标。" : "将按已保存的备份选项生成归档。"
        scope.actions.run("已完成全量备份", confirm: "现在备份整个实例？", detail: detail) {
            do { state = try await scope.client.settings(["system", "backup"], method: "POST") }
            catch { await refresh(); throw error }
        }
    }

    private func sync(_ target: SettingValue?) {
        let name = target?["name"].string ?? "全部已启用目标"
        let warning = state["last"]["encrypted"].bool == true ? "" : "最新归档未加密，可能包含密钥。"
        scope.actions.run(confirm: "同步至\(name)？", detail: warning + "将上传最新备份，并按各目标的轮转策略清理过期归档。") {
            var body: [String: SettingValue] = ["force": .bool(true)]
            if let target { body["targetId"] = target["id"] }
            let result: SettingValue
            do { result = try await scope.client.settings(["system", "backup", "sync"], method: "POST", body: body) }
            catch { await refresh(); throw error }
            state = result["status"]
            let results = result["results"].array
            guard !results.isEmpty else { throw InstanceIssue("未找到可同步的备份或目标") }
            if let failed = results.first(where: { $0["ok"].bool != true }) {
                throw InstanceIssue(failed["error"].string ?? "同步失败")
            }
            scope.actions.notice = "已同步至\(name)"
        }
    }

    private func save(_ patch: [String: SettingValue]) async throws {
        state = try await scope.client.settings(["system", "backup", "config"], method: "PUT", body: patch)
    }

    private func refresh() async {
        do {
            let value = try await scope.client.settings(["system", "backup"])
            guard !Task.isCancelled else { return }
            state = value
            loadError = nil
        } catch { if !Task.isCancelled { loadError = error.localizedDescription } }
    }
}
