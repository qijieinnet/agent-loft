import Foundation
import LoftKit

/// A patch, not a full configuration. In particular, an empty fastModel means “off”, not “unchanged”.
enum ModelUpdate {
    case model(ChannelEngine)
    case effort(String)
    case fast(String)

    var action: String {
        switch self {
        case .model: "model"
        case .effort: "effort"
        case .fast: "fastModel"
        }
    }

    var value: String? {
        switch self {
        case .model(let next): next.model
        case .effort(let value), .fast(let value): value
        }
    }

    func preview(from active: ChannelEngine) -> ChannelEngine {
        var next = active
        switch self {
        case .model(let config): return config
        case .effort(let level): next.effort = level
        case .fast(let id): next.fastModel = id.isEmpty ? nil : id
        }
        return next
    }

    func request(topic: String?, current: String, setDefault: Bool) -> LoftAPIClient.EngineChange {
        switch self {
        case .model(let next):
            .init(agent: next.agent, model: next.model, effort: current == next.agent ? nil : next.effort,
                  topicId: topic, setAsBotDefault: setDefault)
        case .effort(let level): .init(agent: current, effort: level, topicId: topic)
        case .fast(let id): .init(agent: current, fastModel: id, topicId: topic)
        }
    }
}

/// A snapshot scoped to one chat/member. Browsing providers does not change the send target.
struct ComposerSelection {
    let target: ChatTarget
    let key: String
    let bot: ChannelBotItem?
    let preferred: ChannelBotItem?
    let active: ChannelEngine
    let detail: ConversationModelsResponse?
    let defaultEngine: String?
    let defaultName: String?
    let expertEffort: String?
    let pending: Bool

    @MainActor init(target: ChatTarget, fleet: FleetStore) {
        self.target = target
        let server = target.server
        let bucket = target.bucket
        if let conv = target.conversation {
            bot = nil
            preferred = nil
            key = bucket
            let info = fleet.sessionInfo[conv.id]
            let live = fleet.modelsByConv[conv.id]
            let agent = conv.agent
            detail = live?.agent == nil || live?.agent == agent ? live : nil
            let current = ChannelEngine(agent: agent, model: detail?.current ?? info?.runtimeModel ?? conv.model,
                effort: detail?.currentEffort ?? info?.runtimeEffort ?? conv.effort, fastModel: detail?.fastModel ?? info?.fastModel)
            active = fleet.pendingModels[bucket] ?? current
            let owner = fleet.currentUserByServer[server]?.id
            let directBot = conv.botId.flatMap { id in fleet.botsByServer[server]?.first { $0.id == id } }
            defaultEngine = owner != nil && directBot?.owner == owner && conv.taskId == nil ? directBot?.engine : nil
            defaultName = directBot?.name
            expertEffort = fleet.expertsByServer[server]?.first { $0.id == (info?.expert?.id ?? agent) }?.effort
        } else {
            let pinned = fleet.preferredBotByChannelBucket[bucket]
            preferred = target.bots.first { $0.botId == pinned }
            let route = target.routing(selected: fleet.mentionedBotIdsByChannelBucket[bucket] ?? [],
                text: fleet.draftTextByChannelBucket[bucket] ?? "", quote: fleet.quoteByChannelBucket[bucket], preferred: pinned)
            let member = route.bot
            bot = member
            key = bucket + "::" + (member?.botId ?? "")
            detail = nil
            let topic = target.topic.flatMap { member?.topicEngines?[$0] }
            let base = ChannelEngine(agent: member?.agent ?? "claude", model: member?.model,
                                     effort: member?.effort, fastModel: member?.fastModel)
            active = fleet.pendingModels[key] ?? topic ?? base
            let own = fleet.botsByServer[server]?.first { $0.id == member?.botId }
            let engine = member?.expertId.flatMap { $0.isEmpty ? nil : $0 }
            defaultEngine = member?.canSetDefault == true ? own?.engine ?? engine ?? member?.agent : nil
            defaultName = member?.name
            expertEffort = nil
        }
        pending = fleet.pendingModels[key] != nil
    }

    @MainActor func hasRichCatalog(_ agent: String, fleet: FleetStore) -> Bool {
        let live = agent == active.agent && !pending ? detail : nil
        if let list = live?.models, !list.isEmpty { return true }
        if let list = fleet.agentCatalogsByServer[target.server]?.first(where: { $0.id == agent })?.models, !list.isEmpty {
            return true
        }
        return false
    }

    @MainActor func catalog(_ agent: String, fleet: FleetStore) -> AgentCatalogItem {
        let catalog = fleet.agentCatalogsByServer[target.server]?.first { $0.id == agent }
        let descriptor = fleet.agentsByServer[target.server]?.first { $0.id == agent }
        let live = agent == active.agent && !pending ? detail : nil
        let models: [ConversationModelItem]
        if let list = live?.models, !list.isEmpty { models = list }
        else if let list = catalog?.models, !list.isEmpty { models = list }
        else { models = (descriptor?.models ?? []).map { .init(value: $0, label: $0) } }
        return AgentCatalogItem(id: agent, label: catalog?.label ?? descriptor?.label ?? agent,
            supportsReadOnly: catalog?.supportsReadOnly, capabilities: .init(effort: live?.effortSupported ?? catalog?.capabilities?.effort),
            models: models, defaults: catalog?.defaults ?? live?.defaults)
    }
}

struct ModelOptions {
    let catalog: AgentCatalogItem
    let current: Bool
    let selected: ConversationModelItem?
    let levels: [String]
    let fallback: String?
    let effort: String?
    let fast: Bool

    init(_ catalog: AgentCatalogItem, active: ChannelEngine, expertEffort: String?) {
        self.catalog = catalog
        current = active.agent == catalog.id
        let model = ChatModelFormatter.selectedModel(agent: catalog.id, currentModelId: current ? active.model : nil,
            models: catalog.models, defaultModel: catalog.defaults?.model)
        selected = model
        let supported = catalog.capabilities?.effort == false ? [] : model?.efforts ?? []
        levels = supported
        fallback = [current ? expertEffort : nil, catalog.defaults?.effort, model?.defaultEffort]
            .compactMap { $0 }.first(where: supported.contains)
        effort = current ? active.effort.flatMap { supported.contains($0) ? $0 : nil } ?? fallback : fallback
        fast = current && model?.fastMode != nil && active.fastModel == model?.value
    }

    func switching(to model: ConversationModelItem, effort: String? = nil) -> ModelUpdate {
        let supported = catalog.capabilities?.effort == false ? [] : model.efforts ?? []
        let level = [effort, current ? self.effort : nil, catalog.defaults?.effort, model.defaultEffort]
            .compactMap { $0 }.first(where: supported.contains)
        return .model(.init(agent: catalog.id, model: model.value, effort: level,
                            fastModel: fast && selected?.value == model.value ? model.value : nil))
    }
}
