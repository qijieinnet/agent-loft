import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

@Test("Editing the workspace does not round a custom session timeout or send unrelated authorization edits")
func instanceRulesSeparatePatches() throws {
    var draft = InstanceRulesDraft(.object([
        "workspaceRoot": .string("/work"), "sessionTtlMs": .number(5_400_000), "approvalTimeoutMs": .number(90_000)
    ]))
    draft.root = " /new "
    draft.minutes = "7"
    let workspace = try draft.patch(approval: false)
    let approval = try draft.patch(approval: true)
    #expect(workspace == ["workspaceRoot": .string("/new")])
    #expect(approval == ["approvalTimeoutMs": .number(420_000)])
    draft.hours = "0"
    let never = try draft.patch(approval: false)
    #expect(never["sessionTtlMs"] == .number(0))
}

@Test("A masked VNC password must not leak, migrate to a new host, or be saved from a hidden form")
func instanceVNCCredentialScope() throws {
    var draft = InstanceRemoteDraft(.object([
        "terminal": .bool(true), "desktop": .bool(true), "keepAliveMin": .number(30),
        "desktopSource": .string("vnc"), "vncHost": .string("old"), "vncPort": .number(5900),
        "vncUsername": .string("owner"), "vncPassword": .string("masked")
    ]))
    draft.keepAlive = "15"
    let changed = try draft.patch(mac: true)
    #expect(changed == ["keepAliveMin": .number(15)])
    draft.host = "new"
    #expect(throws: InstanceIssue.self) { try draft.patch(mac: true) }
    draft.clearPassword = true
    let reset = try draft.patch(mac: true)
    #expect(reset["vncPassword"] == .string(""))
    draft.desktop = false
    let disabled = try draft.patch(mac: true)
    #expect(disabled == ["keepAliveMin": .number(15), "desktop": .bool(false)])
}

@Test("Remote settings reject reserved masks and invalid X screens only when the field applies")
func instanceRemoteVisibleValidation() throws {
    var draft = InstanceRemoteDraft(.object([
        "terminal": .bool(true), "desktop": .bool(true), "keepAliveMin": .number(30),
        "desktopSource": .string("auto"), "display": .string("")
    ]))
    draft.display = ":1.10"
    #expect(throws: InstanceIssue.self) { try draft.patch(mac: false) }
    let mac = try draft.patch(mac: true)
    #expect(mac.isEmpty)
    draft.display = ":123.4"
    let linux = try draft.patch(mac: false)
    #expect(linux == ["display": .string(":123.4")])
    draft.source = "vnc"
    draft.password = "••••••fake"
    #expect(throws: InstanceIssue.self) { try draft.patch(mac: true) }
}

@Test("Network port edits retain a custom listen host and never move an unrelated proxy")
func instanceNetworkRebind() throws {
    var draft = InstanceNetworkDraft(.object([
        "web": .object(["host": .string("10.0.0.8"), "port": .number(8800)]),
        "network": .object(["local": .bool(false)])
    ]))
    draft.lan = false
    #expect(throws: InstanceIssue.self) { try draft.patch() }
    draft.lan = true
    draft.port = "9000"
    let patch = try draft.patch()
    #expect(patch == ["port": .number(9000)])
    let local = try #require(URL(string: "http://10.0.0.8:8800"))
    let proxy = try #require(URL(string: "https://proxy.example:8800"))
    #expect(draft.direct(local))
    #expect(!draft.direct(proxy))
    let endpoints = [ServerEndpoint(kind: .wan, url: proxy), ServerEndpoint(id: "lan", kind: .lan, url: local, label: "内网", priority: 4)]
    let moved = try InstanceNetworkDraft.movedEndpoints(endpoints, from: local, port: 9000)
    #expect(moved[0] == endpoints[0])
    #expect(moved[1].url.port == 9000 && moved[1].id == "lan" && moved[1].priority == 4)
    let forwarded = InstanceNetworkDraft(.object([
        "web": .object(["host": .string("127.0.0.1"), "port": .number(8800)]),
        "network": .object(["local": .bool(true)])
    ]))
    #expect(!forwarded.direct(local))
    let loopback = try #require(URL(string: "http://127.0.0.1:8800"))
    #expect(forwarded.direct(loopback))
}

@Test("Saving a server display name leaves native endpoints intact; invalid or duplicate embed origins are rejected")
func instanceServerOriginValidation() throws {
    var draft = InstanceServersDraft(.object([
        "selfName": .string("A"), "selfIcon": .string(""), "embedders": .array([]),
        "list": .array([.object(["id": .string("original"), "name": .string("B"), "icon": .string(""),
                                 "url": .string("https://b.example"), "serverId": .string("native")])])
    ]))
    draft.name = "Home"
    let patch = try draft.patch(embedding: false, current: "https://a.example")
    #expect(patch == ["selfName": .string("Home")])
    draft.newOrigin = "B.example:443/"
    try draft.addOrigin()
    draft.newOrigin = "https://b.example"
    try draft.addOrigin()
    #expect(draft.embedders == ["https://b.example"])
    for invalid in ["https://user:pass@b.example", "ftp://b.example", "https://b.example/path", "https://b.example?x=y"] {
        #expect(throws: InstanceIssue.self) { try InstanceServersDraft.origin(invalid) }
    }
    draft.rows[0].address = "a.example"
    #expect(throws: InstanceIssue.self) { try draft.patch(embedding: false, current: "https://a.example") }
}

@Test("Editing or deleting one cloud backup destination retains other targets by id without replaying credentials")
func instanceBackupTargetDelta() {
    let first: SettingValue = .object([
        "id": .string("first"), "kind": .string("webdav"), "name": .string("NAS"), "endpoint": .string("https://nas.example/"),
        "username": .string("owner"), "prefix": .string(""), "hasSecret": .bool(true), "enabled": .bool(true), "syncPrune": .bool(true)
    ])
    let second: SettingValue = .object(["id": .string("second"), "username": .string("another"), "hasSecret": .bool(true)])
    var draft = InstanceBackupTarget(first)
    draft.prune = false
    let changed = InstanceBackupTarget.replacing([first, second], id: draft.existingID, with: draft.payload())
    #expect(changed == .array([.object(["id": .string("first"), "syncPrune": .bool(false)]), .object(["id": .string("second")])]))
    let deleted = InstanceBackupTarget.replacing([first, second], id: draft.existingID, with: nil)
    #expect(deleted == .array([.object(["id": .string("second")])]))
}

@Test("Changing a backup destination never carries credentials to another host, account or bucket")
func instanceBackupCredentials() throws {
    let stored: SettingValue = .object([
        "id": .string("old"), "kind": .string("s3"), "name": .string("S3"), "hasSecret": .bool(true),
        "endpoint": .string("https://example.org/"), "username": .string("account"), "bucket": .string("old-bucket"),
        "region": .string("us-east-1"), "prefix": .string(""), "enabled": .bool(true), "syncPrune": .bool(false), "pathStyle": .string("auto")
    ])
    var target = InstanceBackupTarget(stored)
    target.endpoint = "https://another.example.org/"
    #expect(throws: InstanceIssue.self) { try target.validate() }
    target = .init(stored)
    target.username = "changed"
    #expect(throws: InstanceIssue.self) { try target.validate() }
    target = .init(stored)
    target.bucket = "new-bucket"
    #expect(throws: InstanceIssue.self) { try target.validate() }
    target.secret = "new-secret"
    try target.validate()
    #expect(target.payload() == ["id": .string("old"), "bucket": .string("new-bucket"), "secret": .string("new-secret")])
    target.prefix = "one/%2e%2e/other"
    #expect(throws: InstanceIssue.self) { try target.validate() }
}

@Test("A new backup passphrase blocks syncing older plaintext even when plaintext uploads were allowed")
func instanceBackupUploadPolicy() {
    func blocked(password: Bool, plain: Bool, archiveEncrypted: Bool) -> Bool {
        InstanceBackupPolicy.blocksUpload(.object([
            "config": .object(["hasEncryptionPassword": .bool(password), "allowUnencryptedRemote": .bool(plain)]),
            "last": .object(["encrypted": .bool(archiveEncrypted)])
        ]))
    }
    #expect(blocked(password: true, plain: true, archiveEncrypted: false))
    #expect(blocked(password: false, plain: false, archiveEncrypted: false))
    #expect(!blocked(password: false, plain: true, archiveEncrypted: false))
    #expect(!blocked(password: false, plain: false, archiveEncrypted: true))
}

@Test("Upgrade and device polling retry connection interruptions, not revoked permissions or invalid certificates")
func instancePollingFailures() {
    #expect(InstancePolling.transient(LoftAPIError.serverError(statusCode: 502, message: "重启中")))
    #expect(InstancePolling.transient(URLError(.networkConnectionLost)))
    #expect(!InstancePolling.transient(LoftAPIError.serverError(statusCode: 403, message: "权限已撤销")))
    #expect(!InstancePolling.transient(LoftAPIError.unauthorized))
    #expect(!InstancePolling.transient(URLError(.serverCertificateUntrusted)))
}
