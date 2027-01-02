import AppKit
import LoftKit
import SwiftUI

/// Native SwiftUI + Apple Charts renderer for OpenUI Lang blocks (zero WebView).
struct OpenUIRendererView: View {
    let source: String
    var media: ChatPhotoSource? = nil
    var streaming = false
    var onToAssistant: ((String, [String: String]) -> Void)? = nil

    @ViewState private var reactiveState: [String: OpenUIValue] = [:]
    @ViewState private var activeTabs: [String: String] = [:]
    @ViewState private var formValidationError: String? = nil
    @ViewState private var submittedKeys: Set<String> = []

    private final class RenderBudget {
        var remaining: Int
        init(limit: Int) { self.remaining = limit }
        func consume() -> Bool {
            guard remaining > 0 else { return false }
            remaining -= 1
            return true
        }
    }

    var body: some View {
        if let doc = OpenUIParser.parse(source) {
            let budget = RenderBudget(limit: Self.maxTotalNodes)
            VStack(alignment: .leading, spacing: 10) {
                renderNode(doc.root, in: doc, depth: 0, budget: budget)
            }
            .onChange(of: source, initial: true) { _, _ in
                for (k, v) in doc.initialState where reactiveState[k] == nil {
                    reactiveState[k] = v
                }
            }
        } else {
            Text(source)
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.04)))
        }
    }

    private func eval(_ value: OpenUIValue, in doc: OpenUIDocument) -> OpenUIValue {
        let resolved = doc.resolve(value)
        if case .stateRef(let key) = resolved {
            return reactiveState[key] ?? doc.initialState[key] ?? .null
        }
        return resolved
    }

    private static let maxRenderDepth = 16
    private static let maxTotalNodes = 256
    private static let maxActionSteps = 16

    private func safeInt(_ value: Double?, default fallback: Int, min lo: Int = Int.min / 2, max hi: Int = Int.max / 2) -> Int {
        guard let v = value, v.isFinite else { return fallback }
        let clamped = Swift.min(Swift.max(v, Double(lo)), Double(hi))
        return Int(clamped)
    }

    private func renderNode(_ raw: OpenUIValue, in doc: OpenUIDocument, depth: Int, budget: RenderBudget) -> AnyView {
        guard depth < Self.maxRenderDepth, budget.consume() else {
            return AnyView(EmptyView())
        }
        let node = eval(raw, in: doc)
        guard case .component(let name, let args) = node else {
            if let text = node.stringValue {
                return AnyView(Text(text).font(.callout))
            }
            return AnyView(EmptyView())
        }

        switch name {
        case "Image", "ImageGallery":
            if streaming { return AnyView(ProgressView().controlSize(.small)) }
            guard let media else { return AnyView(Text("当前消息缺少图片所属的会话").foregroundStyle(.secondary)) }
            do {
                let gallery = try ReplyGallery(component: name, args: args) { eval($0, in: doc) }
                return AnyView(ReplyGalleryView(gallery: gallery, source: media).id(gallery))
            } catch {
                return AnyView(Text(error.localizedDescription).foregroundStyle(.secondary))
            }
        case "Stack":
            let children = eval(args.first ?? .array([]), in: doc).arrayValue ?? []
            let direction = args.count > 1 ? eval(args[1], in: doc).stringValue ?? "vertical" : "vertical"
            let gap = CGFloat(safeInt(args.count > 2 ? eval(args[2], in: doc).doubleValue : nil, default: 10, min: 0, max: 64))
            if direction == "horizontal" || direction == "row" {
                return AnyView(
                    HStack(alignment: .top, spacing: gap) {
                        ForEach(Array(children.prefix(64).enumerated()), id: \.offset) { _, child in
                            renderNode(child, in: doc, depth: depth + 1, budget: budget)
                        }
                    }
                )
            }
            return AnyView(
                VStack(alignment: .leading, spacing: gap) {
                    ForEach(Array(children.prefix(64).enumerated()), id: \.offset) { _, child in
                        renderNode(child, in: doc, depth: depth + 1, budget: budget)
                    }
                }
            )

        case "Grid":
            let children = eval(args.first ?? .array([]), in: doc).arrayValue ?? []
            let cols = safeInt(args.count > 1 ? eval(args[1], in: doc).doubleValue : nil, default: 2, min: 1, max: 6)
            let gap = CGFloat(safeInt(args.count > 2 ? eval(args[2], in: doc).doubleValue : nil, default: 10, min: 0, max: 48))
            let gridItems = Array(repeating: GridItem(.flexible(), spacing: gap, alignment: .top), count: cols)
            return AnyView(
                LazyVGrid(columns: gridItems, alignment: .leading, spacing: gap) {
                    ForEach(Array(children.prefix(64).enumerated()), id: \.offset) { _, child in
                        renderNode(child, in: doc, depth: depth + 1, budget: budget)
                    }
                }
            )

        case "Card":
            let children = eval(args.first ?? .array([]), in: doc).arrayValue ?? []
            let title = args.count > 1 ? eval(args[1], in: doc).stringValue : nil
            let subtitle = args.count > 2 ? eval(args[2], in: doc).stringValue : nil
            return AnyView(
                VStack(alignment: .leading, spacing: 10) {
                    if let title, !title.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(title).font(.headline)
                            if let subtitle, !subtitle.isEmpty {
                                Text(subtitle).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    ForEach(Array(children.prefix(64).enumerated()), id: \.offset) { _, child in
                        renderNode(child, in: doc, depth: depth + 1, budget: budget)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 10).fill(Color.primary.opacity(0.035)))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.primary.opacity(0.09), lineWidth: 1))
            )

        case "Divider":
            return AnyView(Divider())

        case "Header":
            let title = args.first.flatMap { eval($0, in: doc).stringValue } ?? ""
            let subtitle = args.count > 1 ? eval(args[1], in: doc).stringValue : nil
            return AnyView(
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.title3.bold())
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle).font(.caption).foregroundStyle(.secondary)
                    }
                }
            )

        case "Text":
            let content = args.first.flatMap { eval($0, in: doc).stringValue } ?? ""
            let tone = args.count > 2 ? eval(args[2], in: doc).stringValue : nil
            return AnyView(
                Text(content)
                    .font(.callout)
                    .foregroundStyle(toneColor(tone) ?? .primary)
            )

        case "Metric":
            let label = args.first.flatMap { eval($0, in: doc).stringValue } ?? ""
            let value = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? "") : ""
            let delta = args.count > 2 ? eval(args[2], in: doc).stringValue : nil
            let tone = args.count > 3 ? eval(args[3], in: doc).stringValue : nil
            let color = toneColor(tone) ?? SidebarPalette.text
            return AnyView(
                VStack(alignment: .leading, spacing: 4) {
                    Text(label)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(value)
                        .font(.title3.bold().monospacedDigit())
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    if let delta, !delta.isEmpty {
                        Text(delta)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(color)
                            .lineLimit(1)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 9).fill(color.opacity(0.07)))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(color.opacity(0.22), lineWidth: 1))
            )

        case "Badge":
            let label = args.first.flatMap { eval($0, in: doc).stringValue } ?? ""
            let tone = args.count > 1 ? eval(args[1], in: doc).stringValue : nil
            let color = toneColor(tone) ?? SidebarPalette.text
            return AnyView(
                Text(label)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(color.opacity(0.16)))
                    .foregroundStyle(color)
            )

        case "Callout":
            let title = args.first.flatMap { eval($0, in: doc).stringValue } ?? ""
            let body = args.count > 1 ? eval(args[1], in: doc).stringValue : nil
            let tone = args.count > 2 ? eval(args[2], in: doc).stringValue : "info"
            let color = toneColor(tone) ?? .blue
            return AnyView(
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: toneSymbol(tone))
                        .foregroundStyle(color)
                        .padding(.top, 1)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title).font(.callout.weight(.semibold))
                        if let body, !body.isEmpty {
                            Text(body).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 9).fill(color.opacity(0.08)))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(color.opacity(0.25), lineWidth: 1))
            )

        case "Progress":
            let label = args.first.flatMap { eval($0, in: doc).stringValue } ?? ""
            let rawVal = args.count > 1 ? (eval(args[1], in: doc).doubleValue ?? 0) : 0
            let rawMax = args.count > 2 ? (eval(args[2], in: doc).doubleValue ?? 100) : 100
            let safeMax = rawMax.isFinite && rawMax > 0 ? rawMax : 100
            let safeVal = rawVal.isFinite ? min(max(rawVal, 0), safeMax) : 0
            let tone = args.count > 3 ? eval(args[3], in: doc).stringValue : nil
            return AnyView(
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(label).font(.caption.weight(.medium))
                        Spacer()
                        Text("\(safeInt(safeVal, default: 0))/\(safeInt(safeMax, default: 100))")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    ProgressView(value: safeVal, total: safeMax)
                        .tint(toneColor(tone) ?? SidebarPalette.text)
                }
            )

        case "KeyValue":
            let items = eval(args.first ?? .array([]), in: doc).arrayValue ?? []
            return AnyView(
                VStack(spacing: 5) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        if let obj = eval(item, in: doc).objectDict {
                            HStack {
                                Text(obj["label"]?.stringValue ?? "").font(.caption).foregroundStyle(.secondary)
                                Spacer()
                                Text(obj["value"]?.stringValue ?? "").font(.caption.weight(.medium))
                            }
                        }
                    }
                }
            )

        case "Table":
            return renderTable(args: args, in: doc)

        case "Chart":
            return renderChart(args: args, in: doc)

        case "Tabs":
            return renderTabs(args: args, in: doc, depth: depth + 1, budget: budget)

        case "Accordion":
            return renderAccordion(args: args, in: doc, depth: depth + 1, budget: budget)

        case "Switch":
            let nameKey = args.first.flatMap { eval($0, in: doc).stringValue } ?? "switch"
            let label = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? nameKey) : nameKey
            let stateKey = (args.count > 2) ? stateKeyOf(args[2], doc: doc) ?? "$\(nameKey)" : "$\(nameKey)"
            let initialVal = args.count > 2 ? eval(args[2], in: doc).boolValue : nil
            let binding = Binding<Bool>(
                get: { (reactiveState[stateKey] ?? doc.initialState[stateKey])?.boolValue ?? initialVal ?? false },
                set: { reactiveState[stateKey] = .bool($0) }
            )
            return AnyView(Toggle(label, isOn: binding).toggleStyle(.switch).controlSize(.small))

        case "Checkbox":
            let nameKey = args.first.flatMap { eval($0, in: doc).stringValue } ?? "check"
            let label = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? nameKey) : nameKey
            let stateKey = (args.count > 2) ? stateKeyOf(args[2], doc: doc) ?? "$\(nameKey)" : "$\(nameKey)"
            let initialVal = args.count > 2 ? eval(args[2], in: doc).boolValue : nil
            let binding = Binding<Bool>(
                get: { (reactiveState[stateKey] ?? doc.initialState[stateKey])?.boolValue ?? initialVal ?? false },
                set: { reactiveState[stateKey] = .bool($0) }
            )
            return AnyView(Toggle(label, isOn: binding).toggleStyle(.checkbox).controlSize(.small))

        case "Input":
            let nameKey = args.first.flatMap { eval($0, in: doc).stringValue } ?? "input"
            let label = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? nameKey) : nameKey
            let placeholder = args.count > 2 ? (eval(args[2], in: doc).stringValue ?? "") : ""
            let stateKey = (args.count > 3) ? stateKeyOf(args[3], doc: doc) ?? "$\(nameKey)" : "$\(nameKey)"
            let initialVal = args.count > 3 ? eval(args[3], in: doc).stringValue : nil
            let binding = Binding<String>(
                get: { (reactiveState[stateKey] ?? doc.initialState[stateKey])?.stringValue ?? initialVal ?? "" },
                set: { reactiveState[stateKey] = .string($0) }
            )
            return AnyView(
                VStack(alignment: .leading, spacing: 3) {
                    Text(label).font(.caption).foregroundStyle(.secondary)
                    TextField(placeholder, text: binding)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                }
            )

        case "TextArea":
            let nameKey = args.first.flatMap { eval($0, in: doc).stringValue } ?? "textarea"
            let label = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? nameKey) : nameKey
            let stateKey = (args.count > 3) ? stateKeyOf(args[3], doc: doc) ?? "$\(nameKey)" : "$\(nameKey)"
            let initialVal = args.count > 3 ? eval(args[3], in: doc).stringValue : nil
            let binding = Binding<String>(
                get: { (reactiveState[stateKey] ?? doc.initialState[stateKey])?.stringValue ?? initialVal ?? "" },
                set: { reactiveState[stateKey] = .string($0) }
            )
            return AnyView(
                VStack(alignment: .leading, spacing: 3) {
                    Text(label).font(.caption).foregroundStyle(.secondary)
                    TextEditor(text: binding)
                        .font(.callout)
                        .frame(minHeight: 68)
                        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.primary.opacity(0.14)))
                }
            )

        case "Select", "RadioGroup":
            let nameKey = args.first.flatMap { eval($0, in: doc).stringValue } ?? "select"
            let label = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? nameKey) : nameKey
            let rawOptions = args.count > 2 ? (eval(args[2], in: doc).arrayValue ?? []) : []
            let options: [(value: String, label: String)] = rawOptions.compactMap { opt in
                let resolved = eval(opt, in: doc)
                if let s = resolved.stringValue { return (s, s) }
                if let obj = resolved.objectDict,
                   let v = obj["value"]?.stringValue ?? obj["label"]?.stringValue {
                    return (v, obj["label"]?.stringValue ?? v)
                }
                return nil
            }
            let stateKey = (args.count > 3) ? stateKeyOf(args[3], doc: doc) ?? "$\(nameKey)" : "$\(nameKey)"
            let initialVal = args.count > 3 ? eval(args[3], in: doc).stringValue : nil
            let fallback = options.first?.value ?? ""
            let binding = Binding<String>(
                get: { (reactiveState[stateKey] ?? doc.initialState[stateKey])?.stringValue ?? initialVal ?? fallback },
                set: { reactiveState[stateKey] = .string($0) }
            )
            return AnyView(
                HStack {
                    Text(label).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    Picker(label, selection: binding) {
                        ForEach(options, id: \.value) { opt in
                            Text(opt.label).tag(opt.value)
                        }
                    }
                    .labelsHidden()
                    .controlSize(.small)
                }
            )

        case "Slider":
            let nameKey = args.first.flatMap { eval($0, in: doc).stringValue } ?? "slider"
            let label = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? nameKey) : nameKey
            let minRaw = args.count > 2 ? (eval(args[2], in: doc).doubleValue ?? 0) : 0
            let maxRaw = args.count > 3 ? (eval(args[3], in: doc).doubleValue ?? 100) : 100
            let stepRaw = args.count > 4 ? (eval(args[4], in: doc).doubleValue ?? 1) : 1
            let minVal = minRaw.isFinite ? minRaw : 0
            let maxVal = (maxRaw.isFinite && maxRaw > minVal) ? maxRaw : (minVal + 100)
            let stepVal = (stepRaw.isFinite && stepRaw > 0) ? stepRaw : 1
            let stateKey = (args.count > 5) ? stateKeyOf(args[5], doc: doc) ?? "$\(nameKey)" : "$\(nameKey)"
            let initialVal = args.count > 5 ? eval(args[5], in: doc).doubleValue : nil
            let binding = Binding<Double>(
                get: {
                    let v = (reactiveState[stateKey] ?? doc.initialState[stateKey])?.doubleValue ?? initialVal ?? minVal
                    return v.isFinite ? min(max(v, minVal), maxVal) : minVal
                },
                set: { reactiveState[stateKey] = .number($0) }
            )
            return AnyView(
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(label).font(.caption).foregroundStyle(.secondary)
                        Spacer()
                        Text("\(safeInt(binding.wrappedValue, default: 0))").font(.caption.monospacedDigit())
                    }
                    Slider(value: binding, in: minVal...maxVal, step: stepVal)
                }
            )

        case "Form":
            let formName = args.first.flatMap { eval($0, in: doc).stringValue } ?? "form"
            let children = args.count > 1 ? (eval(args[1], in: doc).arrayValue ?? []) : []
            let submitLabel = args.count > 2 ? eval(args[2], in: doc).stringValue : "提交"
            let actionExpr = args.count > 3 ? doc.resolve(args[3]) : .null
            let submitKey = "form:\(formName):\(submitLabel ?? "")"
            let isSubmitted = submittedKeys.contains(submitKey)
            return AnyView(
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(children.prefix(64).enumerated()), id: \.offset) { _, child in
                        renderNode(child, in: doc, depth: depth + 1, budget: budget)
                    }
                    if let formValidationError {
                        Text(formValidationError).font(.caption).foregroundStyle(.red)
                    }
                    if let submitLabel, !submitLabel.isEmpty {
                        Button(isSubmitted ? "已提交" : submitLabel) {
                            submitFormNode(children: children, submitLabel: submitLabel, actionExpr: actionExpr, submitKey: submitKey, in: doc)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(isSubmitted)
                    }
                }
            )

        case "ButtonRow":
            let buttons = eval(args.first ?? .array([]), in: doc).arrayValue ?? []
            return AnyView(
                HStack(spacing: 8) {
                    ForEach(Array(buttons.prefix(16).enumerated()), id: \.offset) { _, btn in
                        renderNode(btn, in: doc, depth: depth + 1, budget: budget)
                    }
                }
            )

        case "Button":
            let label = args.first.flatMap { eval($0, in: doc).stringValue } ?? "操作"
            let actionExpr = args.count > 1 ? doc.resolve(args[1]) : .null
            let variant = args.count > 2 ? eval(args[2], in: doc).stringValue : nil
            let isDisabled = args.count > 4 ? (eval(args[4], in: doc).boolValue ?? false) : false
            return AnyView(
                Button(label) {
                    runAction(actionExpr, in: doc)
                }
                .buttonStyle(.borderedProminent)
                .tint(variant == "ghost" ? .secondary : SidebarPalette.text)
                .controlSize(.small)
                .disabled(isDisabled)
            )

        default:
            return AnyView(EmptyView())
        }
    }

    private func collectFormFields(from nodes: [OpenUIValue], in doc: OpenUIDocument, depth: Int = 0) -> (values: [String: String], missingRequired: [String]) {
        guard depth < 12 else { return ([:], []) }
        var values: [String: String] = [:]
        var missing: [String] = []
        for raw in nodes {
            let node = doc.resolve(raw)
            guard case .component(let kind, let args) = node else { continue }
            switch kind {
            case "Input", "TextArea":
                let name = args.first.flatMap { eval($0, in: doc).stringValue } ?? kind.lowercased()
                let label = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? name) : name
                let stateKey = args.count > 3 ? (stateKeyOf(args[3], doc: doc) ?? "$\(name)") : "$\(name)"
                let val = (reactiveState[stateKey] ?? doc.initialState[stateKey])?.stringValue ?? (args.count > 3 ? eval(args[3], in: doc).stringValue : nil) ?? ""
                let required = args.count > 4 ? (eval(args[4], in: doc).boolValue ?? false) : false
                if required && val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    missing.append(label)
                }
                values[name] = val
            case "Select", "RadioGroup":
                let name = args.first.flatMap { eval($0, in: doc).stringValue } ?? kind.lowercased()
                let label = args.count > 1 ? (eval(args[1], in: doc).stringValue ?? name) : name
                let rawOptions = args.count > 2 ? (eval(args[2], in: doc).arrayValue ?? []) : []
                let firstOpt: String = rawOptions.first.flatMap { opt in
                    let r = eval(opt, in: doc)
                    return r.stringValue ?? r.objectDict?["value"]?.stringValue ?? r.objectDict?["label"]?.stringValue
                } ?? ""
                let stateKey = args.count > 3 ? (stateKeyOf(args[3], doc: doc) ?? "$\(name)") : "$\(name)"
                let val = (reactiveState[stateKey] ?? doc.initialState[stateKey])?.stringValue ?? (args.count > 3 ? eval(args[3], in: doc).stringValue : nil) ?? firstOpt
                let required = args.count > 4 ? (eval(args[4], in: doc).boolValue ?? false) : false
                if required && val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    missing.append(label)
                }
                values[name] = val
            case "Switch", "Checkbox":
                let name = args.first.flatMap { eval($0, in: doc).stringValue } ?? kind.lowercased()
                let stateKey = args.count > 2 ? (stateKeyOf(args[2], doc: doc) ?? "$\(name)") : "$\(name)"
                let val = (reactiveState[stateKey] ?? doc.initialState[stateKey])?.boolValue ?? (args.count > 2 ? eval(args[2], in: doc).boolValue : nil) ?? false
                values[name] = val ? "true" : "false"
            case "Slider":
                let name = args.first.flatMap { eval($0, in: doc).stringValue } ?? "slider"
                let minVal = args.count > 2 ? (eval(args[2], in: doc).doubleValue ?? 0) : 0
                let stateKey = args.count > 5 ? (stateKeyOf(args[5], doc: doc) ?? "$\(name)") : "$\(name)"
                let val = (reactiveState[stateKey] ?? doc.initialState[stateKey])?.doubleValue ?? (args.count > 5 ? eval(args[5], in: doc).doubleValue : nil) ?? minVal
                values[name] = String(safeInt(val, default: 0))
            default:
                if let childArr = args.first.flatMap({ eval($0, in: doc).arrayValue }) {
                    let sub = collectFormFields(from: childArr, in: doc, depth: depth + 1)
                    values.merge(sub.values) { _, new in new }
                    missing.append(contentsOf: sub.missingRequired)
                }
            }
        }
        return (values, missing)
    }

    private func submitFormNode(children: [OpenUIValue], submitLabel: String, actionExpr: OpenUIValue, submitKey: String, in doc: OpenUIDocument) {
        let collected = collectFormFields(from: children, in: doc)
        if !collected.missingRequired.isEmpty {
            formValidationError = "请填写必填项：\(collected.missingRequired.joined(separator: "、"))"
            return
        }
        formValidationError = nil
        submittedKeys.insert(submitKey)
        if case .null = actionExpr {
            onToAssistant?(submitLabel, collected.values)
        } else if case .action("ToAssistant", let args) = actionExpr {
            let prompt = args.first.flatMap { eval($0, in: doc).stringValue } ?? submitLabel
            var merged = collected.values
            if args.count > 1, let dict = eval(args[1], in: doc).objectDict {
                for (k, v) in dict {
                    merged[k] = eval(v, in: doc).stringValue ?? ""
                }
            }
            onToAssistant?(prompt, merged)
        } else {
            runAction(actionExpr, in: doc)
        }
    }

    private func renderTable(args: [OpenUIValue], in doc: OpenUIDocument) -> AnyView {
        let rawCols = eval(args.first ?? .array([]), in: doc).arrayValue ?? []
        let parsedCols: [(key: String?, label: String)] = rawCols.compactMap { col in
            let r = eval(col, in: doc)
            if let s = r.stringValue { return (nil, s) }
            if let obj = r.objectDict, let label = obj["label"]?.stringValue ?? obj["key"]?.stringValue {
                return (obj["key"]?.stringValue, label)
            }
            return nil
        }
        let columns = parsedCols.map(\.label)
        let rows: [[String]] = (args.count > 1 ? (eval(args[1], in: doc).arrayValue ?? []) : []).map { rowVal in
            let r = eval(rowVal, in: doc)
            if let arr = r.arrayValue {
                return arr.map { eval($0, in: doc).stringValue ?? "" }
            }
            if let obj = r.objectDict {
                return parsedCols.map { col in
                    guard let k = col.key ?? col.label as String? else { return "" }
                    return obj[k].flatMap { eval($0, in: doc).stringValue } ?? ""
                }
            }
            return []
        }
        let caption = args.count > 2 ? eval(args[2], in: doc).stringValue : nil

        return AnyView(
            VStack(alignment: .leading, spacing: 6) {
                if let caption, !caption.isEmpty {
                    Text(caption).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
                ScrollView(.horizontal, showsIndicators: true) {
                    Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                        GridRow {
                            ForEach(Array(columns.enumerated()), id: \.offset) { _, col in
                                Text(col)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Divider()
                        ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                            GridRow {
                                ForEach(0..<max(columns.count, row.count), id: \.self) { colIdx in
                                    Text(colIdx < row.count ? row[colIdx] : "")
                                        .font(.caption)
                                        .textSelection(.enabled)
                                }
                            }
                            if rowIdx < rows.count - 1 {
                                Divider().opacity(0.4)
                            }
                        }
                    }
                    .padding(10)
                }
                .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.025)))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.primary.opacity(0.08), lineWidth: 1))
            }
        )
    }

    private func renderChart(args: [OpenUIValue], in doc: OpenUIDocument) -> AnyView {
        let chartType = args.first.flatMap { eval($0, in: doc).stringValue } ?? "bar"
        let seriesArr = args.count > 1 ? (eval(args[1], in: doc).arrayValue ?? []) : []
        let title = args.count > 2 ? eval(args[2], in: doc).stringValue : nil
        let xLabels = (args.count > 3 ? (eval(args[3], in: doc).arrayValue ?? []) : []).compactMap { eval($0, in: doc).stringValue }
        let unit = args.count > 4 ? (eval(args[4], in: doc).stringValue ?? "") : ""

        var points: [ReplyChart.Point] = []
        for (sIdx, sVal) in seriesArr.enumerated() {
            guard let obj = eval(sVal, in: doc).objectDict else { continue }
            let seriesName = obj["name"]?.stringValue ?? "系列\(sIdx + 1)"
            let dataArr = obj["data"]?.arrayValue ?? []
            for (dIdx, item) in dataArr.enumerated() {
                if let dict = item.objectDict {
                    let name = dict["name"]?.stringValue ?? "#\(dIdx + 1)"
                    let val = dict["value"]?.doubleValue ?? 0
                    points.append(ReplyChart.Point(id: "\(sIdx)-\(dIdx)-\(name)", series: seriesName, label: name, value: val))
                } else if let num = item.doubleValue {
                    let label = dIdx < xLabels.count ? xLabels[dIdx] : "#\(dIdx + 1)"
                    points.append(ReplyChart.Point(id: "\(sIdx)-\(dIdx)-\(label)", series: seriesName, label: label, value: num))
                }
            }
        }

        return AnyView(ReplyChart(type: chartType, points: points, title: title ?? "", unit: unit))
    }

    private func renderTabs(args: [OpenUIValue], in doc: OpenUIDocument, depth: Int, budget: RenderBudget) -> AnyView {
        let rawItems = eval(args.first ?? .array([]), in: doc).arrayValue ?? []
        let parsedTabs: [(id: String, label: String, children: [OpenUIValue])] = rawItems.prefix(16).compactMap { item in
            guard case .component("TabItem", let tArgs) = eval(item, in: doc) else { return nil }
            let id = tArgs.first.flatMap { eval($0, in: doc).stringValue } ?? UUID().uuidString
            let label = tArgs.count > 1 ? (eval(tArgs[1], in: doc).stringValue ?? id) : id
            let children = tArgs.count > 2 ? (eval(tArgs[2], in: doc).arrayValue ?? []) : []
            return (id, label, children)
        }
        guard !parsedTabs.isEmpty else { return AnyView(EmptyView()) }
        let tabsGroupKey = parsedTabs.map(\.id).joined(separator: "|")
        let defaultId = (args.count > 1 ? eval(args[1], in: doc).stringValue : nil) ?? parsedTabs[0].id
        let selectedId = activeTabs[tabsGroupKey] ?? defaultId

        return AnyView(
            VStack(alignment: .leading, spacing: 8) {
                Picker("", selection: Binding(
                    get: { activeTabs[tabsGroupKey] ?? defaultId },
                    set: { activeTabs[tabsGroupKey] = $0 }
                )) {
                    ForEach(parsedTabs, id: \.id) { tab in
                        Text(tab.label).tag(tab.id)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()

                if let active = parsedTabs.first(where: { $0.id == selectedId }) ?? parsedTabs.first {
                    ForEach(Array(active.children.prefix(64).enumerated()), id: \.offset) { _, child in
                        renderNode(child, in: doc, depth: depth + 1, budget: budget)
                    }
                }
            }
        )
    }

    private func renderAccordion(args: [OpenUIValue], in doc: OpenUIDocument, depth: Int, budget: RenderBudget) -> AnyView {
        let rawItems = eval(args.first ?? .array([]), in: doc).arrayValue ?? []
        let items: [(title: String, children: [OpenUIValue])] = rawItems.prefix(32).compactMap { item in
            guard case .component("AccordionItem", let aArgs) = eval(item, in: doc) else { return nil }
            let title = aArgs.first.flatMap { eval($0, in: doc).stringValue } ?? ""
            let children = aArgs.count > 1 ? (eval(aArgs[1], in: doc).arrayValue ?? []) : []
            return (title, children)
        }
        return AnyView(
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    DisclosureGroup(item.title) {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(Array(item.children.prefix(64).enumerated()), id: \.offset) { _, child in
                                renderNode(child, in: doc, depth: depth + 1, budget: budget)
                            }
                        }
                        .padding(.top, 4)
                    }
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.03)))
                }
            }
        )
    }

    private func stateKeyOf(_ raw: OpenUIValue, doc: OpenUIDocument) -> String? {
        if case .stateRef(let key) = doc.resolve(raw) { return key }
        return nil
    }

    private func runAction(_ expr: OpenUIValue, in doc: OpenUIDocument) {
        var remaining = Self.maxActionSteps
        executeAction(expr, in: doc, depth: 0, remainingSteps: &remaining)
    }

    private func executeAction(_ expr: OpenUIValue, in doc: OpenUIDocument, depth: Int, remainingSteps: inout Int) {
        guard depth < Self.maxActionSteps, remainingSteps > 0 else { return }
        remainingSteps -= 1
        switch expr {
        case .action("Set", let args):
            if args.count >= 2, let key = stateKeyOf(args[0], doc: doc) {
                reactiveState[key] = eval(args[1], in: doc)
            }
        case .action("Reset", let args):
            for arg in args {
                if let key = stateKeyOf(arg, doc: doc) {
                    reactiveState[key] = doc.initialState[key]
                }
            }
        case .action("OpenUrl", let args):
            if let raw = args.first.flatMap({ eval($0, in: doc).stringValue }),
               let url = URL(string: raw),
               let scheme = url.scheme?.lowercased(),
               scheme == "https" || scheme == "http" {
                NSWorkspace.shared.open(url)
            }
        case .action("ToAssistant", let args):
            let prompt = args.first.flatMap { eval($0, in: doc).stringValue } ?? ""
            var payload: [String: String] = [:]
            if args.count > 1, let dict = eval(args[1], in: doc).objectDict {
                for (k, v) in dict {
                    payload[k] = eval(v, in: doc).stringValue ?? ""
                }
            }
            onToAssistant?(prompt, payload)
        case .component("Action", let args):
            let steps = args.first.flatMap { eval($0, in: doc).arrayValue } ?? []
            for step in steps {
                guard remainingSteps > 0 else { break }
                executeAction(doc.resolve(step), in: doc, depth: depth + 1, remainingSteps: &remainingSteps)
            }
        default:
            break
        }
    }

    private func toneColor(_ tone: String?) -> Color? {
        switch tone?.lowercased() {
        case "success": return .green
        case "warning": return .orange
        case "danger", "error": return .red
        case "info": return .blue
        default: return nil
        }
    }

    private func toneSymbol(_ tone: String?) -> String {
        switch tone?.lowercased() {
        case "success": return "checkmark.circle.fill"
        case "warning": return "exclamationmark.triangle.fill"
        case "danger", "error": return "xmark.octagon.fill"
        default: return "info.circle.fill"
        }
    }
}
