import LoftKit
import SwiftUI

struct ConnectionMemoPlan {
    struct Row: Identifiable {
        let id: String
        let name: String
        let detail: String
        let direction: String
        let locked: Bool
        let reusableKey: String?
    }
    let linkID: String
    let title: String
    let rows: [Row]
    let existing: Bool
    private(set) var selected = Set<String>()
    private(set) var reuse: [String: String] = [:]

    init(state: SettingValue, linkID: String, preview: SettingValue) {
        self.linkID = linkID
        title = linkID.isEmpty ? "选择中转范围" : "同步预览 · " + (state["links"].array.first { $0.cID == linkID }?.cName ?? linkID)
        let routes = state["routes"].array
        let route = routes.first { $0.cText("linkId") == linkID }
        existing = route != nil
        let other = routes.filter { $0.cText("linkId") != linkID }
        let lockedAll = other.contains { $0["keys"] == .null }
        let lockedKeys = Set(other.flatMap { $0["keys"].cStrings })
        let current = Set(route?["keys"].cStrings ?? [])
        let local = preview["local"].array
        let remote = preview["remote"].array
        var localByKey: [String: SettingValue] = [:], remoteByKey: [String: SettingValue] = [:]
        var keys: [String] = []
        for item in local {
            let key = item.cText("key")
            if localByKey.updateValue(item, forKey: key) == nil { keys.append(key) }
        }
        for item in remote {
            let key = item.cText("key")
            if remoteByKey.updateValue(item, forKey: key) == nil && localByKey[key] == nil { keys.append(key) }
        }
        let names = Dictionary(grouping: keys, by: { (localByKey[$0] ?? remoteByKey[$0])?.cName ?? "" })
        var choices: [Row] = []
        for key in keys {
            let l = localByKey[key], r = remoteByKey[key]
            let name = (l ?? r)?.cName ?? ""
            let duplicate = (names[name]?.count ?? 0) > 1
            let locked = lockedAll || lockedKeys.contains(key)
            let direction = linkID.isEmpty ? "中转" : (l == nil ? "下载" : (r == nil ? "上传" : "双向"))
            var details = [locked ? "使用其他通道" : direction]
            for (label, item) in [("本机", l), ("中转", r)] {
                if let item {
                    let skipped = item["skipped"].int ?? 0
                    details.append("\(label) \(item["files"].int ?? 0) 个文件" + (skipped > 0 ? "，跳过 \(skipped) 项" : ""))
                }
            }
            var reuseKey: String?
            if duplicate {
                details.append("同名独立库 · \(key.prefix(8))")
                if !locked && l == nil && remote.filter({ $0.cName == name }).count == 1 {
                    let matches = local.filter { $0.cName == name && $0["reusable"].bool == true }
                    if matches.count == 1, let candidate = matches.first?.cText("key"), !lockedKeys.contains(candidate) {
                        reuseKey = candidate
                    }
                }
            }
            choices.append(Row(id: key, name: name, detail: details.joined(separator: " · "), direction: direction, locked: locked, reusableKey: reuseKey))
            if !locked && (route == nil ? !duplicate : (route?["keys"] == .null || current.contains(key))) { selected.insert(key) }
        }
        rows = choices
    }

    func disabled(_ row: Row) -> Bool { row.locked || reuse.values.contains(row.id) }
    mutating func choose(_ row: Row, _ enabled: Bool) {
        guard !disabled(row) else { return }
        if enabled { selected.insert(row.id) }
        else { selected.remove(row.id); reuse.removeValue(forKey: row.id) }
    }
    mutating func reuseEmpty(_ row: Row, _ enabled: Bool) {
        guard let local = row.reusableKey, selected.contains(row.id) else { return }
        if enabled { selected.remove(local); reuse[row.id] = local }
        else { reuse.removeValue(forKey: row.id) }
    }
    var body: [String: SettingValue] {
        let keys = rows.filter { selected.contains($0.id) }.map { SettingValue.string($0.id) }
        let bindings = reuse.map { remote, local in SettingValue.object(["remote": .string(remote), "local": .string(local)]) }
        return ["linkId": .string(linkID), "keys": .array(keys), "reuse": .array(bindings)]
    }
    var counts: String {
        var labels = ["已选 \(selected.count) 个库"]
        if !linkID.isEmpty {
            for direction in ["上传", "下载", "双向"] {
                labels.append("\(direction) \(rows.filter { selected.contains($0.id) && $0.direction == direction }.count)")
            }
        }
        return labels.joined(separator: " · ")
    }
}

struct ConnectionMemoSync: View {
    let session: ConnectionSession
    @Environment(\.openSettingsPage) private var openPage
    @ViewState private var plan: ConnectionMemoPlan? = nil
    @ViewState private var refreshed = false
    private var state: SettingValue { session.data }
    private var relay: Bool { state.cText("mode") == "relay" }
    private var enabled: Bool { state.cText("mode") != "off" }
    private var links: [SettingValue] { state["links"].array }
    private var conflicts: [SettingValue] { state["conflicts"].array }
    private var progressing: Bool { state["progress"] != .null }
    private var polling: Bool { progressing && conflicts.isEmpty && plan == nil && !session.busy }

    var body: some View {
        Group {
            if let plan = Binding($plan) {
                ConnectionMemoPicker(session: session, plan: plan) { self.plan = nil }
            } else {
                if enabled {
                    summary.task(id: polling) { await pollProgress() }
                    if relay { peers }
                    issues
                }
                if !relay {
                    channels.onAppear {
                        if !refreshed && !links.isEmpty && !progressing {
                            refreshed = true
                            refreshLinks()
                        }
                    }
                }
                if !enabled {
                    Section("让其他实例连接本机") {
                        HStack {
                            Button("设为备忘录中转") { preview("") }
                            Button("管理配对码") { openPage("links") }
                        }
                    }
                }
                Section {
                    ConnectionCaption("仅同步内置本地库，包括目录、回收站及清空操作。单文件上限 12 MiB。WebDAV 和 S3 直接使用远端存储。")
                    if enabled {
                        Button("重置同步模式", role: .destructive) {
                            session.confirm("重置备忘录同步模式？", "停止所有库的同步，清除进度和冲突记录。本地文件与配对通道保留。", destructive: true) {
                                session.change(["reset"], notice: "已重置备忘录同步")
                            }
                        }
                    }
                }
            }
        }
    }

    private func pollProgress() async {
        guard polling else { return }
        do {
            let api = try session.fleet.sessionClient(session.server)
            while polling {
                try await Task.sleep(for: .milliseconds(1200))
                let updated = try await api.settings(session.path)
                if !Task.isCancelled && polling { session.data = updated }
            }
        } catch { if !Task.isCancelled { session.failure = connectionError(error) } }
    }

    private func vault(_ key: String) -> String {
        state["localVaults"].array.first { $0.cKey == key }?.cName ?? String(key.prefix(8))
    }

    private var summary: some View {
        Section(relay ? "本实例作为中转" : "本机与中转双向同步") {
            if progressing {
                let progress = state["progress"]
                Text("同步中 · 已提交 \(progress["sent"].int ?? 0) 项，已检查 \(progress["received"].int ?? 0) 项")
            }
            ConnectionCaption("\(relay ? "上次检查" : "上次成功通信") \(state[relay ? "lastScan" : "lastSync"].cTime) · 待发送 \(state["pending"].int ?? 0) · 冲突 \(conflicts.count) · 跳过 \(state["skipped"].array.count)")
            if let error = state["error"].string { Text(verbatim: error).foregroundStyle(.red) }
            Button(relay ? "检查本机变更" : "立即同步") { session.syncNow() }.disabled(progressing)
            ForEach(state["routes"].array, id: \.memoLinkID) { route in
                let name = links.first { $0.cID == route.memoLinkID }?.cName ?? "本机"
                let names = route["keys"].cStrings.map(vault).joined(separator: "、")
                let description = route["keys"] == .null ? "全部本地库（含后续新建）" : (names.isEmpty ? "未选择" : names)
                VStack(alignment: .leading) {
                    Text(verbatim: "\(name) · \(description)")
                    if !relay { ConnectionCaption("上次成功 \(route["lastSync"].cTime)") }
                    if let error = route["error"].string { Text(verbatim: error).foregroundStyle(.red) }
                }
            }
        }
    }

    private var peers: some View {
        Section("已授权实例（\(state["peers"].array.count)）") {
            ForEach(state["peers"].array, id: \.cDevice) { peer in
                VStack(alignment: .leading) {
                    Text(verbatim: "\(peer.cName)（\(peer.cDevice.prefix(8))）")
                    ConnectionCaption("最近推送 \(peer["pushed"].cTime) · 最近拉取 \(peer["pulled"].cTime) · 已确认进度 \(peer["cursor"].int ?? 0)")
                }
            }
            HStack {
                Button("管理配对与权限") { openPage("links") }
                Button("调整中转范围") { preview("") }
            }
        }
    }

    @ViewBuilder private var issues: some View {
        let skipped = state["skipped"].array
        if !skipped.isEmpty {
            Section("已跳过的文件") {
                ForEach(skipped.indices, id: \.self) { i in
                    let item = skipped[i]
                    ConnectionCaption("\(vault(item.cText("vaultKey"))) / \(item.cText("path")) · \(item.cText("reason"))")
                }
            }
        }
        ForEach(conflicts, id: \.memoConflictID) { conflict in
            ConnectionMemoConflict(session: session, conflict: conflict)
        }
    }

    private var channels: some View {
        Section("选择中转服务器") {
            if links.isEmpty { ConnectionCaption("请先在中转生成配对码，再到「实例通道」添加通道。") }
            ForEach(links, id: \.cID) { link in
                HStack {
                    VStack(alignment: .leading) {
                        Text(verbatim: link.cName)
                        ConnectionCaption(link.cText("url"))
                    }
                    Spacer()
                    if link["authorized"].bool == true {
                        let exists = state["routes"].array.contains { $0.memoLinkID == link.cID }
                        Button(exists ? "调整同步范围" : "选择笔记库") { preview(link.cID) }
                    } else { ConnectionCaption("请在中转端授权备忘录同步。") }
                }
            }
            HStack {
                Button("刷新通道权限") { refreshLinks() }.disabled(links.isEmpty)
                Button("管理实例通道") { openPage("links") }
            }
        }
    }

    private func refreshLinks() {
        session.change(["refresh"], notice: "") { response in
            session.failure = response["errors"].cStrings.joined(separator: "\n")
        }
    }
    private func preview(_ id: String) {
        session.run(reload: false) { api in
            let result = try await api.settings(session.path + ["preview"], method: "POST", body: ["linkId": .string(id)])
            plan = ConnectionMemoPlan(state: state, linkID: id, preview: result)
        }
    }
}

private extension SettingValue {
    var memoLinkID: String { cText("linkId") }
    var memoConflictID: Int? { self["id"].int }
}

private struct ConnectionMemoPicker: View {
    let session: ConnectionSession
    @Binding var plan: ConnectionMemoPlan
    let finish: () -> Void

    var body: some View {
        Section(plan.title) {
            ConnectionCaption("取消勾选会停止同步，两端文件保留。新建库需单独勾选。" + (plan.linkID.isEmpty ? "已授权的客户端可上传新库。" : "同名库不会自动合并；新下载的库默认关闭智能体访问。"))
            if plan.rows.isEmpty { ConnectionCaption("当前没有本地库。") }
            ForEach(plan.rows) { row in
                VStack(alignment: .leading) {
                    Toggle(isOn: Binding(get: { plan.selected.contains(row.id) }, set: { plan.choose(row, $0) })) {
                        Text(verbatim: row.name)
                        Text(verbatim: row.detail)
                    }.toggleStyle(.checkbox).disabled(plan.disabled(row))
                    if row.reusableKey != nil {
                        Toggle("下载到同名本机空库，保留本机权限", isOn: Binding(get: { plan.reuse[row.id] != nil }, set: { plan.reuseEmpty(row, $0) }))
                            .toggleStyle(.checkbox).disabled(!plan.selected.contains(row.id)).padding(.leading, 20)
                    }
                }
            }
            ConnectionCaption(plan.counts)
            HStack {
                Button("返回") { finish(); session.refresh() }
                Spacer()
                Button(plan.linkID.isEmpty ? "确认中转范围" : "确认同步范围") {
                    session.confirm("应用笔记库范围？", plan.counts + "。文件、目录及回收站的变更将同步。") {
                        session.change([plan.linkID.isEmpty ? "relay" : "connect"], plan.body, notice: "已更新同步范围") { _ in finish() }
                    }
                }.disabled(!plan.linkID.isEmpty && !plan.existing && plan.selected.isEmpty)
            }
        }
    }
}

private struct ConnectionMemoConflict: View {
    let session: ConnectionSession
    let conflict: SettingValue
    @ViewState private var draft: String? = nil
    private var local: Bool { conflict["localHash"] != .null }
    private var remote: Bool { conflict["remoteHash"] != .null }
    private var text: Bool { conflict["isText"].bool == true }
    private var merged: String { draft ?? conflict.cText("localText") }
    private var title: String {
        conflict.cText("vaultName") + (conflict.cText("relPath").isEmpty ? " · 笔记库冲突" : " / " + conflict.cText("relPath"))
    }

    var body: some View {
        Section(title) {
            if conflict.cText("relPath").isEmpty {
                if !remote {
                    ConnectionCaption("中转已删除这个库。本机有未同步内容，已暂停删除。")
                    resolve("保留为独立本机库", "copy")
                } else {
                    ConnectionCaption(local ? "两端库名称有变化，文件仍保留。" : "本机删除后发现中转还有修改，已阻止删除。")
                    resolve("恢复中转库「\(conflict["remoteText"].string ?? conflict.cText("vaultName"))」", "remote")
                }
            } else {
                ConnectionCaption("\(conflict["createdAt"].cTime) · " + (!local ? "本机已删除，中转有修改" : (!remote ? "中转已删除，本机有修改" : "两端内容不同")))
                if text {
                    DisclosureGroup("对比版本（中转 → 本机）") {
                        ConnectionMemoDiff(old: conflict.cText("remoteText"), new: conflict.cText("localText"))
                    }
                    if local && remote {
                        Text("手动合并正文")
                        TextEditor(text: Binding(get: { merged }, set: { draft = $0 })).frame(minHeight: 110).disableAutocorrection(true)
                    }
                } else { ConnectionCaption("二进制文件，请选择版本。") }
                HStack {
                    resolve(local ? "保留本机版本" : "删除中转文件", "local")
                    resolve(remote ? "采用中转版本" : "删除本机文件", "remote")
                }
                if local && remote {
                    HStack {
                        resolve("保留两者（另存副本）", "copy")
                        if text { resolve("保存合并正文", "merged") }
                    }
                }
            }
        }
    }

    private func resolve(_ label: String, _ choice: String) -> some View {
        Button(label) {
            session.confirm(label + "？", "将处理「\(title)」的冲突并重新同步。", destructive: choice != "copy") {
                var body: [String: SettingValue] = ["id": conflict["id"], "choice": .string(choice)]
                if choice == "merged" { body["text"] = .string(merged) }
                session.change(["resolve"], body, notice: "已处理冲突")
            }
        }
    }
}

private struct ConnectionMemoDiff: View {
    let old: String
    let new: String
    @ViewState private var lines: [String] = []
    var body: some View {
        ScrollView([.horizontal, .vertical]) {
            LazyVStack(alignment: .leading, spacing: 2) {
                ForEach(lines.indices, id: \.self) { i in
                    let line = lines[i]
                    Text(verbatim: line).font(.callout.monospaced()).textSelection(.enabled)
                        .foregroundStyle(line.hasPrefix("+") ? Color.green : (line.hasPrefix("-") ? .red : .primary))
                }
            }
        }.frame(height: 170).task { lines = Self.diff(old: old, new: new) }
    }

    static func diff(old: String, new: String) -> [String] {
        // Avoid quadratic work on long, unrelated documents. Both complete versions remain visible.
        if old.utf8.count + new.utf8.count > 120_000 { return ["中转版本", old, "本机版本", new] }
        let a = old.split(separator: "\n", omittingEmptySubsequences: false)
        let b = new.split(separator: "\n", omittingEmptySubsequences: false)
        if a.count + b.count > 1_000 { return ["中转版本", old, "本机版本", new] }
        let changes = b.difference(from: a)
        var removed = Set<Int>(), inserted = Set<Int>()
        for change in changes {
            switch change {
            case .remove(let i, _, _): removed.insert(i)
            case .insert(let i, _, _): inserted.insert(i)
            }
        }
        var i = 0, j = 0, result: [String] = []
        while i < a.count || j < b.count {
            if removed.contains(i) { result.append("- " + a[i]); i += 1 }
            else if inserted.contains(j) { result.append("+ " + b[j]); j += 1 }
            else { result.append("  " + b[j]); i += 1; j += 1 }
        }
        return result
    }
}
