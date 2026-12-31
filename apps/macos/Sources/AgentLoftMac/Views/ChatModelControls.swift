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
        return "\(name[prefixRange]) \(String(name[suffixRange]).capitalized)"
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

    static func visibleModels(_ models: [ConversationModelItem]) -> [ConversationModelItem] {
        let nonEmpty = models.filter { !$0.value.isEmpty }
        guard let def = nonEmpty.first(where: { $0.value == "default" }),
              let defName = defaultEntryName(def),
              nonEmpty.contains(where: { $0.value != "default" && ($0.label == defName || $0.value == defName) }) else {
            return nonEmpty
        }
        return nonEmpty.filter { $0.value != "default" }
    }

    static func selectedModel(
        agent: String,
        currentModelId: String?,
        models: [ConversationModelItem],
        defaultModel: String?
    ) -> ConversationModelItem? {
        let list = visibleModels(models)
        let id = (currentModelId?.isEmpty == false ? currentModelId : nil) ?? defaultModel
        if let id, let exact = list.first(where: { $0.value == id || bareModelId($0.value) == bareModelId(id) }) {
            return exact
        }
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
                .offset(x: 6)
            MemberAvatar(member: member)
                .scaleEffect(18.0 / 20.0)
                .frame(width: 18, height: 18)
                .background(ChatColor.input, in: Circle())
                .overlay(Circle().stroke(ChatColor.input, lineWidth: 1.5))
                .offset(x: -4)
        }
        .frame(width: 28, height: 19)
    }
}

/// Web-faithful one-screen Engine + Model + Effort picker (matches `web/views/composer-models.js`):
/// - Top: horizontal scrollable provider pill bar
/// - Middle: scrollable model list with instant click-to-switch (no Cancel/Apply)
/// - Bottom: stepped "思考程度" slider + reset button
struct WebFaithfulModelPicker: View {
    let target: ChatTarget
    @Bindable var fleet: FleetStore
    let bot: ChannelBotItem?
    let activeAgent: String
    let activeModel: String?
    let activeEffort: String?

    @ViewState private var browsingAgent: String? = nil
    @ViewState private var pendingCrossEffort: String? = nil
    @ViewState private var hoveredModelId: String? = nil
    @ViewState private var hoveredProvider: String? = nil
    @ViewState private var loading = false
    @ViewState private var errorText: String? = nil

    private var currentBrowsing: String { browsingAgent ?? activeAgent }

    private var providers: [AgentCatalogItem] {
        let cached = fleet.agentCatalogsByServer[target.server] ?? []
        if !cached.isEmpty { return cached }
        return (fleet.agentsByServer[target.server] ?? [])
            .filter { $0.enabled && $0.allowed != false }
            .map { desc in
                AgentCatalogItem(
                    id: desc.id,
                    label: desc.label,
                    supportsReadOnly: desc.id == "claude" || desc.id == "codex",
                    capabilities: AgentCatalogCapabilities(effort: true),
                    models: (desc.models ?? []).map { ConversationModelItem(value: $0, label: $0) },
                    defaults: nil
                )
            }
    }

    private func provider(for id: String) -> AgentCatalogItem? {
        providers.first { $0.id == id }
    }

    private func models(for id: String) -> [ConversationModelItem] {
        provider(for: id)?.models ?? []
    }

    private func supportsEffort(for id: String) -> Bool {
        provider(for: id)?.capabilities?.effort ?? true
    }

    private var displayedModels: [ConversationModelItem] {
        ChatModelFormatter.visibleModels(models(for: currentBrowsing))
    }

    private var selectedModelForBrowsing: ConversationModelItem? {
        let p = provider(for: currentBrowsing)
        return ChatModelFormatter.selectedModel(
            agent: currentBrowsing,
            currentModelId: currentBrowsing == activeAgent ? activeModel : p?.defaults?.model,
            models: models(for: currentBrowsing),
            defaultModel: p?.defaults?.model
        )
    }

    private var effortLevels: [String] {
        guard supportsEffort(for: currentBrowsing) else { return [] }
        if let m = selectedModelForBrowsing, let list = m.efforts, !list.isEmpty { return list }
        return models(for: currentBrowsing).first(where: { !($0.efforts ?? []).isEmpty })?.efforts ?? []
    }

    private var defaultEffortForBrowsing: String? {
        let levels = effortLevels
        guard !levels.isEmpty else { return nil }
        let candidates = [provider(for: currentBrowsing)?.defaults?.effort, selectedModelForBrowsing?.defaultEffort]
        return candidates.compactMap { $0 }.first { levels.contains($0) }
    }

    private var effectiveEffort: String? {
        let levels = effortLevels
        guard !levels.isEmpty else { return nil }
        let raw = currentBrowsing == activeAgent ? activeEffort : (pendingCrossEffort ?? defaultEffortForBrowsing)
        if let raw, levels.contains(raw) { return raw }
        return defaultEffortForBrowsing ?? levels.first
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if providers.count > 1 {
                providerBar
                Divider().overlay(SidebarPalette.border)
            } else {
                Text("选择模型")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(SidebarPalette.soft)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                Divider().overlay(SidebarPalette.border)
            }

            modelList

            if !effortLevels.isEmpty {
                Divider().overlay(SidebarPalette.border)
                effortSection
            }

            if let errorText {
                Divider().overlay(SidebarPalette.border)
                Text(errorText)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
            }
        }
        .frame(width: 286)
        .background(ChatColor.input)
        .task {
            browsingAgent = activeAgent
            if (fleet.agentCatalogsByServer[target.server] ?? []).isEmpty {
                loading = true
                await fleet.refreshAgentCatalogs(server: target.server)
                loading = false
            } else {
                Task { await fleet.refreshAgentCatalogs(server: target.server) }
            }
        }
        .task(id: currentBrowsing) {
            let requested = currentBrowsing
            if models(for: requested).isEmpty {
                loading = true
                _ = try? await fleet.agentModels(server: target.server, agent: requested)
                loading = false
            }
        }
    }

    private var providerBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(providers) { p in
                    let locked = target.readOnly && (p.supportsReadOnly == false || !target.permits(p.id))
                    let selected = p.id == currentBrowsing
                    let hover = !locked && hoveredProvider == p.id
                    let tint = selected ? ChatColor.background : hover ? SidebarPalette.text : SidebarPalette.soft
                    Button {
                        guard !locked else { return }
                        browsingAgent = p.id
                        pendingCrossEffort = nil
                        errorText = nil
                    } label: {
                        HStack(spacing: 5) {
                            EngineBrandIcon(agent: p.id, size: 13, tint: tint)
                            Text(ChatModelFormatter.shortProviderLabel(id: p.id, label: p.label))
                                .font(.system(size: 12, weight: .medium))
                                .lineLimit(1)
                            if locked {
                                Image(systemName: "lock.fill")
                                    .font(.system(size: 9))
                                    .opacity(0.75)
                            }
                        }
                        .padding(.horizontal, 9)
                        .frame(height: 28)
                        .foregroundStyle(tint)
                        .background(selected ? SidebarPalette.text : hover ? SidebarPalette.hover : .clear, in: Capsule())
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(locked)
                    .opacity(locked ? 0.42 : 1)
                    .onHover { inside in
                        if inside { hoveredProvider = p.id }
                        else if hoveredProvider == p.id { hoveredProvider = nil }
                    }
                    .help(locked ? "\(p.label) 暂不支持只读/问答话题" : p.label)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
        }
    }

    private var modelList: some View {
        Group {
            if loading && displayedModels.isEmpty {
                HStack {
                    Spacer()
                    ProgressView().controlSize(.small)
                    Spacer()
                }
                .padding(.vertical, 24)
            } else if displayedModels.isEmpty {
                Text("暂无可选模型")
                    .font(.system(size: 12.5))
                    .foregroundStyle(SidebarPalette.faint)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 20)
            } else {
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(displayedModels) { item in
                            let isPicked = currentBrowsing == activeAgent && selectedModelForBrowsing?.value == item.value
                            let label = ChatModelFormatter.composerModelLabel(
                                agent: currentBrowsing,
                                name: item.value == "default" ? (ChatModelFormatter.defaultEntryName(item) ?? item.label) : (item.label.isEmpty ? item.value : item.label)
                            )
                            Button {
                                pickModel(item)
                            } label: {
                                HStack(spacing: 8) {
                                    Text(label)
                                        .font(.system(size: 13.5, weight: isPicked ? .medium : .regular))
                                        .foregroundStyle(SidebarPalette.text)
                                        .lineLimit(1)
                                    Spacer(minLength: 8)
                                    if isPicked {
                                        Image(systemName: "checkmark")
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(SidebarPalette.text)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .frame(height: 32)
                                .background(
                                    RoundedRectangle(cornerRadius: 8)
                                        .fill(hoveredModelId == item.value ? SidebarPalette.hover : Color.clear)
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 8))
                            }
                            .buttonStyle(.plain)
                            .onHover { hoveredModelId = $0 ? item.value : (hoveredModelId == item.value ? nil : hoveredModelId) }
                        }
                    }
                    .padding(6)
                }
                .frame(height: min(CGFloat(displayedModels.count) * 34 + 10, 244))
            }
        }
    }

    private var effortSection: some View {
        let levels = effortLevels
        let current = effectiveEffort
        let resetTo = defaultEffortForBrowsing ?? current
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text("思考程度")
                    .font(.system(size: 12.5))
                    .foregroundStyle(SidebarPalette.soft)
                Spacer()
                if let resetTo {
                    Button {
                        pickEffort(resetTo)
                    } label: {
                        Image(systemName: "arrow.uturn.backward")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(current == resetTo ? SidebarPalette.faint.opacity(0.45) : SidebarPalette.soft)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(current == resetTo)
                    .help("恢复默认思考程度")
                }
                Text(current.map(ChatModelFormatter.effortLabel) ?? "默认")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(SidebarPalette.text)
            }

            WebEffortSlider(levels: levels, current: current) { next in
                pickEffort(next)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func pickModel(_ item: ConversationModelItem) {
        let targetAgent = currentBrowsing
        let sameEngine = targetAgent == activeAgent
        let nextEffort: String? = {
            guard supportsEffort(for: targetAgent), let supported = item.efforts, !supported.isEmpty else { return nil }
            let desired = sameEngine ? activeEffort : (pendingCrossEffort ?? provider(for: targetAgent)?.defaults?.effort)
            if let desired, supported.contains(desired) { return desired }
            return [provider(for: targetAgent)?.defaults?.effort, item.defaultEffort]
                .compactMap { $0 }
                .first { supported.contains($0) }
        }()
        errorText = nil
        pendingCrossEffort = nil
        Task {
            do {
                try await fleet.switchChatModel(target, botId: bot?.botId, agent: targetAgent, model: item.value, effort: nextEffort)
            } catch {
                errorText = error.localizedDescription
            }
        }
    }

    private func pickEffort(_ value: String) {
        let targetAgent = currentBrowsing
        let sameEngine = targetAgent == activeAgent
        if sameEngine && value == activeEffort { return }
        let targetModel = sameEngine ? (activeModel ?? selectedModelForBrowsing?.value) : selectedModelForBrowsing?.value
        if !sameEngine { pendingCrossEffort = value }
        errorText = nil
        Task {
            do {
                try await fleet.switchChatModel(target, botId: bot?.botId, agent: targetAgent, model: targetModel, effort: value)
                pendingCrossEffort = nil
            } catch {
                errorText = error.localizedDescription
            }
        }
    }
}

/// Interactive stepped slider matching Web's effort slider inside `.model-pop`.
private struct WebEffortSlider: View {
    let levels: [String]
    let current: String?
    let onSelect: (String) -> Void

    private var selectedIndex: Int {
        guard let current, let idx = levels.firstIndex(of: current) else { return 0 }
        return idx
    }

    var body: some View {
        GeometryReader { geo in
            let count = max(1, levels.count)
            let inset: CGFloat = 7
            let trackWidth = max(1, geo.size.width - inset * 2)
            let stepX: (Int) -> CGFloat = { idx in
                count == 1 ? geo.size.width / 2 : inset + trackWidth * CGFloat(idx) / CGFloat(count - 1)
            }
            let thumbX = stepX(selectedIndex)

            ZStack(alignment: .leading) {
                Capsule()
                    .fill(SidebarPalette.border)
                    .frame(height: 4)
                    .padding(.horizontal, inset)

                Capsule()
                    .fill(SidebarPalette.text)
                    .frame(width: max(4, thumbX - inset), height: 4)
                    .padding(.leading, inset)

                ForEach(Array(levels.enumerated()), id: \.offset) { idx, _ in
                    Circle()
                        .fill(idx <= selectedIndex ? SidebarPalette.text : SidebarPalette.faint.opacity(0.6))
                        .frame(width: 6, height: 6)
                        .position(x: stepX(idx), y: 12)
                }

                Circle()
                    .fill(SidebarPalette.text)
                    .frame(width: 14, height: 14)
                    .overlay(Circle().stroke(ChatColor.input, lineWidth: 2))
                    .shadow(color: .black.opacity(0.16), radius: 2, y: 1)
                    .position(x: thumbX, y: 12)
            }
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onEnded { value in
                        let clamped = max(inset, min(geo.size.width - inset, value.location.x))
                        let ratio = (clamped - inset) / trackWidth
                        let idx = count == 1 ? 0 : Int((ratio * CGFloat(count - 1)).rounded())
                        let safeIdx = max(0, min(levels.count - 1, idx))
                        onSelect(levels[safeIdx])
                    }
            )
        }
        .frame(height: 24)
    }
}
