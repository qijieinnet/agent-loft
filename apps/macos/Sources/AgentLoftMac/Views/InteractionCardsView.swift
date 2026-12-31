import LoftKit
import SwiftUI

extension InteractionRecord {
    var channelTopic: String? {
        guard let separator = convKey.range(of: ":topic:") else { return nil }
        return String(convKey[separator.upperBound...])
    }

    func ownerName(in channel: ChannelSummary?) -> String? {
        guard let channel else { return nil }
        let base = convKey.components(separatedBy: ":topic:")[0]
        return channel.bots?.first { base == "ch:\(channel.id):\($0.botId)" }?.name
    }
}

/// Preserve the first position of each conversation, as in Web groupPendingInteractions.
struct InteractionGroup: Identifiable {
    let id: String
    private(set) var items: [InteractionRecord]

    static func pending(_ interactions: [InteractionRecord]) -> [Self] {
        var groups: [Self] = []
        var positions: [String: Int] = [:]
        for ix in interactions where ix.settled == nil {
            if ix.isBatchableApproval {
                if let index = positions[ix.convKey] {
                    groups[index].items.append(ix)
                    continue
                }
                positions[ix.convKey] = groups.count
            }
            groups.append(Self(id: ix.id, items: [ix]))
        }
        return groups
    }
}

struct InteractionCardsView: View {
    let serverProfileId: String
    let interactions: [InteractionRecord]
    @Bindable var fleet: FleetStore
    var channel: ChannelSummary? = nil

    var body: some View {
        if !interactions.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(InteractionGroup.pending(interactions)) { group in
                    if let first = group.items.first {
                        let owner = first.ownerName(in: channel)
                        VStack(alignment: .leading, spacing: 4) {
                            if group.items.count == 1, let owner {
                                Text("来自群组成员「\(owner)」的请求：")
                                    .font(.system(size: 12)).foregroundStyle(SidebarPalette.faint)
                            }
                            if first.spec.kind == "approval" {
                                ApprovalCard(items: group.items, owner: owner,
                                             isAdmin: fleet.currentUserByServer[serverProfileId]?.role == "admin") { ids, decision in
                                    await fleet.submitApproval(serverProfileId: serverProfileId, ids: ids, decision: decision)
                                }
                            } else if first.spec.kind == "question" {
                                QuestionCardView(serverProfileId: serverProfileId, item: first, fleet: fleet)
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 6)
        }
    }
}

private struct QuestionCardView: View {
    let serverProfileId: String
    let item: InteractionRecord
    @Bindable var fleet: FleetStore
    @ViewState private var freeText: String = ""

    var body: some View {
        let questions = item.spec.questions ?? []
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.circle.fill")
                    .foregroundStyle(SidebarPalette.text)
                Text(item.spec.title)
                    .font(.callout.weight(.semibold))
                Spacer()
            }

            ForEach(Array(questions.enumerated()), id: \.offset) { qIdx, q in
                VStack(alignment: .leading, spacing: 6) {
                    Text(q.question)
                        .font(.callout)
                    let selectedSet = Set((item.selections?.indices.contains(qIdx) == true ? item.selections![qIdx] : []))
                    FlowOptionsView(options: q.options, selectedIndices: selectedSet) { oIdx in
                        let nextSelected = !selectedSet.contains(oIdx)
                        Task {
                            await fleet.selectQuestionOption(
                                serverProfileId: serverProfileId,
                                id: item.id,
                                questionIndex: qIdx,
                                optionIndex: oIdx,
                                selected: nextSelected
                            )
                        }
                    }
                }
            }

            HStack(spacing: 8) {
                TextField("补充说明或自由作答…", text: $freeText)
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.small)
                Button("提交") {
                    Task {
                        let trimmed = freeText.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            await fleet.answerQuestionText(serverProfileId: serverProfileId, id: item.id, text: trimmed)
                            freeText = ""
                        } else {
                            await fleet.submitQuestion(serverProfileId: serverProfileId, id: item.id)
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)

                Button("跳过") {
                    Task { await fleet.skipQuestion(serverProfileId: serverProfileId, id: item.id) }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).fill(SidebarPalette.text.opacity(0.07)))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(SidebarPalette.text.opacity(0.3), lineWidth: 1))
    }
}

private struct FlowOptionsView: View {
    let options: [QuestionOptionDTO]
    let selectedIndices: Set<Int>
    let onToggle: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(options.enumerated()), id: \.offset) { idx, opt in
                let isSelected = selectedIndices.contains(idx)
                Button {
                    onToggle(idx)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(isSelected ? SidebarPalette.text : .secondary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(opt.label).font(.caption.weight(isSelected ? .semibold : .regular))
                            if let desc = opt.description, !desc.isEmpty {
                                Text(desc).font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 7)
                            .fill(isSelected ? SidebarPalette.text.opacity(0.14) : Color.primary.opacity(0.04))
                    )
                }
                .buttonStyle(.plain)
            }
        }
    }
}
