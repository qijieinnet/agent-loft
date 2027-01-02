import AppKit
import SwiftUI

struct SettingsTarget: Equatable, Hashable {
    let page: String
    var section: String?
    var engine: String? {
        guard ["defaults", "engines", "commands"].contains(page), let section else { return nil }
        return section.components(separatedBy: "-")[0]
    }
    var path: String { section.map { page + "/" + $0 } ?? page }

    init(_ path: String) {
        let parts = path.split(separator: "/", maxSplits: 1)
        page = parts.first.map(String.init) ?? "account"
        if parts.count == 2 { section = String(parts[1]) }
    }

    func resolved(in pages: [SettingsPage], usable: [String]) -> Self {
        guard pages.contains(where: { $0.id == page }) else { return SettingsTarget(pages.first?.id ?? "profiles") }
        if page == "defaults", usable.isEmpty || engine.map({ !usable.contains($0) }) == true { return SettingsTarget("experts") }
        if let engine, !AgentSettingsContext.engines.contains(engine) { return SettingsTarget("experts") }
        return self
    }
}

struct SettingsHit: Identifiable {
    let page: SettingsPage
    let title: String
    let target: SettingsTarget
    var id: String { target.path }
    var breadcrumb: String {
        let parent = page.parent.flatMap { id in SettingsPage.directory.first { $0.id == id }?.label }
        return [page.group, parent, target.section == nil ? nil : page.tab ?? page.label].compactMap { $0 }.joined(separator: " › ")
    }
}

extension SettingsPage {
    private typealias Section = (key: String, title: String, terms: String)
    private static let sections: [String: [Section]] = {
        var result: [String: [Section]] = [
            "service": [("metrics", "设备资源", "CPU 内存 负载 磁盘 进程 资源监控"), ("backup", "全量备份与云同步", "数据库备份 备忘录备份 WebDAV S3 加密 备份整个实例")],
            "account": [("timezone", "定时任务时区", "时间 时区 北京时间"), ("rename", "修改账号名称", "改名 用户名"), ("password", "修改密码", "改密码 登录密码"), ("devices", "登录设备", "下线设备")],
            "notifications": [("bots", "Bot 通知与安静时段", "消息渠道 免打扰"), ("tasks", "定时任务投递", "任务通知 提醒渠道")],
            "bindings": [("feishu", "飞书个人账号绑定码", "飞书账号 绑定飞书 生成绑定码")],
            "weixin": [("bot", "微信绑定 Bot", "微信 Bot 解绑 切换 Bot ClawBot")],
            "memory-prefs": [("about", "关于我", "自我介绍"), ("automatic", "自动整理与聊天历史", "以前的聊天 历史索引")],
            "memory": [("archive", "归档", "恢复归档"), ("trash", "回收站", "恢复删除")],
            "sessions": [("workspace", "工作目录", "workspace"), ("approval", "授权等待时间", "授权超时"), ("allowlist", "Claude 总是允许名单", "白名单")],
            "device-control": [("browser", "浏览器控制（agent-browser）", "网页 自动化"), ("desktop", "电脑桌面控制（cua-driver）", "桌面 键鼠 截屏 控制电脑"), ("members", "成员设备控制权限", "成员 权限 浏览器 桌面")],
            "skills": [("shared", "安装共享技能", "安装技能"), ("upload", "上传技能包", "导入技能")],
            "network": [("port", "监听端口", "改端口 端口号"), ("lan", "局域网访问", "允许局域网")],
            "servers": [("embed", "允许被嵌入", "嵌入授权 iframe")],
            "links": [("outbound", "已连接的实例", "添加实例 连接通道 Cloudflare Access 服务令牌 测试连通"), ("inbound", "实例配对码与连入授权", "允许其他实例连入 生成配对码 已配对实例 能力授权")],
            "feishu": [("pair", "飞书机器人访客配对请求", "批准配对 飞书配对码 访客配对码"), ("slash", "指令面板", "同步指令 飞书同步状态")],
            "power": [("startup", "登录时自动启动", "开机 自启 静默"), ("schedule", "定时休眠与唤醒策略", "防休眠 永不休眠 定时休眠 休眠时段 锁屏"), ("lid", "合盖不休眠", "合盖 pmset 免密授权")],
            "apple": [("apps", "苹果应用权限", "日历 提醒事项 备忘录 通讯录 照片 邮件 授权"), ("mcp", "苹果应用本机 MCP 服务", "Apple MCP 局域网 端口 Token Claude")]
        ]
        let names = ["dsh": "DeepSeek Harness", "omp": "Oh My Pi omp CLI ACP", "trae": "字节 traecli CLI", "agy": "Google agy CLI"]
        for id in AgentSettingsContext.engines {
            let name = AgentSettingsContext.label(id)
            result["defaults", default: []] += [(id, name + " 默认权限", "个人默认 授权"), (id + "-skills", name + " 技能", "默认加载 加载工具")]
            if id != "trae" {
                result["defaults", default: []] += [(id + "-mcp", name + " MCP", "默认加载 加载工具"), (id + "-memos", name + " 备忘录权限", "笔记库 读写")]
            }
            result["commands", default: []].append((id, name + " 斜杠命令", "快捷命令 指令"))
            result["engines", default: []].append((id, name + " 实例配置", "引擎 默认模型 换模型 启用 运行环境 默认思考程度 " + (names[id] ?? "")))
        }
        result["engines", default: []] += [
            ("codex-sandbox", "Codex 沙箱", "沙箱权限限制"), ("codex-path", "Codex 可执行文件", "路径 CLI"),
            ("pi-providers", "Pi 模型服务商", "API Key 订阅登录"), ("workbuddy-site", "WorkBuddy 账号站点", "腾讯 CodeBuddy"),
            ("dsh-patch", "dsh 补丁文件", "patch"), ("omp-models", "OMP 模型配置（models.yml）", "Oh My Pi 自定义服务商 API Key"),
            ("omp-config", "OMP 配置覆盖", "Oh My Pi omp config models.yml")
        ]
        return result
    }()

    static func search(_ query: String, in pages: [Self], usable: [String]) -> [SettingsHit] {
        let raw = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty {
            return pages.filter { $0.parent == nil }.map { SettingsHit(page: $0, title: $0.label, target: .init($0.id)) }
        }
        let words = raw.matches(of: #/[a-zA-Z0-9]+|[\u{3400}-\u{9fff}]+|[^\sa-zA-Z0-9\u{3400}-\u{9fff}]+/#).map { String($0.0) }
        func matches(_ text: String) -> Bool { words.allSatisfy { text.localizedCaseInsensitiveContains($0) } }
        var hits: [(hit: SettingsHit, rank: Int)] = []
        for page in pages {
            if page.id == "defaults" && usable.isEmpty { continue }
            let before = hits.count
            for (key, title, terms) in sections[page.id] ?? [] {
                if page.id == "defaults" && !usable.contains(where: { key == $0 || key.hasPrefix($0 + "-") }) { continue }
                guard matches(title + " " + terms) else { continue }
                hits.append((SettingsHit(page: page, title: title, target: .init(page.id + "/" + key)), title.caseInsensitiveCompare(raw) == .orderedSame ? 2 : 1))
            }
            let name = page.label + " " + (page.tab ?? "")
            if matches(name) || (hits.count == before && matches("\(page.group) \(name) \(page.keywords)")) {
                hits.append((SettingsHit(page: page, title: page.label, target: .init(page.id)), name.localizedCaseInsensitiveContains(raw) ? 3 : 0))
            }
        }
        return hits.sorted { $0.rank > $1.rank }.map(\.hit)
    }
}

struct SettingsSaving: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

private enum SettingsAnchorKey: EnvironmentKey { static let defaultValue: String? = nil }
private enum EngineChangeKey: EnvironmentKey { static let defaultValue: @MainActor (String) -> Void = { _ in } }

extension EnvironmentValues {
    var settingsAnchor: String? {
        get { self[SettingsAnchorKey.self] }
        set { self[SettingsAnchorKey.self] = newValue }
    }
    var settingsEngineChanged: @MainActor (String) -> Void {
        get { self[EngineChangeKey.self] }
        set { self[EngineChangeKey.self] = newValue }
    }
}

extension View {
    func settingsSaving(_ saving: Bool) -> some View { preference(key: SettingsSaving.self, value: saving) }
    func settingsSection(_ key: String) -> some View { modifier(SettingsSectionMarker(key: key)) }
}

struct SettingsReveal: PreferenceKey {
    static let defaultValue: String? = nil
    static func reduce(value: inout String?, nextValue: () -> String?) { value = value ?? nextValue() }
}

private struct SettingsSectionMarker: ViewModifier {
    let key: String
    @Environment(\.settingsAnchor) private var anchor
    @FocusState private var focused: Bool
    @ViewState private var highlight = false

    func body(content: Content) -> some View {
        content.focused($focused)
            .preference(key: SettingsReveal.self, value: anchor == key ? key : nil)
            .background { if highlight { RoundedRectangle(cornerRadius: 7).fill(SidebarPalette.text.opacity(0.09)) } }
            .task(id: anchor) {
                highlight = anchor == key
                guard highlight else { return }
                await Task.yield()
                if !Task.isCancelled { focused = true }
                try? await Task.sleep(for: .seconds(1.6))
                if !Task.isCancelled { highlight = false }
            }.id(key)
    }
}

// A SwiftUI Settings scene owns its NSWindow delegate. Intercept only close requests
// while editing and forward the rest (including window restoration) to that delegate.
struct SettingsCloseGuard: NSViewRepresentable {
    let dirty: Bool
    let saving: Bool
    let requestClose: (@escaping @MainActor () -> Void) -> Void

    final class GuardView: NSView, NSWindowDelegate {
        nonisolated(unsafe) weak var original: (any NSWindowDelegate)?
        var state: SettingsCloseGuard?

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            if let window, window !== newWindow, window.delegate === self { window.delegate = original }
            super.viewWillMove(toWindow: newWindow)
        }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window, !window.styleMask.contains(.resizable) {
                window.styleMask.insert(.resizable)
            }
            update()
        }
        func update() {
            guard let window else { return }
            if state?.dirty == true || state?.saving == true {
                if window.delegate !== self { original = window.delegate; window.delegate = self }
            } else if window.delegate === self { window.delegate = original }
        }
        override func responds(to selector: Selector!) -> Bool {
            if super.responds(to: selector) { return true }
            return original?.responds(to: selector) == true
        }
        override func forwardingTarget(for selector: Selector!) -> Any? {
            if let original, original.responds(to: selector) { return original }
            return super.forwardingTarget(for: selector)
        }
        func windowShouldClose(_ sender: NSWindow) -> Bool {
            guard sender.attachedSheet == nil, state?.saving != true else { return false }
            if state?.dirty != true { return original?.windowShouldClose?(sender) ?? true }
            state?.requestClose { [weak self, weak sender] in
                guard let self, let sender, self.state?.saving != true else { return }
                sender.delegate = self.original
                sender.performClose(nil)
            }
            return false
        }
    }
    func makeNSView(context: Context) -> GuardView { GuardView() }
    func updateNSView(_ view: GuardView, context: Context) { view.state = self; view.update() }
    static func dismantleNSView(_ view: GuardView, coordinator: ()) { view.state = nil; view.update() }
}
