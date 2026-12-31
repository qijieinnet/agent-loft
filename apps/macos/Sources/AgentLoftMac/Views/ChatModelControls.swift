import AppKit
import LoftKit
import SwiftUI

/// Pure formatting & catalog helpers matching Web `topbar.js` and `composer-models.js`.
enum ChatModelFormatter {
    private static let shortProviders: [String: String] = [
        "claude": "Claude",
        "codex": "Codex",
        "agy": "AGY",
        "pi": "Pi",
        "omp": "OMP",
        "trae": "Trae",
        "dsh": "DSH",
        "workbuddy": "WB",
    ]

    private static let effortLabels: [String: String] = [
        "off": "关闭",
        "none": "无",
        "minimal": "最低",
        "low": "低",
        "medium": "中",
        "high": "高",
        "xhigh": "超高",
        "max": "最大",
        "ultra": "极高",
    ]

    static func shortProviderLabel(id: String, label: String?) -> String {
        shortProviders[id] ?? label ?? id
    }

    static func effortLabel(_ value: String) -> String {
        effortLabels[value.lowercased()] ?? value
    }

    static func bareModelId(_ id: String) -> String {
        var result = id
        if let range = result.range(of: #"\[[^\]]*\]$"#, options: .regularExpression) {
            result.removeSubrange(range)
        }
        if let range = result.range(of: #"-\d{8}$"#, options: .regularExpression) {
            result.removeSubrange(range)
        }
        return result
    }

    static func defaultEntryName(_ item: ConversationModelItem) -> String? {
        guard let desc = item.description else { return nil }
        let parts = desc.components(separatedBy: " · ")
        guard parts.count > 1 else { return nil }
        let head = parts[0].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !head.isEmpty, head.count <= 24 else { return nil }
        return head
    }

    static func composerModelLabel(agent: String, name: String) -> String {
        guard agent == "codex" else { return name }
        guard let regex = try? NSRegularExpression(pattern: #"^(gpt-[\d.]+)-(sol|astra|terra|luna)$"#, options: .caseInsensitive),
              let match = regex.firstMatch(in: name, range: NSRange(name.startIndex..., in: name)),
              let prefixRange = Range(match.range(at: 1), in: name),
              let suffixRange = Range(match.range(at: 2), in: name) else {
            return name
        }
        return "\(name[prefixRange]) \(name[suffixRange])"
    }

    static func displayModelName(
        agent: String,
        id: String?,
        models: [ConversationModelItem],
        defaultModel: String? = nil,
        fallbackLabel: String? = nil
    ) -> String {
        let rawId = (id?.isEmpty == false ? id : nil) ?? defaultModel
        if rawId == nil || rawId == "default" {
            if let def = models.first(where: { $0.value == "default" }) ?? models.first(where: { $0.isDefault == true }) {
                let raw = def.value == "default" ? (defaultEntryName(def) ?? def.label) : (def.label.isEmpty ? def.value : def.label)
                return composerModelLabel(agent: agent, name: raw)
            }
            return fallbackLabel ?? shortProviderLabel(id: agent, label: nil)
        }

        let targetId = rawId!
        let bareTarget = bareModelId(targetId)
        if let exact = models.first(where: { $0.value == targetId }) ?? models.first(where: { bareModelId($0.value) == bareTarget }) {
            let raw = exact.value == "default" ? (defaultEntryName(exact) ?? exact.label) : (exact.label.isEmpty ? exact.value : exact.label)
            return composerModelLabel(agent: agent, name: raw)
        }

        if let regex = try? NSRegularExpression(pattern: #"^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$"#),
           let match = regex.firstMatch(in: bareTarget, range: NSRange(bareTarget.startIndex..., in: bareTarget)),
           let tierRange = Range(match.range(at: 1), in: bareTarget),
           let majorRange = Range(match.range(at: 2), in: bareTarget) {
            let tier = String(bareTarget[tierRange]).capitalized
            let major = String(bareTarget[majorRange])
            if let minorRange = Range(match.range(at: 3), in: bareTarget) {
                return "\(tier) \(major).\(bareTarget[minorRange])"
            }
            return "\(tier) \(major)"
        }

        if targetId.lowercased().hasPrefix("gpt-") {
            let formatted = "GPT-" + targetId.dropFirst(4)
            return composerModelLabel(agent: agent, name: formatted)
        }

        return composerModelLabel(agent: agent, name: targetId)
    }

    static func visibleModels(_ models: [ConversationModelItem], allowed: [String]?) -> [ConversationModelItem] {
        guard let allowed, !allowed.isEmpty else { return models }
        let ids = Set(allowed)
        let filtered = models.filter { ids.contains($0.value) }
        return filtered.isEmpty ? models : filtered
    }

    static func selectedModel(
        agent: String,
        currentModelId: String?,
        models: [ConversationModelItem],
        defaultModel: String?
    ) -> ConversationModelItem? {
        let list = models
        let id = (currentModelId?.isEmpty == false ? currentModelId : nil) ?? defaultModel
        if let id, let exact = list.first(where: { $0.value == id }) { return exact }
        let name = displayModelName(agent: agent, id: id, models: models, defaultModel: defaultModel)
        if let byName = list.first(where: { $0.value != "default" && composerModelLabel(agent: agent, name: $0.label.isEmpty ? $0.value : $0.label) == name }) {
            return byName
        }
        return list.first(where: { $0.isDefault == true })
            ?? list.first(where: { $0.value == "default" })
            ?? list.first
    }
}

struct EngineBrandIcon: View {
    let agent: String
    var size: CGFloat = 14
    var tint = SidebarPalette.text

    // Only decode engines that are actually visible. Never cache a theme-specific tint.
    private static var images: [String: NSImage] = [:]

    private static func image(for agent: String) -> NSImage {
        let key = webEngineArt[agent] == nil ? "laptop" : agent
        if let image = images[key] { return image }
        let art = webEngineArt[key]!
        let image = NSImage(data: Data(base64Encoded: art.base64)!)!
        image.isTemplate = art.template
        images[key] = image
        return image
    }

    var body: some View {
        let icon = Self.image(for: agent)
        Image(nsImage: icon)
            .resizable()
            .renderingMode(icon.isTemplate ? .template : .original)
            .scaledToFit()
            .foregroundStyle(tint)
            .frame(width: size, height: size)
    }
}

/// Group-chat overlapping icon matching Web `.ch-pill-avatar-stack`:
/// Bot avatar sits in front on the left; the engine mark peeks out behind on the right.
struct ComposerStackedAvatar: View {
    let member: ChannelBotItem
    let agent: String

    var body: some View {
        ZStack {
            EngineBrandIcon(agent: agent, size: 12)
                .frame(width: 15, height: 15)
                .background(SidebarPalette.gray(0xee, 0x3d), in: Circle())
                .offset(x: 5.5)
            Group {
                if member.avatar?.isEmpty == false || member.expert?.builtin == false {
                    MemberAvatar(member: member).scaleEffect(0.9)
                } else {
                    Text(String(member.name.prefix(1))).font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(ChatColor.background).frame(width: 18, height: 18)
                        .background(SidebarPalette.text.opacity(0.78), in: Circle())
                }
            }
            .frame(width: 18, height: 18)
            .background(ChatColor.input, in: Circle())
            .overlay(Circle().stroke(ChatColor.input, lineWidth: 1.5))
            .offset(x: -4)
        }
        .frame(width: 26, height: 19)
    }
}

