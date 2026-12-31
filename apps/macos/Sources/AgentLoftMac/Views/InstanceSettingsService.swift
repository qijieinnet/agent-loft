import AppKit
import LoftKit
import SwiftUI

struct InstanceService: View {
    let scope: InstanceScope
    @ViewState private var system: SettingValue = .null
    @ViewState private var loadError: String? = nil
    @ViewState private var loading = false
    @ViewState private var restarting = false
    @ViewState private var version: ServerVersionInfoDTO? = nil
    @ViewState private var versionError: String? = nil
    @ViewState private var checking = false
    @ViewState private var following = false
    @ViewState private var progress = ""

    var body: some View {
        Form {
            Section("服务端") {
                if let loadError { Text(loadError).foregroundStyle(.red) }
                if system != .null { systemDetails }
                else if loading { ProgressView("正在读取服务状态…").controlSize(.small) }
                if let versionError { Text(versionError).foregroundStyle(.red).textSelection(.enabled) }
                if checking { ProgressView("正在检查更新…").controlSize(.small) }
                else if following { ProgressView(progress).controlSize(.small) }
                else if let version { versionDetails(version) }
                serviceControls
            }
            InstanceSettingsMetrics(scope: scope)
            if system != .null || loadError != nil {
                InstanceBackup(scope: scope, state: system["backup"])
            }
        }
        .formStyle(.grouped)
        .task { await load() }
        .task { await checkVersion(refresh: false) }
        .task(id: following) { if following { await followUpgrade() } }
    }

    @ViewBuilder private var systemDetails: some View {
        LabeledContent("agent-loft", value: version?.version ?? system["version"].string ?? "—")
        LabeledContent("Node", value: system["node"].string ?? "—")
        if let time = system["uptimeMs"].double {
            let minutes = Int(exactly: (time / 60_000).rounded()) ?? 0
            let uptime = minutes >= 1440 ? "\(minutes / 1440) 天 \(minutes % 1440 / 60) 小时" :
                (minutes >= 60 ? "\(minutes / 60) 小时 \(minutes % 60) 分钟" : "\(minutes) 分钟")
            LabeledContent("已运行", value: uptime)
        }
        let manager = version?.service ?? (system["underSystemd"].bool == true ? "systemd" : nil)
        LabeledContent("运行方式", value: manager ?? (version == nil ? "请在终端重启" : "前台运行，请在终端重启"))
        if manager != nil && system["underSystemd"].bool != true {
            Text("仅 systemd 服务支持从此处重启。").font(.caption).foregroundStyle(.secondary)
        }
        if restarting { ProgressView("正在等待服务重启…").controlSize(.small) }
    }

    @ViewBuilder private func versionDetails(_ value: ServerVersionInfoDTO) -> some View {
        if let kind = value.installKind { LabeledContent("安装方式", value: kind) }
        if let pending = value.pendingVersion {
            LabeledContent("待验证版本", value: pending + (value.version == pending ? " · 正在验证" : " · 等待重启验证"))
        } else if let latest = value.latest {
            LabeledContent("最新版本", value: latest + (value.updateAvailable == true ? " · 可升级" : " · 已是最新版本"))
        } else {
            Text(value.latestError ?? "查不到最新版本").foregroundStyle(.orange).textSelection(.enabled)
        }
        if let error = value.upgradeError, value.pendingVersion == nil {
            Text(error).foregroundStyle(.red).textSelection(.enabled)
        }
        if let reason = value.reason { Text(reason).font(.caption).foregroundStyle(.secondary) }
        if value.updateAvailable == true && value.canUpgrade == true && value.service == nil {
            Text("前台运行的服务升级后需要手动重启。").font(.caption).foregroundStyle(.orange)
        }
    }

    private var serviceControls: some View {
        HStack {
            Button("刷新服务状态", systemImage: "arrow.clockwise") { Task { await load() } }
                .labelStyle(.iconOnly).disabled(loading)
            Button("检查更新") { Task { await checkVersion(refresh: true) } }.disabled(checking || following)
            if let version, let latest = version.latest, version.updateAvailable == true, version.canUpgrade == true,
               version.pendingVersion == nil, version.upgrading != true, !checking, !following, versionError == nil {
                Button("升级到 \(latest)") { upgrade(latest) }.buttonStyle(.borderedProminent)
            }
            Spacer()
            Button("重启服务", role: .destructive) { restart() }
                .disabled(system["underSystemd"].bool != true || restarting || loading || checking || following || loadError != nil)
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            let response = try await scope.client.settings(["system"])
            guard !Task.isCancelled else { return }
            system = response
            loadError = nil
        } catch { if !Task.isCancelled { loadError = error.localizedDescription } }
    }

    private func checkVersion(refresh: Bool, resume: Bool = true) async {
        checking = true
        defer { checking = false }
        do {
            let info = try await scope.fleet.fetchServerVersion(serverProfileId: scope.server, refresh: refresh)
            guard !Task.isCancelled else { return }
            version = info
            versionError = nil
            if resume && (info.upgrading == true || (info.pendingVersion != nil && info.service != nil)) {
                progress = info.upgrading == true ? "正在下载并检查新版…" : "等待服务重启验证…"
                following = true
            }
        } catch { if !Task.isCancelled { versionError = "检查更新失败：\(error.localizedDescription)" } }
    }

    private func upgrade(_ target: String) {
        let effect = version?.service == nil ? "安装后需在终端手动重启。" : "服务将自动重启，正在进行的对话可能中断。"
        scope.actions.run(confirm: "将「\(scope.profile?.name ?? "本实例")」升级到 \(target)？", detail: effect) {
            let status = try await scope.fleet.triggerServerUpgrade(serverProfileId: scope.server)
            if let error = status.error { throw InstanceIssue(error) }
            progress = "正在下载并检查新版…"
            following = true
        }
    }

    private func followUpgrade() async {
        let target = version?.pendingVersion ?? version?.latest
        var disconnected: ContinuousClock.Instant?
        while !Task.isCancelled {
            do {
                let status = try await scope.client.settings(["server", "upgrade"])
                guard !Task.isCancelled else { return }
                disconnected = nil
                if let error = status["error"].string {
                    scope.actions.error = "升级失败：\(error)"
                } else if status["upgrading"].bool == true {
                    progress = "正在下载并检查新版…"
                } else if let pending = status["pendingVersion"].string, version?.service != nil {
                    progress = pending + (status["version"].string == pending ? " 正在验证…" : " 等待重启验证…")
                } else if status["pendingVersion"].string != nil {
                    scope.actions.notice = "新版已准备好，请重启 agent-loft 后验证并启用"
                } else if let target, status["version"].string == target {
                    scope.actions.notice = "已验证并启用 \(target)"
                }
                if status["error"].string != nil || (status["upgrading"].bool != true && (status["pendingVersion"].string == nil || version?.service == nil)) {
                    await checkVersion(refresh: false, resume: false)
                    await load()
                    following = false
                    return
                }
            } catch {
                guard !Task.isCancelled else { return }
                let since = disconnected ?? ContinuousClock.now
                disconnected = since
                        guard InstancePolling.transient(error), ContinuousClock.now - since < .seconds(150) else {
                    versionError = "暂时无法查询升级结果，请恢复连接后检查更新：\(error.localizedDescription)"
                    following = false
                    return
                }
                progress = "等待服务重新连接…"
            }
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
        }
    }

    private func restart() {
        scope.actions.run(confirm: "重启服务？", detail: "\(scope.profile?.name ?? "本实例") 正在进行的对话将中断。") {
            restarting = true
            defer { restarting = false }
            _ = try await scope.client.settings(["system", "restart"], method: "POST")
            try await Task.sleep(for: .seconds(5))
            await load()
            await checkVersion(refresh: false)
        }
    }
}

enum InstanceBackupPolicy {
    static func blocksUpload(_ status: SettingValue) -> Bool {
        let config = status["config"]
        return status["last"]["encrypted"].bool != true &&
            (config["hasEncryptionPassword"].bool == true || config["allowUnencryptedRemote"].bool != true)
    }
}

private struct InstanceBackup: View {
    let scope: InstanceScope
    @ViewState var state: SettingValue
    @ViewState private var loadError: String? = nil
    @ViewState private var changes: [String: SettingValue] = [:]
    @ViewState private var password = ""
    @ViewState private var editing: InstanceBackupTarget? = nil
    @ViewState private var awaitingSync = false
    private var config: SettingValue { state["config"] }
    private var targets: [SettingValue] { config["targets"].array }
    private var enabledTargets: Bool { targets.contains { $0["enabled"].bool == true } }
    private var encrypted: Bool { config["hasEncryptionPassword"].bool == true }
    private var active: Bool { state["running"].bool == true || state["syncing"].bool == true }
    private var poll: Bool { (active || awaitingSync) && loadError == nil && !scope.actions.busy && editing == nil }

    var body: some View {
        summary
            .settingsSection("backup")
            .preference(key: SettingsDirty.self, value: !changes.isEmpty || !password.isEmpty)
            .task { if state == .null { await refresh() } }
            .task(id: poll) {
                while poll && !Task.isCancelled {
                    do { try await Task.sleep(for: .milliseconds(2500)) } catch { return }
                    await refresh()
                }
            }
        if state != .null {
            options
            Section("WebDAV / S3 远端同步") {
                if targets.isEmpty {
                    Text("尚未配置同步。可添加多个 WebDAV 或 S3 兼容存储，例如群晖、Nextcloud、AWS S3、R2 或 MinIO。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                ForEach(targets.indices, id: \.self) { i in targetRow(targets[i]) }
                Button("添加 WebDAV / S3", systemImage: "plus") { editing = .init() }
                    .disabled(targets.count >= 16 || active)
            }
            .sheet(item: $editing) { target in
                InstanceBackupTargetEditor(scope: scope, status: $state, draft: target)
            }
            let files = state["backups"].array
            if !files.isEmpty {
                Section {
                    DisclosureGroup("查看本地备份文件（\(files.count) 份）") {
                        ForEach(files.indices, id: \.self) { i in fileRow(files[i]) }
                    }
                }
            }
        }
    }

    private var summary: some View {
        Section("实例全量备份与云同步") {
            if let loadError {
                Text(loadError).foregroundStyle(.red)
                Button("重新加载备份状态") { scope.actions.run(writing: false) { await refresh() } }
            } else if state == .null { ProgressView("读取备份状态…").controlSize(.small) }
            if state != .null { backupSummary }
        }
    }

    @ViewBuilder private var backupSummary: some View {
            HStack {
                Button(state["running"].bool == true ? "备份中…" : "现在备份") { backupNow() }
                    .buttonStyle(.borderedProminent).disabled(active)
                Button(state["syncing"].bool == true ? "同步中…" : "立即同步") { sync(nil) }
                    .disabled(active || !enabledTargets || state["last"] == .null || syncBlocked)
                Spacer()
                if active { ProgressView().controlSize(.small) }
                Button("刷新备份", systemImage: "arrow.clockwise") { scope.actions.run(writing: false) { await refresh() } }.labelStyle(.iconOnly)
            }
            LabeledContent("本地归档", value: "\(state["count"].int ?? 0) 份")
            if state["last"] != .null { LabeledContent("最近备份", value: fileDetails(state["last"])) }
            Text(state["dir"].string ?? "").font(.callout.monospaced()).textSelection(.enabled)
            Text("包含 SQLite 数据库和下方所选内容，按 7 天、4 周、12 个月保留。可用 AGENT_LOFT_BACKUP_DIR 指定其他磁盘，使用 agent-loft restore <归档> 恢复。")
                .foregroundStyle(.secondary).font(.caption).textSelection(.enabled)
            if let skipped = state["skippedCount"].int, skipped > 0 { Text("上次跳过了 \(skipped) 个符号链接或临时文件。") }
            if let error = state["error"]["message"].string { Text(error).foregroundStyle(.red) }
            if !targets.isEmpty && syncBlocked {
                Text(encrypted ? "最新备份仍是明文，请点击「现在备份」生成加密归档后再同步。" : "远端同步默认要求加密。请设置口令并生成加密归档，或明确允许未加密同步。")
                    .foregroundStyle(.orange)
            }
    }

    private var syncBlocked: Bool {
        InstanceBackupPolicy.blocksUpload(state)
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
                    let insecure = target["endpoint"].string?.lowercased().hasPrefix("http://") == true
                    scope.actions.run(confirm: insecure ? "测试明文连接？" : nil, detail: "将在「\(name)」上验证读写和删除权限。HTTP 未加密，凭据可能泄露。") {
                        let result = try await scope.client.settings(["system", "backup", "test"], method: "POST", body: ["id": .string(id)])
                        scope.actions.notice = name + "：" + InstanceBackupTarget.testSummary(result)
                    }
                }
                Button("同步") { sync(target) }.disabled(state["last"] == .null || syncBlocked)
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
        let plain = !encrypted && config["allowUnencryptedRemote"].bool == true
        var detail = "将按已保存选项生成归档，同一天的归档可能被覆盖。"
        if !changes.isEmpty || !password.isEmpty { detail += "未保存的备份选项和口令不会生效。" }
        if enabledTargets {
            detail += encrypted || plain ? "完成后将自动上传并按策略轮转远端归档。" : "未设置加密口令，远端同步会被阻止。"
            if plain { detail += "将上传可能包含账号与密钥的明文归档。" }
        }
        scope.actions.run(confirm: "现在备份整个实例？", detail: detail) {
            do {
                state = try await scope.client.settings(["system", "backup"], method: "POST")
                loadError = nil
                // Archive hashing may precede the first entry in the server's active sync map.
                awaitingSync = enabledTargets && !syncBlocked && state["syncing"].bool != true
                scope.actions.notice = state["syncing"].bool == true ? "全量备份已完成，正在同步到远端" : "已完成全量备份"
            }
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
            loadError = nil
            let results = result["results"].array
            guard !results.isEmpty else { throw InstanceIssue("未找到可同步的备份或目标") }
            let failures = results.filter { $0["ok"].bool != true }.map {
                "\($0["targetName"].string ?? name)：\($0["error"].string ?? "同步失败")"
            }
            if !failures.isEmpty { throw InstanceIssue(failures.joined(separator: "\n")) }
            scope.actions.notice = "已同步至\(name)"
        }
    }

    private func save(_ patch: [String: SettingValue]) async throws {
        state = try await scope.client.settings(["system", "backup", "config"], method: "PUT", body: patch)
        loadError = nil
    }

    private func refresh() async {
        do {
            let value = try await scope.client.settings(["system", "backup"])
            guard !Task.isCancelled else { return }
            state = value
            awaitingSync = false
            loadError = nil
        } catch { if !Task.isCancelled { loadError = error.localizedDescription } }
    }
}
