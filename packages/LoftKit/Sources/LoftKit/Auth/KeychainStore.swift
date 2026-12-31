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

internal protocol KeychainBackend: Sendable {
    func readData(service: String, account: String) throws -> Data?
    func upsertData(_ data: Data, service: String, account: String) throws
    func deleteItem(service: String, account: String) throws
    /// Lists existing account names for `service` using attribute-only lookup (never decrypts secrets or triggers ACL prompts).
    func listAccounts(service: String) throws -> [String]
}

internal struct SystemKeychainBackend: KeychainBackend {
    func readData(service: String, account: String) throws -> Data? {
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

    func upsertData(_ data: Data, service: String, account: String) throws {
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

    func deleteItem(service: String, account: String) throws {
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

    func listAccounts(service: String) throws -> [String] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return []
        }
        guard status == errSecSuccess else {
            throw KeychainStoreError.unexpectedStatus(status)
        }
        if let items = result as? [[String: Any]] {
            return items.compactMap { $0[kSecAttrAccount as String] as? String }
        }
        if let single = result as? [String: Any],
           let account = single[kSecAttrAccount as String] as? String {
            return [account]
        }
        return []
    }
}

private struct CredentialVaultPayload: Codable, Equatable {
    var version: Int = 1
    var legacyMigrated: Bool = false
    var credentials: [String: DeviceCredentials] = [:]
    var secrets: [String: String] = [:]
}

/// Stores all server credentials and gateway secrets inside a single Keychain vault item (`vault-v1`)
/// with an in-memory cache and serialized access.
///
/// Storing everything in one Keychain item avoids per-item ACL prompt multiplication on macOS login keychain
/// (where each separate `kSecAttrAccount` entry has its own independent ACL). Existing per-account legacy
/// items (`device-creds:*` / `secret:*`) are automatically folded into `vault-v1` once and deleted only after
/// the vault write succeeds.
public final class KeychainCredentialStore: CredentialStore, @unchecked Sendable {
    internal static let vaultAccount = "vault-v1"
    internal static let legacyCredentialsPrefix = "device-creds:"
    internal static let legacySecretPrefix = "secret:"

    private let service: String
    private let backend: any KeychainBackend
    private let authDenialCooldown: TimeInterval
    private let lock = NSLock()
    private var cachedVault: CredentialVaultPayload?
    private var vaultLoaded = false
    private var legacyScanAttempted = false
    private var lastAuthDeniedAt: Date?

    public convenience init(service: String = "com.qijieinnet.agentloft.credentials") {
        self.init(service: service, backend: SystemKeychainBackend(), authDenialCooldown: 5.0)
    }

    internal init(
        service: String = "com.qijieinnet.agentloft.credentials",
        backend: any KeychainBackend,
        authDenialCooldown: TimeInterval = 5.0
    ) {
        self.service = service
        self.backend = backend
        self.authDenialCooldown = authDenialCooldown
    }

    public func saveCredentials(_ credentials: DeviceCredentials, forServerProfileId profileId: String) throws {
        try lock.withLock {
            lastAuthDeniedAt = nil
            var vault = try ensureVaultLoadedLocked()
            vault.credentials[profileId] = credentials
            try persistVaultLocked(vault)
            cachedVault = vault
            vaultLoaded = true
            // Clean up any leftover legacy item for this profile (e.g., if user skipped legacy migration and re-logged in).
            try? backend.deleteItem(service: service, account: Self.legacyCredentialsPrefix + profileId)
        }
    }

    public func loadCredentials(forServerProfileId profileId: String) throws -> DeviceCredentials? {
        try lock.withLock {
            let vault = try ensureVaultLoadedLocked()
            return vault.credentials[profileId]
        }
    }

    public func deleteCredentials(forServerProfileId profileId: String) throws {
        try lock.withLock {
            lastAuthDeniedAt = nil
            var vault = try ensureVaultLoadedLocked()
            let removed = vault.credentials.removeValue(forKey: profileId) != nil
            if removed {
                try persistOrDeleteVaultLocked(vault)
                cachedVault = vault
                vaultLoaded = true
            }
            try? backend.deleteItem(service: service, account: Self.legacyCredentialsPrefix + profileId)
        }
    }

    public func saveSecret(_ secret: String, account: String) throws {
        guard secret.data(using: .utf8) != nil else { throw KeychainStoreError.invalidData }
        try lock.withLock {
            lastAuthDeniedAt = nil
            var vault = try ensureVaultLoadedLocked()
            vault.secrets[account] = secret
            try persistVaultLocked(vault)
            cachedVault = vault
            vaultLoaded = true
            try? backend.deleteItem(service: service, account: Self.legacySecretPrefix + account)
        }
    }

    public func loadSecret(account: String) throws -> String? {
        try lock.withLock {
            let vault = try ensureVaultLoadedLocked()
            return vault.secrets[account]
        }
    }

    public func deleteSecret(account: String) throws {
        try lock.withLock {
            lastAuthDeniedAt = nil
            var vault = try ensureVaultLoadedLocked()
            let removed = vault.secrets.removeValue(forKey: account) != nil
            if removed {
                try persistOrDeleteVaultLocked(vault)
                cachedVault = vault
                vaultLoaded = true
            }
            try? backend.deleteItem(service: service, account: Self.legacySecretPrefix + account)
        }
    }

    /// Clears the in-memory cache (primarily for testing or forcing a reload).
    internal func invalidateCache() {
        lock.withLock {
            cachedVault = nil
            vaultLoaded = false
            legacyScanAttempted = false
            lastAuthDeniedAt = nil
        }
    }

    private func ensureVaultLoadedLocked() throws -> CredentialVaultPayload {
        if vaultLoaded {
            return cachedVault ?? CredentialVaultPayload()
        }
        if let deniedAt = lastAuthDeniedAt,
           Date().timeIntervalSince(deniedAt) < authDenialCooldown {
            throw KeychainStoreError.unexpectedStatus(errSecAuthFailed)
        }

        let vaultData: Data?
        do {
            vaultData = try backend.readData(service: service, account: Self.vaultAccount)
            lastAuthDeniedAt = nil
        } catch {
            if Self.isAuthFailure(error) {
                lastAuthDeniedAt = Date()
            }
            throw error
        }

        var vault: CredentialVaultPayload
        let vaultExistedOnDisk: Bool
        if let vaultData {
            guard let decoded = try? JSONDecoder().decode(CredentialVaultPayload.self, from: vaultData) else {
                throw KeychainStoreError.invalidData
            }
            vault = decoded
            vaultExistedOnDisk = true
        } else {
            vault = CredentialVaultPayload(version: 1, legacyMigrated: false)
            vaultExistedOnDisk = false
        }

        if !vault.legacyMigrated && !legacyScanAttempted {
            legacyScanAttempted = true
            migrateLegacyItemsLocked(into: &vault, vaultExistedOnDisk: vaultExistedOnDisk)
        }

        cachedVault = vault
        vaultLoaded = true
        return vault
    }

    private func migrateLegacyItemsLocked(into vault: inout CredentialVaultPayload, vaultExistedOnDisk: Bool) {
        guard let accounts = try? backend.listAccounts(service: service) else {
            return
        }
        let legacyAccounts = accounts
            .filter {
                $0 != Self.vaultAccount &&
                    ($0.hasPrefix(Self.legacyCredentialsPrefix) || $0.hasPrefix(Self.legacySecretPrefix))
            }
            .sorted()

        if legacyAccounts.isEmpty {
            vault.legacyMigrated = true
            if vaultExistedOnDisk {
                try? persistVaultLocked(vault)
            }
            return
        }

        var migratedAccounts: [String] = []
        var hadUnmigratedFailure = false

        for legacyAccount in legacyAccounts {
            do {
                guard let data = try backend.readData(service: service, account: legacyAccount) else {
                    migratedAccounts.append(legacyAccount)
                    continue
                }
                if legacyAccount.hasPrefix(Self.legacyCredentialsPrefix) {
                    let profileId = String(legacyAccount.dropFirst(Self.legacyCredentialsPrefix.count))
                    if vault.credentials[profileId] == nil,
                       let decoded = try? JSONDecoder().decode(DeviceCredentials.self, from: data) {
                        vault.credentials[profileId] = decoded
                    }
                    migratedAccounts.append(legacyAccount)
                } else if legacyAccount.hasPrefix(Self.legacySecretPrefix) {
                    let secretKey = String(legacyAccount.dropFirst(Self.legacySecretPrefix.count))
                    if vault.secrets[secretKey] == nil,
                       let text = String(data: data, encoding: .utf8) {
                        vault.secrets[secretKey] = text
                    }
                    migratedAccounts.append(legacyAccount)
                }
            } catch {
                hadUnmigratedFailure = true
                if Self.isAuthFailure(error) {
                    // User clicked Deny/Cancel on an old ad-hoc item — stop immediately instead of spamming more dialogs.
                    break
                }
            }
        }

        vault.legacyMigrated = !hadUnmigratedFailure
        let hasVaultContent = !vault.credentials.isEmpty || !vault.secrets.isEmpty

        if hasVaultContent || (vaultExistedOnDisk && !migratedAccounts.isEmpty) {
            do {
                try persistVaultLocked(vault)
                // Only remove migrated legacy entries AFTER vault-v1 is safely persisted.
                for legacyAccount in migratedAccounts {
                    try? backend.deleteItem(service: service, account: legacyAccount)
                }
            } catch {
                // Keep legacy items intact if vault persistence failed.
                vault.legacyMigrated = false
            }
        } else if !hadUnmigratedFailure && !migratedAccounts.isEmpty {
            // Only corrupted/empty legacy entries existed; clean them up cleanly.
            for legacyAccount in migratedAccounts {
                try? backend.deleteItem(service: service, account: legacyAccount)
            }
        }
    }

    private func persistOrDeleteVaultLocked(_ vault: CredentialVaultPayload) throws {
        if vault.credentials.isEmpty && vault.secrets.isEmpty {
            try backend.deleteItem(service: service, account: Self.vaultAccount)
        } else {
            try persistVaultLocked(vault)
        }
    }

    private func persistVaultLocked(_ vault: CredentialVaultPayload) throws {
        let data = try JSONEncoder().encode(vault)
        try backend.upsertData(data, service: service, account: Self.vaultAccount)
    }

    private static func isAuthFailure(_ error: Error) -> Bool {
        guard case KeychainStoreError.unexpectedStatus(let status) = error else {
            return false
        }
        return status == errSecAuthFailed || status == errSecUserCanceled || status == errSecInteractionNotAllowed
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
