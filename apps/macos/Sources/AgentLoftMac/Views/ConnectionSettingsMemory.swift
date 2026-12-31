import LoftKit
import SwiftUI

struct ConnectionMemorySync: View {
    let session: ConnectionSession
    @Environment(\.openSettingsPage) private var openPage
    @ViewState private var filter = "all"
    private var state: SettingValue { session.data }
    private var scopes: SettingValue { state["scopes"] }
    private var slots: [SettingValue] { scopes["remoteSlots"].array }
    private var relay: Bool { state.cText("mode") == "relay" }

    var body: some View {
        if state.cText("mode") == "off" { setup } else {
            summary
            scopeList
            if relay {
                Section("已授权记忆同步的连入实例") {
                    if state["peers"].array.isEmpty { ConnectionCaption("暂无连入实例。") }
                    ForEach(state["peers"].array, id: \.cDevice) { peer in
                        LabeledContent("\(peer.cName)（\(peer.cDevice.prefix(8))）", value: "最近同步 \(peer["last_sync"].cTime)")
                    }
                }
            }
        }
        ForEach(state["conflicts"].array, id: \.connectionGID) { conflict in
            ConnectionMemoryConflict(session: session, conflict: conflict)
        }
        Section { Button("管理个人记忆") { openPage("memory") } }
    }

    private var setup: some View {
        let links = state["availableLinks"].array
        let chosen = session.preferredLink.isEmpty ? links.first : links.first { $0.cID == session.preferredLink }
        return Group {
            Section("通过实例通道同步") {
                if chosen == nil && !session.preferredLink.isEmpty {
                    Text("所选通道尚未授权记忆同步或已移除。请在中转端授权，再回本机测试连通。").foregroundStyle(.orange)
                }
                if !links.isEmpty {
                    Picker("中转通道", selection: Binding(get: { chosen?.cID ?? "" }, set: { session.preferredLink = $0 })) {
                        if chosen == nil { Text("请另选已授权的通道").tag("").disabled(true) }
                        ForEach(links, id: \.cID) { link in Text(verbatim: "\(link.cName)（\(link.cText("url"))）").tag(link.cID) }
                    }
                    Button("开始同步") {
                        guard let chosen else { return }
                        session.confirm("开始跨实例同步？", "将通过「\(chosen.cName)」双向同步个人记忆和 L2 画像。Bot 和群组需单独绑定。") {
                            session.change(["connect"], ["linkId": chosen["id"]], notice: "已开始跨实例同步")
                        }
                    }.disabled(chosen == nil)
                } else {
                    ConnectionCaption("没有已授权的通道。请先配对，在中转端授权记忆同步，再回本机测试连通。")
                }
                Button("管理实例通道") { session.manageLinks = true }
            }
            Section("让其他实例连接本机") {
                HStack {
                    Button("设为记忆中转") {
                        session.confirm("设为记忆中转？", "已授权的实例将可以同步个人记忆、L2 画像及手动匹配的 Bot 与群组记忆。") {
                            session.change(["relay"], notice: "已设为记忆中转")
                        }
                    }
                    Button("前往生成配对码") { openPage("links/inbound") }
                }
            }
        }
    }

    private var summary: some View {
        Section(relay ? "本实例作为记忆中转" : "已通过通道同步 · " + state.cText("linkName")) {
            if let url = state["url"].string { ConnectionCaption(url) }
            ConnectionCaption("个人记忆\(state["v2Supported"].bool == false ? "" : "、L2 综合画像") · 最近同步 \(state["lastSync"].cTime) · 待发送 \(state["pending"].int ?? 0) · 冲突 \(state["conflicts"].array.count)")
            if state["v2Supported"].bool != false {
                let bots = scopes["localBots"].array.filter { !$0.cKey.isEmpty }.count
                let channels = scopes["localChannels"].array.filter { !$0.cKey.isEmpty }.count
                let pending = slots.filter { $0.cText("boundLocalId").isEmpty }.count
                ConnectionCaption("已开启同步：Bot \(bots) · 群组 \(channels) · 远端待匹配 \(pending)")
            }
            if let error = state["error"].string { Text(verbatim: error).foregroundStyle(.red) }
            HStack {
                Button("立即同步") { session.syncNow() }
                Button(relay ? "管理配对与权限" : "管理实例通道") { openPage(relay ? "links/inbound" : "links/outbound") }
                Spacer()
                Button("重置同步模式", role: .destructive) {
                    session.confirm("重置记忆同步模式？", "停止同步，清除进度和绑定关系。本机记忆、画像、聊天记录和实例通道将保留。", destructive: true) {
                        session.change(["reset"], notice: "已重置记忆同步")
                    }
                }
            }
        }
    }

    @ViewBuilder private var scopeList: some View {
        let bots = scopes["localBots"].array
        let channels = scopes["localChannels"].array
        let unmatched = slots.filter { $0.cText("boundLocalId").isEmpty }
        let botCount = bots.count + unmatched.filter { $0.cText("scopeType") == "bot" }.count
        let total = bots.count + channels.count + unmatched.count
        Section("Bot 与群组同步") {
            if state["v2Supported"].bool == false {
                ConnectionCaption("中转版本较旧，目前只能同步个人记忆。升级后可同步 Bot、群组及 L2 画像。")
            } else {
                Picker("筛选同步类型", selection: $filter) {
                    Text("全部 \(total)").tag("all")
                    Text("Bot \(botCount)").tag("bot")
                    Text("群组 \(total - botCount)").tag("channel")
                }.pickerStyle(.segmented).labelsHidden()
                if total == 0 || (filter == "bot" && botCount == 0) || (filter == "channel" && total == botCount) {
                    ConnectionCaption("暂无可同步对象。")
                }
                if filter != "channel" { localRows(bots, type: "bot", bound: true) }
                if filter != "bot" { localRows(channels, type: "channel", bound: true) }
                ForEach(unmatched, id: \.cKey) { slot in
                    let type = slot.cText("scopeType")
                    if filter == "all" || type == filter {
                        ConnectionRemoteSlot(session: session, slot: slot, candidates: (type == "bot" ? bots : channels).filter { $0.cKey.isEmpty })
                    }
                }
                if filter != "channel" { localRows(bots, type: "bot", bound: false) }
                if filter != "bot" { localRows(channels, type: "channel", bound: false) }
            }
        }
    }

    private func localRows(_ rows: [SettingValue], type: String, bound: Bool) -> some View {
        ForEach(rows.filter { !$0.cKey.isEmpty == bound }, id: \.cID) { item in
            HStack {
                VStack(alignment: .leading) {
                    ConnectionScopeLabel(item: item, type: type)
                    if bound {
                        let remote = slots.first { $0.cKey == item.cKey }?.cName
                        ConnectionCaption("双向同步 · #\(item.cKey.suffix(6))" + (remote.flatMap { $0 != item.cName ? " · 远端：\($0)" : nil } ?? ""))
                    } else if let hint = item[type == "bot" ? "description" : "title"].string, !hint.isEmpty { ConnectionCaption(hint) }
                }
                Spacer()
                Button(bound ? "解绑" : "开启同步") {
                    session.confirm(bound ? "解除「\(item.cName)」的同步？" : "开启「\(item.cName)」的同步？",
                        bound ? "本机已有记忆和画像将保留。" : "本机记忆和画像将发布至中转，供其他授权实例匹配。", destructive: bound) {
                        session.change(["scope", bound ? "unbind" : "publish"], ["scopeType": .string(type), "localScopeId": item["id"]], notice: bound ? "已解绑" : "已开启同步")
                    }
                }
            }
        }
    }
}

private struct ConnectionScopeLabel: View {
    let item: SettingValue
    let type: String
    var body: some View {
        HStack {
            Text(verbatim: (type == "bot" ? "Bot · " : "群组 · ") + item.cName).fontWeight(.medium)
            ConnectionCaption("\(item["itemCount"].int ?? 0) 条 · \(item["hasProfile"].bool == true ? "L2 画像" : "无画像")")
        }
    }
}

private struct ConnectionRemoteSlot: View {
    let session: ConnectionSession
    let slot: SettingValue
    let candidates: [SettingValue]
    @ViewState private var localID = ""

    var body: some View {
        let type = slot.cText("scopeType")
        let matches = Set(slot["nameMatches"].array.map(\.cID))
        let ordered = candidates.sorted { matches.contains($0.cID) && !matches.contains($1.cID) }
        let selected = ordered.first { $0.cID == localID }
        VStack(alignment: .leading) {
            ConnectionScopeLabel(item: slot, type: type)
            ConnectionCaption("远端待匹配 · #\(slot.cKey.suffix(6)) " + slot["meta"].cText(type == "bot" ? "description" : "title"))
            if ordered.isEmpty { ConnectionCaption("本机暂无未绑定的同类对象。") }
            else if !matches.isEmpty { ConnectionCaption("本机有同名对象，请核对后再绑定。") }
            HStack {
                if !ordered.isEmpty {
                    Picker("匹配到本机", selection: Binding(get: { selected?.cID ?? "" }, set: { localID = $0 })) {
                        Text("请选择").tag("")
                        ForEach(ordered, id: \.cID) { local in
                            Text(verbatim: (matches.contains(local.cID) ? "同名 · " : "") + "\(local.cName)（\(local["itemCount"].int ?? 0) 条）").tag(local.cID)
                        }
                    }
                    Button("绑定") {
                        guard let selected else { return }
                        session.confirm("开启双向同步？", "将本机「\(selected.cName)」的记忆和画像与远端「\(slot.cName)」绑定。") {
                            session.change(["scope", "bind"], ["scopeType": .string(type), "localScopeId": selected["id"], "syncKey": slot["syncKey"]])
                        }
                    }.disabled(selected == nil)
                }
                Button("新建并绑定") {
                    session.confirm("新建并绑定「\(slot.cName)」？", "将创建本机\(type == "bot" ? " Bot" : "群组")，并双向同步记忆和画像。") {
                        session.change(["scope", "create"], ["syncKey": slot["syncKey"]], bootstrap: true)
                    }
                }
            }
        }
    }
}

private extension SettingValue {
    var connectionGID: String { "\(self["version"].int ?? 1):\(cText("gid"))" }
}

struct ConnectionMemoryMerge {
    let kind: String
    var limit: Int { kind == "profile" ? 4000 : (kind == "about" ? 2000 : 500) }
    func valid(_ text: String) -> Bool {
        text.utf16.count <= limit && (kind == "profile" || kind == "about" || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    func title(_ conflict: SettingValue) -> String {
        let name = conflict.cText("scopeName")
        let scope = ["bot": "Bot", "channel": "群组"][conflict.cText("scopeType")] ?? "个人"
        switch kind {
        case "about": return "个人 · 关于我"
        case "profile": return "\(scope) · \(name.isEmpty ? "综合画像" : name) · L2 画像"
        case "scope_item": return "\(scope) · \(name.isEmpty ? "记忆" : name) · 记忆条目"
        default: return "个人记忆"
        }
    }
}

private struct ConnectionMemoryConflict: View {
    let session: ConnectionSession
    let conflict: SettingValue
    @ViewState private var draft: String? = nil
    @ViewState private var changed = false
    var body: some View {
        let merge = ConnectionMemoryMerge(kind: conflict.cText("kind"))
        let title = merge.title(conflict)
        let versions = conflict["choices"].cStrings
        let text = draft ?? conflict.cText("text")
        Section("同步冲突 · \(title)") {
            if changed {
                Text("冲突版本已变化。已保留你的合并草稿，请核对最新内容。").foregroundStyle(.orange)
                Button("已核对最新版本") { changed = false }
                Button("放弃草稿并使用最新正文") { draft = nil; changed = false }
            }
            ForEach(versions.indices, id: \.self) { i in
                HStack {
                    Text(verbatim: versions[i]).textSelection(.enabled)
                    Spacer()
                    Button("选用") { draft = versions[i] }
                }
            }
            TextEditor(text: Binding(get: { text }, set: { draft = $0 }))
                .frame(minHeight: merge.kind == "profile" ? 180 : 90).accessibilityLabel("合并后的正文")
            ConnectionCaption("合并后的正文 · \(text.utf16.count)/\(merge.limit)")
            if !merge.valid(text) { Text("记忆条目不能为空，正文不能超过字数限制。").foregroundStyle(.red) }
            Button("保存合并结果") {
                let clearing = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                session.confirm(clearing ? "清空正文？" : "保存合并结果？", "将以编辑后的正文解决「\(title)」的冲突并同步。", destructive: clearing) {
                    session.change(["resolve"], ["gid": conflict["gid"], "choices": conflict["choices"], "text": .string(text),
                                                "version": conflict["version"], "kind": conflict["kind"]], notice: "已保存合并结果") { _ in draft = nil }
                }
            }.disabled(changed || !merge.valid(text))
        }
        .preference(key: SettingsDirty.self, value: text != conflict.cText("text"))
        .onChange(of: versions) { changed = draft != nil && draft != conflict["text"].string }
    }
}
