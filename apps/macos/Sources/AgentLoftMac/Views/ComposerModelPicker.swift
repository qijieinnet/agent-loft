import AppKit
import LoftKit
import SwiftUI

struct ComposerModelPicker: View {
    let selection: ComposerSelection
    @Bindable var fleet: FleetStore
    var width: CGFloat = 292
    var availableHeight: CGFloat = 520
    @ViewState private var browsing: String? = nil
    @ViewState private var hovered: String? = nil
    @ViewState private var loading = false
    @ViewState private var makeDefault = false
    @ViewState private var error: String? = nil
    @ViewState private var deferred = false
    @ViewState private var openingEffort: String? = nil
    @ViewState private var lastCommittedAgent: String? = nil
    @FocusState private var focused: String?

    private var target: ChatTarget { selection.target }
    private var active: ChannelEngine { selection.active }
    private var agent: String { browsing ?? active.agent }
    private var providers: [AgentCatalogItem] {
        guard target.conversation?.taskId == nil else { return [] }
        if let list = fleet.agentCatalogsByServer[target.server], !list.isEmpty { return list }
        return (fleet.agentsByServer[target.server] ?? []).filter { $0.enabled && $0.allowed != false }.map {
            AgentCatalogItem(id: $0.id, label: $0.label, supportsReadOnly: target.permits($0.id))
        }
    }

    private var line: some View { Rectangle().fill(SidebarPalette.text.opacity(0.08)).frame(height: 1) }

    var body: some View {
        let catalog = selection.catalog(agent, fleet: fleet)
        let options = ModelOptions(catalog, active: active, expertEffort: selection.expertEffort)
        let allowed = fleet.agentsByServer[target.server]?.first { $0.id == agent }?.models
        let models = ChatModelFormatter.visibleModels(catalog.models, allowed: allowed)
        let defaults = selection.defaultEngine.map { $0 != agent || makeDefault } ?? false
        let hasFast = options.current && options.selected?.fastMode != nil
        let showMembers = selection.bot != nil && (target.bots.count > 1 || selection.preferred != nil)
        let bar = providers
        let fixed = CGFloat((bar.count > 1 ? 54 : 36) + (showMembers ? 40 : 0) + (defaults ? 37 : 0))
        let additional = CGFloat((options.levels.isEmpty ? (hasFast ? 40 : 0) : 78) + (error != nil || deferred ? 44 : 0))
        let listHeight = min(210, max(29, availableHeight - fixed - additional))
        VStack(alignment: .leading, spacing: 0) {
            if showMembers { routeBar; line }
            if bar.count > 1 {
                providerBar(bar)
                line.padding(.bottom, 2)
            } else {
                Text("选择模型").font(.system(size: 12, weight: .medium)).foregroundStyle(SidebarPalette.faint)
                    .padding(.horizontal, 7).frame(height: 24)
            }
            modelList(models, options: options, height: listHeight)
            if !options.levels.isEmpty || hasFast {
                line.padding(.top, 4)
                EffortControls(options: options, openingEffort: options.current ? openingEffort : nil, apply: commit)
                    .id([agent, options.selected?.id ?? ""])
            }
            if defaults {
                line.padding(.top, 4)
                Button { makeDefault.toggle() } label: {
                    HStack(spacing: 8) {
                        Circle().strokeBorder(SidebarPalette.text.opacity(makeDefault ? 1 : 0.32), lineWidth: 1.5)
                            .background(makeDefault ? SidebarPalette.text : .clear, in: Circle())
                            .overlay { if makeDefault { Circle().fill(ChatColor.background).padding(4) } }
                            .frame(width: 14, height: 14)
                        Text("同时设为 \(selection.defaultName ?? "Bot") 默认引擎").lineLimit(1).font(.system(size: 12))
                        Spacer(minLength: 0)
                    }.foregroundStyle(SidebarPalette.soft).padding(.horizontal, 8).frame(height: 32).contentShape(Rectangle())
                }.buttonStyle(PickerHighlight()).accessibilityValue(makeDefault ? "开" : "关")
            }
            if error != nil || deferred {
                Text(error ?? "已切换，将在下一轮生效").font(.caption).lineLimit(2)
                    .foregroundStyle(error == nil ? SidebarPalette.soft : Color.red).padding(7)
            }
        }
        .padding(6).frame(width: width)
        .background(ChatColor.input, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
        .shadow(color: SidebarPalette.text.opacity(0.09), radius: 9, y: 6)
        .disabled(selection.pending)
        .onAppear {
            openingEffort = options.effort
            lastCommittedAgent = active.agent
        }
        .onChange(of: selection.active.agent) { _, new in
            if !selection.pending && new != lastCommittedAgent {
                lastCommittedAgent = new
                browsing = new
            }
        }
        .task {
            if let conv = target.conversation {
                do { try await fleet.loadModels(for: conv) }
                catch { if !Task.isCancelled && models.isEmpty { self.error = error.localizedDescription } }
            }
            if target.conversation?.taskId == nil, fleet.agentCatalogsByServer[target.server]?.isEmpty != false {
                await fleet.refreshAgentCatalogs(server: target.server)
            }
        }
        .task(id: agent) {
            let needsRich = !selection.hasRichCatalog(agent, fleet: fleet)
            guard needsRich else { loading = false; return }
            loading = models.isEmpty
            do { _ = try await fleet.agentModels(server: target.server, agent: agent) }
            catch { if !Task.isCancelled && models.isEmpty { self.error = error.localizedDescription } }
            if !Task.isCancelled { loading = false }
        }
    }

    private var routeBar: some View {
        HorizontalPills(selected: selection.preferred?.botId ?? "automatic") {
            routeOption(nil)
            ForEach(target.bots) { member in routeOption(member) }
        }.accessibilityLabel("默认任务分配")
    }

    private func routeOption(_ member: ChannelBotItem?) -> some View {
        let selected = selection.preferred?.botId == member?.botId
        let id = member?.botId ?? "automatic"
        let title = member.map { "@" + $0.name } ?? "自动路由"
        return Button {
            fleet.preferredBotByChannelBucket[target.bucket] = selected ? nil : member?.botId
        } label: {
            Text(title).font(.system(size: 12, weight: .medium)).lineLimit(1).truncationMode(.tail)
                .foregroundStyle(selected ? SidebarPalette.accent : SidebarPalette.soft)
                .padding(.horizontal, 9).frame(height: 28)
                .background(selected ? SidebarPalette.accent.opacity(0.12) : .clear, in: Capsule())
                .contentShape(Capsule())
        }.buttonStyle(PickerHighlight(pill: true)).id(id)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .help(member.map { selected ? "取消指定，恢复自动路由" : "默认将任务交给 \($0.name)" } ?? "恢复自动路由")
    }

    private func providerBar(_ providers: [AgentCatalogItem]) -> some View {
        HorizontalPills(selected: agent) {
            ForEach(providers) { provider in
                let locked = target.readOnly && (provider.supportsReadOnly == false || !target.permits(provider.id))
                let selected = agent == provider.id
                let hover = hovered == provider.id && !locked
                let tint = selected ? ChatColor.background : hover ? SidebarPalette.text : SidebarPalette.soft
                Button {
                    browsing = provider.id
                    error = nil
                    deferred = false
                } label: {
                    HStack(spacing: 5) {
                        EngineBrandIcon(agent: provider.id, size: 13, tint: tint)
                        Text(ChatModelFormatter.shortProviderLabel(id: provider.id, label: provider.label))
                            .font(.system(size: 12, weight: .medium)).lineLimit(1)
                        if locked { MessageGlyph.shield.image(11).opacity(0.7) }
                    }.padding(.horizontal, 9).frame(height: 28).foregroundStyle(tint)
                        .background(selected ? SidebarPalette.text : hover ? SidebarPalette.hover : .clear, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain).disabled(locked).opacity(locked ? 0.42 : 1)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .help(locked ? "\(provider.label) 暂不支持只读/问答话题" : provider.label)
                .onHover { inside in
                    if inside { hovered = provider.id } else if hover { hovered = nil }
                }.id(provider.id)
            }
        }
    }

    @ViewBuilder private func modelList(_ items: [ConversationModelItem], options: ModelOptions, height: CGFloat) -> some View {
        if items.isEmpty {
            Group {
                if loading { ProgressView().controlSize(.small) }
                else { Text("暂无可选模型").font(.system(size: 12.5)).foregroundStyle(SidebarPalette.faint) }
            }.frame(maxWidth: .infinity).frame(height: min(height, 56))
        } else {
            let picked = options.current ? options.selected?.value : nil
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(items) { item in
                            let selected = item.value == picked
                            Button {
                                if !selected || makeDefault { commit(options.switching(to: item)) }
                            } label: {
                                HStack(spacing: 8) {
                                    Text(ChatModelFormatter.composerModelLabel(agent: agent, name: item.label.isEmpty ? item.value : item.label))
                                        .font(.system(size: 14)).lineLimit(1)
                                    Spacer(minLength: 0)
                                    if selected { MessageGlyph.check.image(15) }
                                }.foregroundStyle(SidebarPalette.text).padding(.horizontal, 7).frame(height: 29).contentShape(Rectangle())
                            }.buttonStyle(PickerHighlight()).focused($focused, equals: item.value)
                                .accessibilityAddTraits(selected ? .isSelected : []).id(item.value)
                        }
                    }
                }
                .frame(height: min(CGFloat(items.count) * 29, height))
                .padding(.trailing, -5)
                .onChange(of: agent, initial: true) { _, _ in
                    let id = items.first { $0.value == picked }?.value ?? items[0].value
                    proxy.scrollTo(id)
                    focused = id
                }
                .onKeyPress(keys: [.upArrow, .downArrow, .home, .end]) { key in
                    guard let index = items.firstIndex(where: { $0.value == focused }) else { return .ignored }
                    let next = key.key == .home ? 0 : key.key == .end ? items.count - 1 : index + (key.key == .upArrow ? -1 : 1)
                    if items.indices.contains(next) { focused = items[next].value; proxy.scrollTo(items[next].value) }
                    return .handled
                }
            }
        }
    }

    private func commit(_ update: ModelUpdate) {
        let useDefault: Bool
        switch update {
        case .model: useDefault = makeDefault
        case .effort, .fast: useDefault = false
        }
        error = nil
        deferred = false
        Task {
            do {
                deferred = try await fleet.switchChatModel(selection, update: update, makeDefault: useDefault)
                lastCommittedAgent = selection.active.agent
                if useDefault { makeDefault = false }
            } catch { self.error = error.localizedDescription }
        }
    }
}

private struct PickerHighlight: ButtonStyle {
    var pill = false
    @ViewState private var hover = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.background(hover || configuration.isPressed ? SidebarPalette.hover : .clear,
                                       in: RoundedRectangle(cornerRadius: pill ? 14 : 8))
            .onHover { hover = $0 }
    }
}

private struct HorizontalPills<Content: View>: View {
    let selected: String
    @ViewBuilder var content: () -> Content
    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4, content: content).padding(.horizontal, 6)
                    .background(HorizontalWheelBridge())
            }.frame(height: 28).padding(.top, 6).padding(.bottom, 5)
                .onChange(of: selected, initial: true) { _, id in proxy.scrollTo(id) }
        }
    }
}

/// Convert a mouse's vertical wheel only over an overflowing horizontal row. Keep trackpad x events native.
private struct HorizontalWheelBridge: NSViewRepresentable {
    func makeNSView(context: Context) -> WheelView { WheelView() }
    func updateNSView(_ nsView: WheelView, context: Context) {}
    final class WheelView: NSView {
        private var monitor: Any?
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
            guard window != nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
                guard let self, let window = self.window, event.window === window,
                      abs(event.scrollingDeltaY) > abs(event.scrollingDeltaX),
                      let scroll = self.enclosingScrollView, let doc = scroll.documentView,
                      scroll.bounds.contains(scroll.convert(event.locationInWindow, from: nil)) else { return event }
                let clip = scroll.contentView
                let limit = doc.frame.width - clip.bounds.width
                guard limit > 0 else { return event }
                let distance = event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 1 : scroll.horizontalLineScroll)
                clip.scroll(to: NSPoint(x: min(limit, max(0, clip.bounds.minX - distance)), y: 0))
                scroll.reflectScrolledClipView(clip)
                return nil
            }
        }
    }
}
