import LoftKit
import SwiftUI

/// Renders pending Approvals (auto-grouping batchable approvals) and Ask-User Question cards natively.
struct InteractionCardsView: View {
    let serverProfileId: String
    let interactions: [InteractionRecord]
    @Bindable var fleet: FleetStore

    var body: some View {
        let active = interactions.filter { $0.settled == nil }
        // Group batchable approvals strictly by `convKey` so multi-bot group channels
        // never mix approvals from distinct Bot conversations into one `decide-batch` call.
        let batchableByConv = Dictionary(grouping: active.filter(\.isBatchableApproval), by: \.convKey)
        let sortedBatchGroups = batchableByConv.keys.sorted().compactMap { key in
            batchableByConv[key]
        }
        let standaloneApprovals = active.filter { $0.spec.kind == "approval" && !$0.isBatchableApproval }
        let questions = active.filter { $0.spec.kind == "question" }

        if !active.isEmpty {
            VStack(spacing: 8) {
                ForEach(Array(sortedBatchGroups.enumerated()), id: \.offset) { _, group in
                    if group.count >= 2 {
                        BatchApprovalCard(serverProfileId: serverProfileId, items: group, fleet: fleet)
                    } else if let only = group.first {
                        SingleApprovalCard(serverProfileId: serverProfileId, item: only, fleet: fleet)
                    }
                }

                ForEach(standaloneApprovals) { item in
                    SingleApprovalCard(serverProfileId: serverProfileId, item: item, fleet: fleet)
                }

                ForEach(questions) { item in
                    QuestionCardView(serverProfileId: serverProfileId, item: item, fleet: fleet)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
    }
}

private struct BatchApprovalCard: View {
    let serverProfileId: String
    let items: [InteractionRecord]
    @Bindable var fleet: FleetStore
    @ViewState private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.shield.fill")
                    .foregroundStyle(.orange)
                Text("\(items.count) 项待授权操作")
                    .font(.callout.weight(.semibold))
                Spacer()
                Button {
                    withAnimation(.easeInOut(duration: 0.15)) { expanded.toggle() }
                } label: {
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
            }

            if expanded {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(items) { item in
                        HStack(alignment: .top, spacing: 8) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.spec.title).font(.caption.weight(.medium))
                                if let detail = item.spec.detail, !detail.isEmpty {
                                    Text(detail).font(.caption2.monospaced()).foregroundStyle(.secondary).lineLimit(2)
                                }
                            }
                            Spacer()
                            Button("允许") {
                                Task { await fleet.decideInteraction(serverProfileId: serverProfileId, id: item.id, decision: "allow-once") }
                            }
                            .controlSize(.small)
                            Button("拒绝") {
                                Task { await fleet.decideInteraction(serverProfileId: serverProfileId, id: item.id, decision: "deny") }
                            }
                            .controlSize(.small)
                        }
                        .padding(6)
                        .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.04)))
                    }
                }
            } else {
                Text(items.map(\.spec.title).joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }

            HStack(spacing: 8) {
                Button("全部允许一次") {
                    Task { await fleet.decideBatch(serverProfileId: serverProfileId, ids: items.map(\.id), decision: "allow-once") }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)

                Button("全部拒绝") {
                    Task { await fleet.decideBatch(serverProfileId: serverProfileId, ids: items.map(\.id), decision: "deny") }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                Spacer()
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color.orange.opacity(0.09)))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.orange.opacity(0.35), lineWidth: 1))
    }
}

private struct SingleApprovalCard: View {
    let serverProfileId: String
    let item: InteractionRecord
    @Bindable var fleet: FleetStore

    private var isHighRisk: Bool { item.spec.highRisk == true }
    private var tint: Color { isHighRisk ? .red : .orange }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: isHighRisk ? "exclamationmark.shield.fill" : "hand.raised.fill")
                    .foregroundStyle(tint)
                Text(item.spec.title)
                    .font(.callout.weight(.semibold))
                if let risk = item.spec.riskLabel, !risk.isEmpty {
                    Text(risk)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(tint.opacity(0.16)))
                        .foregroundStyle(tint)
                }
                Spacer()
            }

            if let detail = item.spec.detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(6)
                    .textSelection(.enabled)
            }

            HStack(spacing: 8) {
                Button(item.spec.allowLabel ?? "允许一次") {
                    Task { await fleet.decideInteraction(serverProfileId: serverProfileId, id: item.id, decision: "allow-once") }
                }
                .buttonStyle(.borderedProminent)
                .tint(isHighRisk ? .red : .accentColor)
                .controlSize(.small)

                if item.spec.allowToolSession == true {
                    Button("本会话允许此类") {
                        Task { await fleet.decideInteraction(serverProfileId: serverProfileId, id: item.id, decision: "allow-tool-session") }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                } else if item.spec.allowSession == true {
                    Button("本会话全部允许") {
                        Task { await fleet.decideInteraction(serverProfileId: serverProfileId, id: item.id, decision: "allow-session") }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                if let alwaysLabel = item.spec.alwaysLabel, !alwaysLabel.isEmpty {
                    Button(alwaysLabel) {
                        Task { await fleet.decideInteraction(serverProfileId: serverProfileId, id: item.id, decision: "allow-always") }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                Button(item.spec.denyLabel ?? "拒绝") {
                    Task { await fleet.decideInteraction(serverProfileId: serverProfileId, id: item.id, decision: "deny") }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Spacer()
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).fill(tint.opacity(0.08)))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(tint.opacity(0.32), lineWidth: 1))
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
                    .foregroundStyle(Color.accentColor)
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
        .background(RoundedRectangle(cornerRadius: 10).fill(Color.accentColor.opacity(0.07)))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.accentColor.opacity(0.3), lineWidth: 1))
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
                            .foregroundStyle(isSelected ? Color.accentColor : .secondary)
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
                            .fill(isSelected ? Color.accentColor.opacity(0.14) : Color.primary.opacity(0.04))
                    )
                }
                .buttonStyle(.plain)
            }
        }
    }
}
