import Foundation

public struct PublicUser: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let role: String
    public let files: Bool?

    public init(id: String, name: String, role: String, files: Bool? = nil) {
        self.id = id
        self.name = name
        self.role = role
        self.files = files
    }
}

public struct DeviceCredentials: Codable, Sendable, Hashable {
    public let deviceId: String
    public let accessToken: String
    public let refreshToken: String
    public let expiresAt: Int64
    public let refreshExpiresAt: Int64
    public let user: PublicUser?

    public init(
        deviceId: String,
        accessToken: String,
        refreshToken: String,
        expiresAt: Int64,
        refreshExpiresAt: Int64,
        user: PublicUser? = nil
    ) {
        self.deviceId = deviceId
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.expiresAt = expiresAt
        self.refreshExpiresAt = refreshExpiresAt
        self.user = user
    }

    public func isAccessTokenExpiringSoon(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000), skewMs: Int64 = 120_000) -> Bool {
        expiresAt <= nowMs + skewMs
    }
}

public struct DeviceLoginRequest: Codable, Sendable {
    public let name: String?
    public let password: String
    public let deviceName: String
    public let platform: String
    public let deviceId: String?

    public init(name: String?, password: String, deviceName: String, platform: String = "macos", deviceId: String? = nil) {
        self.name = name
        self.password = password
        self.deviceName = deviceName
        self.platform = platform
        self.deviceId = deviceId
    }
}

public struct DeviceLoginResponse: Codable, Sendable {
    public let ok: Bool
    public let deviceId: String
    public let accessToken: String
    public let refreshToken: String
    public let expiresAt: Int64
    public let refreshExpiresAt: Int64
    public let user: PublicUser
    public let serverIdentity: ServerIdentity?
}

public struct DeviceRefreshResponse: Codable, Sendable {
    public let ok: Bool
    public let deviceId: String
    public let accessToken: String
    public let refreshToken: String
    public let expiresAt: Int64
    public let refreshExpiresAt: Int64
}

public struct DeviceSessionInfo: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let deviceName: String
    public let platform: String
    public let createdAt: Int64
    public let lastSeen: Int64
    public let ip: String?
    public let current: Bool?
}

public struct MeResponse: Codable, Sendable {
    public let authed: Bool
    public let needsSetup: Bool
    public let multiUser: Bool
    public let user: PublicUser?
    public let serverIdentity: ServerIdentity?
}

public struct SetupFirstAdminRequest: Codable, Sendable {
    public let token: String
    public let name: String?
    public let password: String

    public init(token: String, name: String? = nil, password: String) {
        self.token = token
        self.name = name
        self.password = password
    }
}

public struct AgentFixDTO: Codable, Sendable, Hashable {
    public let action: String
    public let web: Bool?
    public let title: String
    public let commands: [String]
    public let note: String?
}

public struct AgentHealthItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let enabled: Bool
    public let installed: Bool
    public let version: String?
    public let loggedIn: Bool?
    public let account: String?
    public let problem: String?
    public let fix: AgentFixDTO?
}

public struct AgentHealthResponse: Codable, Sendable {
    public let agents: [AgentHealthItem]
}
