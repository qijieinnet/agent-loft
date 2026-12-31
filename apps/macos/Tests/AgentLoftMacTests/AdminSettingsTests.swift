import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

@Test("Member picks survive an all-allowed toggle, include unavailable IDs and distinguish none from unlimited")
func adminMemberGrants() throws {
    let user: SettingValue = .object(["role": .string("member"), "name": .string("M"), "files": .bool(true),
        "permissions": .object(["experts": .agentList(["gone"]), "agents": .agentList(["codex"])])])
    var draft = MemberDraft(user)
    draft.setUnlimited(true, key: "experts", ids: ["new"])
    draft.setUnlimited(false, key: "experts", ids: ["new"])
    draft.setUnlimited(true, key: "agents", ids: ["codex"])
    draft.setUnlimited(false, key: "servers", ids: [])
    #expect(draft.grants["experts"] == .agentList(["gone"]))
    let patch = draft.payload(for: user)
    #expect(patch == ["permissions": .object(["agents": .null, "servers": .array([])])])
}

@Test("Creating a member includes device grants and restricted scopes, but switching to admin omits hidden grants")
func adminMemberCreation() {
    var draft = MemberDraft(.null)
    draft.name = "  用户.name  "
    draft.password = "abcdefgh"
    draft.flags["deviceDesktop"] = .bool(true)
    draft.grants["agents"] = .array([])
    #expect(draft.validation(creating: true) == nil)
    let member = draft.payload(for: .null)
    #expect(member["deviceDesktop"] == .bool(true))
    #expect(member["permissions"]?["agents"] == .array([]))
    draft.role = "admin"
    #expect(draft.payload(for: .null) == ["name": .string("用户.name"), "role": .string("admin"), "password": .string("abcdefgh")])
    draft.password = String(repeating: "界", count: 257)
    #expect(draft.validation(creating: true) != nil)
}

@MainActor
@Test("An unowned web session belongs to the current account, not every administrator")
func adminMemberDevices() {
    let all: [SettingValue] = [
        .object(["id": .string("legacy")]), .object(["id": .string("other"), "userId": .string("second-admin")]),
        .object(["id": .string("current"), "userId": .string("me"), "current": .bool(true)])
    ]
    #expect(MemberDevices.owned(all, user: "second-admin", me: "me").map(\.agentID) == ["other"])
    #expect(MemberDevices.owned(all, user: "me", me: "me").map(\.agentID) == ["current", "legacy"])
}

@Test("Approving skill hosts does not clear redacted values or resend other credentials")
func adminSkillCredentials() throws {
    let skill: SettingValue = .object([
        "vars": .array([.object(["name": .string("API_KEY"), "secret": .bool(true), "required": .bool(true)]),
                         .object(["name": .string("REGION")])]),
        "hosts": .object(["API_KEY": .object(["pending": .agentList(["new.example"])])])
    ])
    let list: SettingValue = .object(["vars": .object(["API_KEY": .object(["set": .bool(true), "guarded": .bool(true)]),
                                                       "REGION": .object(["set": .bool(true), "value": .string("north")])])])
    var draft = ToolDraft(kind: .variables, item: skill, list: list)
    #expect(skill.skillAttention(list["vars"]) != nil)
    #expect(try draft.credentials(skillID: "s_1").isEmpty)
    draft.pairs[0].approve = true
    draft.pairs[1].value = ""
    let patch = try draft.credentials(skillID: "s_1")
    #expect(patch == ["skill": .string("s_1"), "values": .object(["REGION": .null]), "approve": .agentList(["API_KEY"])])
}

@Test("Skill sharing preserves unavailable recipients and rejects an empty named audience")
func adminSkillSharing() throws {
    let item: SettingValue = .object(["visibility": .string("users"), "sharedWith": .agentList(["inactive"])])
    var draft = ToolDraft(kind: .sharing, item: item, list: .null)
    #expect(try draft.visibility()["sharedWith"] == .agentList(["inactive"]))
    draft.fields["sharedWith"] = .array([])
    #expect(throws: LoftAPIError.self) { try draft.visibility() }
}

@Test("Switching MCP transports never turns environment secrets into HTTP headers")
func adminMcpTransport() throws {
    var draft = ToolDraft(kind: .mcp, item: .null, list: .object(["stdio": .bool(true)]))
    draft.fields["name"] = .string("Tools")
    draft.fields["command"] = .string("server")
    draft.fields["arguments"] = .string("  --example  \n  \n two words \n")
    draft.environment = [ToolField(.object(["name": .string("TOKEN"), "secret": .bool(true)]))]
    draft.environment[0].value = "process-only"
    draft.fields["type"] = .string("http")
    draft.fields["url"] = .string("https://example.com/")
    let http = try draft.definition(skill: false, creating: true)
    #expect(http["headers"] == .array([]) && http["env"] == nil && http["command"] == nil)
    draft.fields["type"] = .string("stdio")
    let process = try draft.definition(skill: false, creating: true)
    #expect(process["args"] == .agentList(["--example", "two words"]))
    #expect(process["env"]?.array.first?["value"] == .string("process-only"))
    #expect(process["headers"] == nil && process["url"] == nil)
}

@Test("Shared stdio credentials only send the viewer's changed secret slots")
func adminSharedMcpCredentials() throws {
    let item: SettingValue = .object(["type": .string("stdio"), "mine": .bool(false), "env": .array([
        .object(["name": .string("ENV"), "value": .string("shared")]),
        .object(["name": .string("TOKEN"), "secret": .bool(true), "set": .bool(true)])
    ])])
    var draft = ToolDraft(kind: .mcp, item: item, list: .null)
    #expect(draft.pairs.map(\.name) == ["TOKEN"])
    draft.pairs[0].clear = true
    #expect(try draft.credentials(skillID: nil) == ["values": .object(["TOKEN": .null])])
}

@Test("Skill folders preserve relative paths and never follow symlinks into other files")
func adminSkillUpload() async throws {
    let fm = FileManager.default
    let folder = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let scripts = folder.appendingPathComponent("scripts", isDirectory: true)
    try fm.createDirectory(at: scripts, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: folder) }
    let md = folder.appendingPathComponent("SKILL.md")
    try Data("instructions".utf8).write(to: md)
    try Data("payload".utf8).write(to: scripts.appendingPathComponent("a+b.txt"))
    let upload = try await SkillUpload.read(folder)
    let paths = upload["files"].array.compactMap { $0["path"].string }.sorted()
    #expect(paths == ["SKILL.md", "scripts/a+b.txt"])
    try fm.createSymbolicLink(at: scripts.appendingPathComponent("alias"), withDestinationURL: md)
    await #expect(throws: LoftAPIError.self) { try await SkillUpload.read(folder) }
}
