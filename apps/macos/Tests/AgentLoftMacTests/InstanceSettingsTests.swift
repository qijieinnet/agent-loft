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
