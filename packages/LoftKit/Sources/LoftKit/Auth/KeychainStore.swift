import Foundation
import Security

public protocol CredentialStore: Sendable {
    func saveCredentials(_ credentials: DeviceCredentials, forServerProfileId profileId: String) throws
    func loadCredentials(forServerProfileId profileId: String) throws -> DeviceCredentials?
    func deleteCredentials(forServerProfileId profileId: String) throws
    func saveSecret(_ secret: String, account: String) throws
    func loadSecret(account: String) throws -> String?
    func deleteSecret(account: String) throws
}

public enum KeychainStoreError: Error, LocalizedError {
    case unexpectedStatus(OSStatus)
    case invalidData

    public var errorDescription: String? {
        switch self {
        case .unexpectedStatus(let status):
            return "Keychain error (\(status))"
        case .invalidData:
            return "Stored credential data is corrupted"
        }
    }
}

public final class KeychainCredentialStore: CredentialStore, Sendable {
    private let service: String

    public init(service: String = "com.qijieinnet.agentloft.credentials") {
        self.service = service
    }

    public func saveCredentials(_ credentials: DeviceCredentials, forServerProfileId profileId: String) throws {
        let data = try JSONEncoder().encode(credentials)
        try upsertData(data, account: "device-creds:\(profileId)")
    }

    public func loadCredentials(forServerProfileId profileId: String) throws -> DeviceCredentials? {
        guard let data = try readData(account: "device-creds:\(profileId)") else { return nil }
        return try JSONDecoder().decode(DeviceCredentials.self, from: data)
    }

    public func deleteCredentials(forServerProfileId profileId: String) throws {
        try deleteItem(account: "device-creds:\(profileId)")
    }

    public func saveSecret(_ secret: String, account: String) throws {
        guard let data = secret.data(using: .utf8) else { throw KeychainStoreError.invalidData }
        try upsertData(data, account: "secret:\(account)")
    }

    public func loadSecret(account: String) throws -> String? {
        guard let data = try readData(account: "secret:\(account)") else { return nil }
        guard let text = String(data: data, encoding: .utf8) else { throw KeychainStoreError.invalidData }
        return text
    }

    public func deleteSecret(account: String) throws {
        try deleteItem(account: "secret:\(account)")
    }

    private func upsertData(_ data: Data, account: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }
        if updateStatus != errSecItemNotFound {
            throw KeychainStoreError.unexpectedStatus(updateStatus)
        }
        var addQuery = query
        for (k, v) in attributes {
            addQuery[k] = v
        }
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            throw KeychainStoreError.unexpectedStatus(addStatus)
        }
    }

    private func readData(account: String) throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw KeychainStoreError.unexpectedStatus(status)
        }
        guard let data = result as? Data else {
            throw KeychainStoreError.invalidData
        }
        return data
    }

    private func deleteItem(account: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainStoreError.unexpectedStatus(status)
        }
    }
}

public final class InMemoryCredentialStore: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var credentials: [String: DeviceCredentials] = [:]
    private var secrets: [String: String] = [:]

    public init() {}

    public func saveCredentials(_ credentials: DeviceCredentials, forServerProfileId profileId: String) throws {
        lock.withLock { self.credentials[profileId] = credentials }
    }

    public func loadCredentials(forServerProfileId profileId: String) throws -> DeviceCredentials? {
        lock.withLock { self.credentials[profileId] }
    }

    public func deleteCredentials(forServerProfileId profileId: String) throws {
        lock.withLock { _ = self.credentials.removeValue(forKey: profileId) }
    }

    public func saveSecret(_ secret: String, account: String) throws {
        lock.withLock { self.secrets[account] = secret }
    }

    public func loadSecret(account: String) throws -> String? {
        lock.withLock { self.secrets[account] }
    }

    public func deleteSecret(account: String) throws {
        lock.withLock { _ = self.secrets.removeValue(forKey: account) }
    }
}
