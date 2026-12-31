import LoftKit
import SwiftUI

/// One tick per loaded user message. Every reply points back to its question, even if
/// the question itself has scrolled out of the lazy stack.
struct ChatRulerIndex {
    // The outer ScrollViewReader must resolve message IDs in the transcript only.
    enum Location: Hashable {
        case tick(String)
        case snippet(String)
    }

    struct Entry: Identifiable {
        var tick: Location { .tick(id) }
        var snippet: Location { .snippet(id) }
        let id: String
        let text: String
        let attachments: [AttachmentInfo]
        let dividerBefore: Bool

        var label: String {
            var snippet = ""
            var space = false
            for character in text {
                if character.isWhitespace { space = !snippet.isEmpty; continue }
                if space { snippet.append(" "); space = false }
                snippet.append(character)
                if snippet.count > 60 { return String(snippet.prefix(60)) + "…" }
            }
            if !snippet.isEmpty { return snippet }
            let names = attachments.map(\.name).filter { !$0.isEmpty }
            return names.isEmpty ? "（空消息）" : "[附件] " + names.joined(separator: "、")
        }
    }

    private(set) var entries: [Entry] = []
    private var questionByRow: [String: Int] = [:]
    private(set) var dividers = 0
    var visible: Bool { entries.count >= 3 }

    init(_ messages: [ChatMessage]) {
        for message in messages {
            if message.role == .user {
                entries.append(Entry(id: message.id, text: message.text, attachments: message.attachments, dividerBefore: false))
            }
            questionByRow[message.id] = max(0, entries.count - 1)
        }
    }

    init(_ messages: [ChannelMessage]) {
        var divider = false
        for message in messages {
            if message.status == "divider" {
                divider = !entries.isEmpty
            } else if message.authorKind == "user" {
                if divider { dividers += 1 }
                entries.append(Entry(id: message.id, text: message.text, attachments: message.attachments, dividerBefore: divider))
                divider = false
            }
            questionByRow[message.id] = max(0, entries.count - 1)
        }
    }

    func active(atBottom: Bool, row: String?) -> String? {
        guard !entries.isEmpty else { return nil }
        if atBottom { return entries.last?.id }
        return entries[row.flatMap { questionByRow[$0] } ?? 0].id
    }
}

struct ChatRowBounds: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] { [:] }
    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

/// Keeps scrolling feedback local to the ruler. Do not redraw the timeline on every scroll event.
@MainActor @Observable
final class RulerActivity {
    private(set) var scrolling = false
    @ObservationIgnored private var lastScroll = ContinuousClock.now

    func mark() {
        lastScroll = .now
        guard !scrolling else { return }
        scrolling = true
        Task { [weak self] in
            while let last = self?.lastScroll {
                try? await Task.sleep(until: last + .milliseconds(1600), clock: .continuous)
                if self?.lastScroll == last { self?.scrolling = false; return }
            }
        }
    }
}

struct ChatMessageRuler: View {
    let index: ChatRulerIndex
    let activeID: String?
    let viewport: CGSize
    let activity: RulerActivity
    let jump: (String) -> Void
    @ViewState var expanded = false
    @ViewState private var hoveredID: String? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 0) {
            if expanded {
                panel.transition(.opacity)
            }
            ticks
        }
        .contentShape(Rectangle())
        .onHover { inside in
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) { expanded = inside }
            if !inside { hoveredID = nil }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("消息快速定位")
        .padding(.trailing, 14)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .offset(y: -viewport.height * 0.05)
    }

    private var ticks: some View {
        let height = min(viewport.height * 0.5, CGFloat(index.entries.count * 10 + index.dividers * 6))
        return ScrollViewReader { ticksProxy in
            ScrollView(.vertical, showsIndicators: false) {
                LazyVStack(spacing: 0) {
                    ForEach(index.entries, id: \.tick) { entry in
                        let current = activeID == entry.id
                        Button { jump(entry.id) } label: {
                            Capsule()
                                .fill(current ? SidebarPalette.text : hoveredID == entry.id ? SidebarPalette.soft : SidebarPalette.faint)
                                .frame(width: current ? 16 : 10, height: 2)
                                .frame(width: 20, height: 10, alignment: .trailing)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(entry.label)
                        .accessibilityAddTraits(current ? .isSelected : [])
                        .onHover { hoveredID = $0 ? entry.id : nil }
                        .padding(.top, entry.dividerBefore ? 6 : 0)
                    }
                }
            }
            .frame(width: 20, height: height)
            .opacity(expanded || activity.scrolling ? 1 : 0.55)
            .onChange(of: activeID, initial: true) { _, id in
                if let id { ticksProxy.scrollTo(ChatRulerIndex.Location.tick(id)) }
            }
        }
    }

    private var panel: some View {
        let height = min(viewport.height * 0.6, CGFloat(index.entries.count * 30 + index.dividers * 22 + 12))
        return ScrollViewReader { panelProxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(index.entries, id: \.snippet) { entry in
                        VStack(spacing: 0) {
                            if entry.dividerBefore {
                                HStack(spacing: 6) {
                                    line
                                    Text("新对话").font(.caption).foregroundStyle(SidebarPalette.faint)
                                    line
                                }.frame(height: 22)
                            }
                            Button { jump(entry.id) } label: {
                                Text(verbatim: entry.label)
                                    .font(.system(size: 13, weight: entry.id == activeID ? .medium : .regular))
                                    .foregroundStyle(entry.id == activeID || entry.id == hoveredID ? SidebarPalette.text : SidebarPalette.soft)
                                    .lineLimit(1).truncationMode(.tail)
                                    .padding(.horizontal, 10)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .frame(height: 30)
                                    .background(entry.id == hoveredID ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .onHover { hoveredID = $0 ? entry.id : nil }
                        }
                    }
                }.padding(6)
            }
            .frame(width: min(260, max(0, viewport.width - 46)), height: height)
            .loftScrollbars()
            .background(ChatColor.background, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
            .shadow(color: .black.opacity(0.12), radius: 10, y: 3)
            .onAppear { if let activeID { panelProxy.scrollTo(ChatRulerIndex.Location.snippet(activeID), anchor: .center) } }
        }
    }

    private var line: some View {
        Rectangle().fill(SidebarPalette.border).frame(height: 1)
    }
}
