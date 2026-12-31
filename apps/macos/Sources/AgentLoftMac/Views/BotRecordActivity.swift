import LoftKit
import SwiftUI

struct BotActivityPage: View {
    let store: WorkspaceSettingsStore
    @ViewState private var kind = ""

    private static let filters: [(id: String, title: String)] = [
        ("", "全部"), ("approval", "审批"), ("delegation", "委托"), ("trigger", "监听"),
        ("routine", "例行"), ("request", "请求"), ("rollover", "滚存"), ("automation", "脚本"), ("notebook", "状态本")
    ]
    private static let outcomes = [
        "ok": "正常", "allowed": "已放行", "denied": "已拒绝", "silent": "静默", "failed": "失败", "pending": "进行中"
    ]

    var body: some View {
        let activities = store.detail["activities"].array
        let rows = kind.isEmpty ? activities : activities.filter { $0["kind"].string == kind }
        WorkspaceGroup("活动审计记录（\(rows.count)）") {
            Text("按时间线只读记录 Bot 的审批、委托、监听、例行任务、请求处理与滚存轨迹。")
                .font(.callout).foregroundStyle(SidebarPalette.soft)
            Picker("活动类型", selection: $kind) {
                ForEach(Self.filters, id: \.id) { filter in Text(filter.title).tag(filter.id) }
            }.pickerStyle(.menu)
            if rows.isEmpty {
                Text("当前筛选下暂无活动记录。").foregroundStyle(SidebarPalette.soft)
            } else {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(rows, id: \.personalID) { record in
                        Divider()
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
                    .padding(.horizontal, 8).padding(.vertical, 3).background(ChatColor.background, in: Capsule())
            }
            if let detail = record["detail"].string, !detail.isEmpty {
                Text(verbatim: String(detail.prefix(220))).font(.callout).foregroundStyle(SidebarPalette.soft)
                    .textSelection(.enabled)
            }
            Text("\(record["createdAt"].recordTime) · \(record["actor"].string ?? "")")
                .font(.caption).foregroundStyle(SidebarPalette.soft)
        }
    }
}

extension SettingValue {
    var recordTime: String {
        guard let double else { return "" }
        return Date(timeIntervalSince1970: double / 1000).formatted(.relative(presentation: .numeric))
    }
}
