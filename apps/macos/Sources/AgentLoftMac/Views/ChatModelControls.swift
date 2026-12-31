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

/// Crisp native brand icons for all Agent Loft engines matching Web `dom.js`.
@MainActor
enum EngineBrandIconCache {
    static let colorIcons: [String: NSImage] = [
        "claude": ##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 640 640"><path fill="#D97757" fill-rule="evenodd" d="M173 2C168 3 167 4 158 17C146 32 146 32 151 52C155 66 155 66 164 81C188 118 252 233 250 235C248 238 246 237 241 233C238 230 221 218 203 204C185 191 156 169 138 156C94 122 96 123 92 122C90 122 84 121 77 120L66 120 58 129L49 139 51 152C52 159 53 165 53 165C53 168 65 179 74 186C80 190 92 199 101 205C110 211 129 225 144 235C185 262 247 304 252 307C254 310 255 311 254 312C253 315 246 315 212 311C196 309 170 307 153 306C114 304 35 298 24 297L14 296 8 301C2 305 1 305 1 310C0 314 0 314 7 323L14 333 21 334C31 337 103 341 170 342C230 344 251 345 252 347C253 347 253 349 253 351C252 355 251 355 190 390C136 420 124 427 102 442C68 465 69 464 68 477L67 486 74 493C79 498 81 499 83 498C84 498 91 497 98 496L110 495 194 440C240 410 279 386 280 385C281 385 281 386 281 387C281 389 277 394 269 404C262 411 248 429 238 442C227 456 204 486 186 509C143 564 143 563 143 574L142 583 152 588L161 593 167 590C172 588 174 586 196 563C220 536 230 524 295 435C308 416 315 408 316 408C318 408 318 408 316 417C315 421 312 436 310 450C306 475 295 533 284 584L279 608 283 618C287 628 287 628 296 634L304 640 313 636C321 633 323 632 327 628L331 623 340 526C348 445 349 429 351 428C353 427 353 426 369 454C395 498 454 586 459 588C461 588 465 589 469 590C476 591 476 591 484 588C492 586 492 585 494 581L496 576 495 562L493 547 456 492C436 461 419 435 419 434C419 433 420 432 421 432C423 432 460 463 486 486C501 499 553 538 557 539C563 541 564 540 569 534L573 528 571 520C570 514 569 512 566 509C556 500 502 450 478 429C447 401 420 374 420 372C420 370 424 371 443 375C453 378 493 388 533 397L606 414 622 406L638 398 639 392L640 385 634 377C628 369 626 367 617 361L606 354 574 351C553 350 528 349 502 348C464 347 425 344 423 342C422 341 419 342 472 329C496 323 531 316 549 312C568 308 594 302 606 299L629 294 633 283C638 273 638 272 637 267L636 262 625 257L613 251 591 255C548 262 523 267 486 275C439 285 443 284 441 283C440 281 441 278 450 263C463 241 486 209 540 142C547 133 547 132 551 118C553 110 555 103 555 102C555 101 551 94 545 86L536 72 521 72L507 72 499 79C480 94 436 145 396 199C381 219 375 226 371 226C370 226 369 225 369 225C369 223 376 184 386 133C390 114 395 83 398 66L403 35 396 26C390 18 389 17 383 13C379 12 375 10 375 10C374 10 369 13 364 16L354 23 349 35C343 49 344 45 339 105C337 125 335 152 333 167C331 181 329 202 329 212C326 245 326 244 324 244C322 244 321 241 317 229C313 216 311 211 286 162C261 113 248 87 226 35C212 4 212 4 181 1C179 0 175 1 173 2"/></svg>"##,
        "agy": ##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="16 16 148 148"><defs><linearGradient id="ag" x1="20" y1="20" x2="160" y2="160" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FC413D"/><stop offset="38%" stop-color="#FBBC04"/><stop offset="68%" stop-color="#00B95C"/><stop offset="100%" stop-color="#3186FF"/></linearGradient></defs><path fill="url(#ag)" d="M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z"/></svg>"##,
        "pi": ##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 560 560"><path fill="#F09082" d="M0 0H420V280H280V140H0Z"/><path fill="#4D9ABF" d="M0 140H140V280H280V420H140V560H0Z"/><path fill="#F1BE58" d="M420 280H560V560H420Z"/></svg>"##,
        "omp": ##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="8 11 49 48"><defs><linearGradient id="og" x1="10" y1="14" x2="55" y2="56" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#f84fcc"/><stop offset="50%" stop-color="#9362f4"/><stop offset="100%" stop-color="#00dbe4"/></linearGradient></defs><path fill="url(#og)" d="M10 14h45v9h-9v33h-9V23h-9v22h-9V23h-9z"/></svg>"##,
    ].compactMapValues { NSImage(data: Data($0.utf8)) }

    static let templateIcons: [String: NSImage] = [
        "codex": ##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="178 178 360 360"><path fill="#000" fill-rule="nonzero" d="M508.749 317.399C516.777 287.314 508.991 253.884 485.389 230.282C461.788 206.681 428.36 198.895 398.273 206.923C376.231 184.928 343.39 174.956 311.148 183.596C278.906 192.234 255.45 217.292 247.36 247.361C217.291 255.451 192.233 278.91 183.595 311.149C174.957 343.391 184.927 376.232 206.924 398.274C198.896 428.359 206.683 461.789 230.284 485.391C253.885 508.992 287.313 516.779 317.401 508.75C339.442 530.745 372.286 540.717 404.525 532.079C436.767 523.441 460.223 498.384 468.313 468.315C498.383 460.224 523.44 436.766 532.078 404.526C540.716 372.285 530.747 339.443 508.749 317.402V317.399ZM470.899 244.776C486.892 260.77 493.488 282.601 490.687 303.412L415.577 260.046C412.411 258.218 408.509 258.218 405.345 260.046L317.401 310.82V277.526C317.401 275.191 318.652 273.005 320.676 271.837L387.644 233.174C414.178 218.353 448.346 222.223 470.901 244.776H470.899ZM357.837 311.144L398.275 334.491V381.185L357.837 404.532L317.398 381.185V334.491L357.837 311.144ZM264.776 269.693C265.207 239.305 285.644 211.649 316.453 203.393C338.3 197.54 360.505 202.744 377.127 215.573L302.014 258.937C298.848 260.764 296.898 264.144 296.898 267.798V369.346L268.065 352.699C266.043 351.531 264.776 349.353 264.776 347.017V269.691V269.693ZM203.391 316.454C209.244 294.608 224.854 277.978 244.276 269.999V356.73C244.276 360.384 246.226 363.763 249.392 365.591L337.337 416.365L308.503 433.013C306.481 434.181 303.961 434.188 301.939 433.02L234.971 394.357C208.868 378.789 195.138 347.261 203.391 316.454ZM244.775 470.9C228.781 454.906 222.186 433.075 224.986 412.264L300.096 455.63C303.263 457.457 307.164 457.457 310.328 455.63L398.273 404.856V438.149C398.273 440.485 397.022 442.671 394.997 443.839L328.029 482.502C301.495 497.322 267.327 493.452 244.772 470.9H244.775ZM450.897 445.982C450.466 476.371 430.029 504.027 399.22 512.283C377.373 518.136 355.168 512.932 338.547 500.102L413.659 456.738C416.826 454.911 418.775 451.532 418.775 447.877V346.329L447.609 362.977C449.631 364.145 450.897 366.323 450.897 368.659V445.985V445.982ZM512.282 399.221C506.429 421.068 490.819 437.697 471.397 445.676V358.946C471.397 355.292 469.448 351.912 466.281 350.085L378.336 299.311L407.17 282.663C409.192 281.495 411.712 281.487 413.734 282.655L480.702 321.318C506.805 336.887 520.536 368.415 512.282 399.221Z"/></svg>"##,
        "dsh": ##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 1.5 27 20"><path fill="#000" d="M26.5174 3.39471C26.235 3.2567 26.1137 3.52006 25.9487 3.65346C25.8923 3.69659 25.8446 3.75294 25.7969 3.80469C25.3846 4.24516 24.9027 4.53439 24.2737 4.49989C23.3536 4.44814 22.5682 4.73737 21.8735 5.44119C21.7258 4.57349 21.2353 4.0554 20.4889 3.72304C20.0985 3.55054 19.7034 3.37746 19.4297 3.00197C19.2388 2.73459 19.1865 2.43673 19.091 2.14289C19.0301 1.96579 18.9697 1.78466 18.7656 1.75418C18.5442 1.71968 18.4574 1.90541 18.3705 2.06067C18.0232 2.69549 17.8887 3.39471 17.9019 4.10313C17.9324 5.6965 18.6051 6.96556 19.9421 7.86834C20.0939 7.97184 20.133 8.07535 20.0852 8.22658C19.9938 8.53766 19.8857 8.83955 19.7903 9.15063C19.7293 9.34901 19.6384 9.39271 19.4257 9.30588C18.692 8.9994 18.0583 8.54571 17.4982 7.99772C16.5477 7.07827 15.6881 6.06336 14.6162 5.26869C14.3644 5.08296 14.1125 4.91045 13.8521 4.746C12.7584 3.68394 13.9952 2.81164 14.2816 2.70814C14.5812 2.60003 14.3857 2.22857 13.4179 2.23317C12.4502 2.2372 11.5646 2.56151 10.4359 2.99335C10.2708 3.05832 10.0972 3.10547 9.91951 3.14457C8.8954 2.95022 7.83162 2.90709 6.72069 3.03245C4.62877 3.26533 2.95777 4.25436 1.72954 5.94261C0.254043 7.97184 -0.0932678 10.2777 0.33167 12.6824C0.778458 15.2171 2.07225 17.3153 4.06008 18.9558C6.12152 20.6567 8.49577 21.4905 11.2047 21.3306C12.8498 21.2358 14.6812 21.0155 16.7473 19.2669C17.2682 19.5262 17.8151 19.6297 18.7219 19.7074C19.4205 19.7723 20.0933 19.6729 20.6143 19.5648C21.4302 19.3923 21.3739 18.6367 21.0789 18.4981C18.6874 17.3843 19.2124 17.8374 18.7351 17.4706C19.9501 16.033 21.8063 13.4776 22.379 9.99821C22.4353 9.61409 22.5072 9.073 22.4986 8.76192C22.494 8.57216 22.5377 8.49856 22.7545 8.47671C23.3536 8.40771 23.935 8.24383 24.4692 7.94999C26.0188 7.10357 26.6439 5.71318 26.7911 4.04678C26.8129 3.79204 26.7865 3.52869 26.5174 3.39471Z"/></svg>"##,
        "trae": ##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24" viewBox="0 0 28 21"><path fill="#000" d="M28.002 20.846H4v-3.998H0V.846h28.002zM4 16.848h20.002V4.845H4zm10.002-6.062-2.829 2.828-2.828-2.828 2.828-2.829zm8-.002-2.828 2.828-2.829-2.828 2.829-2.829z"/></svg>"##,
    ].compactMapValues { svg -> NSImage? in
        guard let img = NSImage(data: Data(svg.utf8)) else { return nil }
        img.isTemplate = true
        return img
    }
}

struct EngineBrandIcon: View {
    let agent: String
    var size: CGFloat = 14

    var body: some View {
        if let colorImg = EngineBrandIconCache.colorIcons[agent] {
            Image(nsImage: colorImg)
                .resizable()
                .scaledToFit()
                .frame(width: size, height: size)
        } else if let tplImg = EngineBrandIconCache.templateIcons[agent] {
            Image(nsImage: tplImg)
                .resizable()
                .renderingMode(.template)
                .scaledToFit()
                .frame(width: size, height: size)
        } else {
            Image(systemName: "laptopcomputer")
                .font(.system(size: size * 0.85))
                .frame(width: size, height: size)
        }
    }
}

/// Group-chat overlapping icon matching Web `.ch-pill-avatar-stack`:
/// Bot avatar sits in front on the left; the engine mark peeks out behind on the right.
struct ComposerStackedAvatar: View {
    let member: ChannelBotItem
    let agent: String

    var body: some View {
        ZStack {
            EngineBrandIcon(agent: agent, size: 13)
                .frame(width: 16, height: 16)
                .background(ChatColor.input, in: Circle())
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
                    Button {
                        guard !locked else { return }
                        browsingAgent = p.id
                        pendingCrossEffort = nil
                        errorText = nil
                    } label: {
                        HStack(spacing: 5) {
                            EngineBrandIcon(agent: p.id, size: 13)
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
                        .foregroundStyle(selected ? ChatColor.background : SidebarPalette.soft)
                        .background(selected ? SidebarPalette.text : Color.clear, in: Capsule())
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(locked)
                    .opacity(locked ? 0.42 : 1)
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
