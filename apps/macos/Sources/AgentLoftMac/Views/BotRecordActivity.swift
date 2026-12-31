import LoftKit
import SwiftUI

struct BotActivityPage: View {
    let store: WorkspaceSettingsStore
    @ViewState private var kind = ""
    @ViewState private var expanded: [SettingValue]? = nil

    private static let filters: [(id: String, title: String)] = [
        ("", "全部"), ("approval", "审批"), ("delegation", "委托"), ("tool", "工具"), ("trigger", "监听"),
        ("routine", "例行"), ("request", "请求"), ("rollover", "滚存"), ("automation", "脚本"), ("notebook", "状态本")
    ]
    private static let outcomes = [
        "ok": "正常", "allowed": "已放行", "denied": "已拒绝", "silent": "静默", "failed": "失败", "pending": "进行中"
    ]

    var body: some View {
        let activities = store.detail["activities"].array
        let rows = expanded ?? (kind.isEmpty ? activities : activities.filter { $0["kind"].string == kind })
        WorkspaceGroup("活动审计记录（\(rows.count)）") {
            Text("按时间倒序展示只读审计记录，可按类型查询最近 200 条。").font(.callout).foregroundStyle(.secondary)
            WorkspaceSelect("活动类型", selection: $kind, options: Self.filters)
                .onChange(of: kind) { expanded = nil }
            Button(expanded == nil ? "查询最近 200 条" : "刷新记录", systemImage: "arrow.clockwise") {
                store.perform("", reload: false) { api in
                    let data = try await api.settings(store.path + ["activities"], query: [
                        .init(name: "kind", value: kind), .init(name: "limit", value: "200")
                    ])
                    expanded = data["activities"].array
                }
            }
            if rows.isEmpty {
                WorkspaceEmpty("clock", "当前筛选下暂无活动记录")
            } else {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(rows, id: \.personalID) { record in
                        if record.personalID != rows.first?.personalID { Divider() }
                        item(record)
                    }
                }
            }
        }
    }

    private func item(_ record: SettingValue) -> some View {
        let outcome = record["outcome"].string ?? ""
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(verbatim: record["summary"].string ?? "").fontWeight(.medium).textSelection(.enabled)
                Spacer(minLength: 4)
                Text(Self.outcomes[outcome] ?? outcome).font(.caption).fixedSize()
                    .padding(.horizontal, 8).padding(.vertical, 3).background(ChatColor.soft, in: Capsule())
            }
            if let detail = record["detail"].string, !detail.isEmpty {
                if detail.count > 220 {
                    DisclosureGroup(String(detail.prefix(220)) + "…") { Text(verbatim: detail).textSelection(.enabled) }
                } else { Text(verbatim: detail).font(.callout).foregroundStyle(SidebarPalette.soft).textSelection(.enabled) }
            }
            let time = record["createdAt"].recordTime
            let actor = record["actor"].string ?? ""
            let ownKey = store.entity[store.owner ? "mainConvKey" : "dmConvKey"].string
            if let key = record["convKey"].string, key == ownKey || store.entity["threads"].array.contains(where: { $0["key"].string == key }) {
                Button("查看关联对话") { store.openConversation(key: key) }.controlSize(.small)
            }
            if !time.isEmpty || !actor.isEmpty {
                Text(time.isEmpty ? actor : actor.isEmpty ? time : "\(time) · \(actor)")
                    .font(.caption).foregroundStyle(SidebarPalette.soft)
            }
        }
    }
}

extension SettingValue {
    var recordTime: String {
        guard let double else { return "" }
        return Date(timeIntervalSince1970: double / 1000).formatted(.relative(presentation: .numeric))
    }
}
