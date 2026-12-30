import Foundation

public enum EndpointKind: String, Codable, CaseIterable, Sendable, Hashable {
    case local
    case lan
    case overlay
    case wan

    /// Lower score means higher preference when multiple endpoints are healthy.
    public var defaultPriority: Int {
        switch self {
        case .local: return 0
        case .lan: return 10
        case .overlay: return 20
        case .wan: return 30
        }
    }

    public var displayLabel: String {
        switch self {
        case .local: return "本机"
        case .lan: return "局域网"
        case .overlay: return "组网"
        case .wan: return "公网"
        }
    }
}

public struct ServerEndpoint: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: EndpointKind
    public var url: URL
    public var label: String?
    public var priority: Int?

    public init(
        id: String? = nil,
        kind: EndpointKind,
        url: URL,
        label: String? = nil,
        priority: Int? = nil
    ) {
        self.id = id ?? "\(kind.rawValue):\(url.absoluteString)"
        self.kind = kind
        self.url = url
        self.label = label
        self.priority = priority
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, url, label, priority
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(EndpointKind.self, forKey: .kind)
        let url = try c.decode(URL.self, forKey: .url)
        self.kind = kind
        self.url = url
        self.id = try c.decodeIfPresent(String.self, forKey: .id) ?? "\(kind.rawValue):\(url.absoluteString)"
        self.label = try c.decodeIfPresent(String.self, forKey: .label)
        self.priority = try c.decodeIfPresent(Int.self, forKey: .priority)
    }

    public var effectivePriority: Int {
        priority ?? kind.defaultPriority
    }
}

public struct ServerIdentity: Codable, Sendable, Hashable {
    public let serverId: String
    public let fingerprint: String
    public let name: String?
    public let icon: String?
    public let version: String?
    public let protocolVersion: Int
    public let authModes: [String]?

    public init(
        serverId: String,
        fingerprint: String,
        name: String? = nil,
        icon: String? = nil,
        version: String? = nil,
        protocolVersion: Int = 1,
        authModes: [String]? = nil
    ) {
        self.serverId = serverId
        self.fingerprint = fingerprint
        self.name = name
        self.icon = icon
        self.version = version
        self.protocolVersion = protocolVersion
        self.authModes = authModes
    }
}

public struct GatewayAuthConfig: Codable, Sendable, Hashable {
    public var cfAccessClientId: String?
    public var customHeaders: [String: String]

    public init(cfAccessClientId: String? = nil, customHeaders: [String: String] = [:]) {
        self.cfAccessClientId = cfAccessClientId
        self.customHeaders = customHeaders
    }
}

public struct ServerProfile: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var serverId: String?
    public var trustedFingerprint: String?
    public var name: String
    public var icon: String
    public var endpoints: [ServerEndpoint]
    public var gateway: GatewayAuthConfig
    public var trustedTLSCertFingerprints: [String: String]
    public var createdAt: Date
    public var updatedAt: Date

    public init(
        id: String = UUID().uuidString,
        serverId: String? = nil,
        trustedFingerprint: String? = nil,
        name: String,
        icon: String = "",
        endpoints: [ServerEndpoint],
        gateway: GatewayAuthConfig = GatewayAuthConfig(),
        trustedTLSCertFingerprints: [String: String] = [:],
        createdAt: Date = Date(),
        updatedAt: Date = Date()
    ) {
        self.id = id
        self.serverId = serverId
        self.trustedFingerprint = trustedFingerprint
        self.name = name
        self.icon = icon
        self.endpoints = endpoints
        self.gateway = gateway
        self.trustedTLSCertFingerprints = trustedTLSCertFingerprints
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct ResolvedEndpoint: Sendable, Hashable {
    public let endpoint: ServerEndpoint
    public let identity: ServerIdentity
    public let latencyMs: Int
    public let resolvedAt: Date

    public init(endpoint: ServerEndpoint, identity: ServerIdentity, latencyMs: Int, resolvedAt: Date = Date()) {
        self.endpoint = endpoint
        self.identity = identity
        self.latencyMs = latencyMs
        self.resolvedAt = resolvedAt
    }
}

public enum ServerConnectionStatus: Sendable, Equatable {
    case offline
    case probing
    case connecting(EndpointKind)
    case connected(EndpointKind, latencyMs: Int)
    case authRequired
    case gatewayAuthRequired(URL)
    case error(String)

    public var isConnected: Bool {
        if case .connected = self { return true }
        return false
    }
}
