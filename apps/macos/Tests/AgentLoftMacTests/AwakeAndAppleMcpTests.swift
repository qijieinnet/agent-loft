import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

@Test("SleepWindow normalizes bounds and evaluates both same-day and midnight-crossing schedules")
func sleepWindowScheduleLogic() throws {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!

    // Normalize clamps start/length, deduplicates & sorts weekdays, caps at 10
    let normalized = SleepWindow.normalize([
        SleepWindow(id: "", start: -10, length: 5, days: [5, 1, 5, 9, -1], enabled: true),
        SleepWindow(id: "dup", start: 1500, length: 999, days: [0], enabled: true),
        SleepWindow(id: "dup", start: 60, length: 120, days: [2], enabled: false)
    ])
    #expect(normalized.count == 3)
    #expect(normalized[0].start == 0 && normalized[0].length == 30 && normalized[0].days == [1, 5])
    #expect(normalized[1].start == 1439 && normalized[1].length == 720)
    #expect(normalized[2].id != normalized[1].id)

    // Midnight-crossing window: 23:00 for 4 hours (to next day 03:00) on Monday (weekday 1 in 0=Sun..6=Sat)
    let midnightWin = SleepWindow(id: "night", start: 23 * 60, length: 240, days: [1], enabled: true)
    // 2027-01-04 is Monday
    let mon2330 = try #require(cal.date(from: DateComponents(year: 2027, month: 1, day: 4, hour: 23, minute: 30)))
    let tue0130 = try #require(cal.date(from: DateComponents(year: 2027, month: 1, day: 5, hour: 1, minute: 30)))
    let tue0305 = try #require(cal.date(from: DateComponents(year: 2027, month: 1, day: 5, hour: 3, minute: 5)))
    let mon2255 = try #require(cal.date(from: DateComponents(year: 2027, month: 1, day: 4, hour: 22, minute: 55)))
    let expectedDue = try #require(cal.date(from: DateComponents(year: 2027, month: 1, day: 4, hour: 23, minute: 0)))

    #expect(midnightWin.currentDue(at: mon2330, calendar: cal) == expectedDue)
    #expect(midnightWin.currentDue(at: tue0130, calendar: cal) == expectedDue)
    #expect(midnightWin.currentDue(at: tue0305, calendar: cal) == nil)
    #expect(midnightWin.currentDue(at: mon2255, calendar: cal) == nil)
    #expect(midnightWin.endFormatted == "次日 03:00")
}

@Test("AwakeManager decision engine covers system, always, scheduled, lock-wait, busy-session, and handled-window cases")
func awakeDecisionEngine() throws {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!
    let insideTime = try #require(cal.date(from: DateComponents(year: 2027, month: 1, day: 4, hour: 2, minute: 0)))
    let outsideTime = try #require(cal.date(from: DateComponents(year: 2027, month: 1, day: 4, hour: 14, minute: 0)))
    let dueStart = try #require(cal.date(from: DateComponents(year: 2027, month: 1, day: 4, hour: 1, minute: 0)))
    let dueEpoch = Int64(dueStart.timeIntervalSince1970)

    var prefs = AwakePreferences(
        keepAwakeWhenBusy: true,
        awakeMode: .scheduled,
        sleepWindows: [SleepWindow.defaultWindow()],
        sleepRequireLocked: true
    )

    // Outside sleep window -> keep awake
    let dOut = AwakeManager.evaluatePure(
        prefs: prefs, now: outsideTime, localSessionActive: false, screenLocked: false,
        handled: [:], activeSleepAttempt: nil, lastSleepAttemptAt: nil, lastSleepError: "", calendar: cal
    )
    #expect(dOut.shouldKeepAwake && dOut.reason == "休眠时段外" && dOut.shouldTriggerSleepFor == nil)

    // Inside sleep window with active local session -> keep awake and wait for session
    let dBusy = AwakeManager.evaluatePure(
        prefs: prefs, now: insideTime, localSessionActive: true, screenLocked: true,
        handled: [:], activeSleepAttempt: nil, lastSleepAttemptAt: nil, lastSleepError: "", calendar: cal
    )
    #expect(dBusy.shouldKeepAwake && dBusy.reason == "本机有会话在跑" && dBusy.waiting == "等本机会话跑完")

    // Inside sleep window, unlocked with sleepRequireLocked -> release wake, wait for lock
    let dUnlocked = AwakeManager.evaluatePure(
        prefs: prefs, now: insideTime, localSessionActive: false, screenLocked: false,
        handled: [:], activeSleepAttempt: nil, lastSleepAttemptAt: nil, lastSleepError: "", calendar: cal
    )
    #expect(!dUnlocked.shouldKeepAwake && dUnlocked.waiting == "等待锁屏" && dUnlocked.shouldTriggerSleepFor == nil)

    // Inside sleep window, locked -> trigger sleep
    let dSleep = AwakeManager.evaluatePure(
        prefs: prefs, now: insideTime, localSessionActive: false, screenLocked: true,
        handled: [:], activeSleepAttempt: nil, lastSleepAttemptAt: nil, lastSleepError: "", calendar: cal
    )
    #expect(!dSleep.shouldKeepAwake && dSleep.shouldTriggerSleepFor == AwakeDecision.DueWindow(id: "default", dueEpochSeconds: dueEpoch))

    // Already handled this occurrence -> follow system, do not re-trigger
    let dHandled = AwakeManager.evaluatePure(
        prefs: prefs, now: insideTime, localSessionActive: false, screenLocked: true,
        handled: ["default": dueEpoch], activeSleepAttempt: nil, lastSleepAttemptAt: nil, lastSleepError: "", calendar: cal
    )
    #expect(!dHandled.shouldKeepAwake && dHandled.waiting.isEmpty && dHandled.shouldTriggerSleepFor == nil)

    // Always mode
    prefs.awakeMode = .always
    let dAlways = AwakeManager.evaluatePure(
        prefs: prefs, now: insideTime, localSessionActive: false, screenLocked: true,
        handled: [:], activeSleepAttempt: nil, lastSleepAttemptAt: nil, lastSleepError: "", calendar: cal
    )
    #expect(dAlways.shouldKeepAwake && dAlways.reason == "永不休眠")

    // pmset parser
    #expect(AwakeManager.parsePmsetSleepDisabled("System-wide power settings:\n SleepDisabled\t\t1\n") == true)
    #expect(AwakeManager.parsePmsetSleepDisabled("SleepDisabled 0") == false)
    #expect(AwakeManager.parsePmsetSleepDisabled("no match") == nil)
    #expect(AwakeManager.isValidUnixUsername("qijie"))
    #expect(!AwakeManager.isValidUnixUsername("bad;user"))
}

@Test("AppleMcpTools maps all 36 tools, validates strict types, and filters disabled services")
func appleMcpToolsValidation() throws {
    #expect(AppleMcpTools.all.count == 36)
    #expect(AppleMcpTools.serviceOf("apple_status") == nil)
    #expect(AppleMcpTools.serviceOf("calendar_list_events") == "calendars")
    #expect(AppleMcpTools.serviceOf("mail_create_draft") == "mail")

    let defaultEnabled = AppleServiceKind.defaultEnabledMap
    let listed = AppleMcpTools.toolList(enabledServices: defaultEnabled)
    let listedNames = Set(listed.compactMap { $0["name"] as? String })
    #expect(listedNames.contains("apple_status"))
    #expect(listedNames.contains("calendar_list_events"))
    #expect(listedNames.contains("reminders_add"))
    #expect(listedNames.contains("notes_search"))
    #expect(!listedNames.contains("contacts_search"))
    #expect(!listedNames.contains("photos_search"))
    #expect(!listedNames.contains("mail_search"))

    // Custom flag mapping (`in_body` -> `--body`)
    let notesSearch = try AppleMcpTools.resolveArgs(name: "notes_search", input: ["query": "预算", "in_body": true, "limit": 20])
    #expect(notesSearch.args == ["notes", "search", "--body=true", "--limit=20", "--query=预算"])

    // Dynamic subcommand (`completed: false` -> `reopen`, omitted from flags)
    let reopen = try AppleMcpTools.resolveArgs(name: "reminders_set_completed", input: ["id": "rem-1", "completed": false])
    #expect(reopen.args == ["reminders", "reopen", "--id=rem-1"])
    let complete = try AppleMcpTools.resolveArgs(name: "reminders_set_completed", input: ["id": "rem-1"])
    #expect(complete.args == ["reminders", "complete", "--id=rem-1"])

    // Photos thumbnails -> JSON array string + returnsImages
    let thumbs = try AppleMcpTools.resolveArgs(name: "photos_get_thumbnails", input: ["ids": ["p1", "p2"], "size": 512])
    #expect(thumbs.returnsImages)
    #expect(thumbs.args == ["photos", "thumbnails", #"--ids=["p1","p2"]"#, "--size=512"])

    // Strict Bool vs Int rejection
    #expect(throws: AppleMcpTools.ArgError.self) {
        _ = try AppleMcpTools.resolveArgs(name: "notes_search", input: ["query": "x", "in_body": 1])
    }
    #expect(throws: AppleMcpTools.ArgError.self) {
        _ = try AppleMcpTools.resolveArgs(name: "notes_search", input: ["query": "x", "limit": true])
    }
    #expect(throws: AppleMcpTools.ArgError.self) {
        _ = try AppleMcpTools.resolveArgs(name: "unknown_tool", input: [:])
    }
}

@MainActor
@Test("AppleMcpServer enforces Bearer auth, Origin defense, rate limiting, and MCP JSON-RPC dispatch")
func appleMcpServerProtocolAndSecurity() async throws {
    @MainActor final class MockState {
        var enabledServices: [String: Bool] = ["calendars": true, "photos": true, "mail": false]
        var capturedArgs: [String] = []
    }
    let store = InMemoryCredentialStore()
    let server = AppleMcpServer()
    let mock = MockState()

    server.configure(
        credentialStore: store,
        enabledServicesProvider: { mock.enabledServices },
        bridgeRunner: { args, _ in
            mock.capturedArgs = args
            if args.first == "photos" && args.dropFirst().first == "thumbnails" {
                return Data(#"{"thumbnails":[{"id":"p1","mimeType":"image/jpeg","data":"AQID"}]}"#.utf8)
            }
            return Data(#"{"ok":true}"#.utf8)
        }
    )

    let token = try server.currentToken()
    #expect(token.hasPrefix("alb_"))

    // Copy formats
    #expect(try server.copyText(format: .token) == token)
    #expect(try server.copyText(format: .header) == "Bearer \(token)")
    #expect((try server.copyText(format: .claude)).contains("Authorization: Bearer \(token)"))
    #expect((try server.copyText(format: .json)).contains("\"mcpServers\""))

    // 1. Reject browser Origin
    let originResp = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "POST", path: "/mcp",
        headers: ["origin": "https://evil.example", "authorization": "Bearer \(token)"],
        body: Data("{}".utf8), remoteIP: "127.0.0.1"
    ))
    #expect(originResp.statusCode == 403)

    // 2. Method & path guards
    let getResp = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "GET", path: "/mcp", headers: ["authorization": "Bearer \(token)"], body: Data(), remoteIP: "127.0.0.1"
    ))
    #expect(getResp.statusCode == 405)

    let notFound = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "POST", path: "/other", headers: ["authorization": "Bearer \(token)"], body: Data(), remoteIP: "127.0.0.1"
    ))
    #expect(notFound.statusCode == 404)

    // 3. Invalid Bearer + rate limit after 20 failures
    let now = Date()
    for _ in 0..<20 {
        let r = await server.handleHTTPRequest(AppleMcpHTTPRequest(
            method: "POST", path: "/mcp", headers: ["authorization": "Bearer wrong"], body: Data("{}".utf8), remoteIP: "10.0.0.9"
        ), now: now)
        #expect(r.statusCode == 401)
    }
    let throttled = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "POST", path: "/mcp", headers: ["authorization": "Bearer \(token)"], body: Data("{}".utf8), remoteIP: "10.0.0.9"
    ), now: now)
    #expect(throttled.statusCode == 429)

    // 4. JSON-RPC initialize
    let initBody = Data(#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#.utf8)
    let initResp = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "POST", path: "/mcp", headers: ["authorization": "Bearer \(token)"], body: initBody, remoteIP: "127.0.0.1"
    ))
    #expect(initResp.statusCode == 200)
    let initJson = try #require(JSONSerialization.jsonObject(with: initResp.body) as? [String: Any])
    let initResult = try #require(initJson["result"] as? [String: Any])
    #expect(initResult["protocolVersion"] as? String == "2025-03-26")

    // 5. Notification returns 202
    let notifBody = Data(#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#.utf8)
    let notifResp = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "POST", path: "/mcp", headers: ["authorization": "Bearer \(token)"], body: notifBody, remoteIP: "127.0.0.1"
    ))
    #expect(notifResp.statusCode == 202)

    // 6. tools/call blocks disabled service (`mail` is false)
    let disabledBody = Data(#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"mail_list_accounts","arguments":{}}}"#.utf8)
    let disabledResp = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "POST", path: "/mcp", headers: ["authorization": "Bearer \(token)"], body: disabledBody, remoteIP: "127.0.0.1"
    ))
    let disabledJson = try #require(JSONSerialization.jsonObject(with: disabledResp.body) as? [String: Any])
    let disabledResult = try #require(disabledJson["result"] as? [String: Any])
    #expect(disabledResult["isError"] as? Bool == true)

    // 7. tools/call returns image content blocks for photos_get_thumbnails
    let photoBody = Data(#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"photos_get_thumbnails","arguments":{"ids":["p1"]}}}"#.utf8)
    let photoResp = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "POST", path: "/mcp", headers: ["authorization": "Bearer \(token)"], body: photoBody, remoteIP: "127.0.0.1"
    ))
    #expect(mock.capturedArgs == ["photos", "thumbnails", #"--ids=["p1"]"#])
    let photoJson = try #require(JSONSerialization.jsonObject(with: photoResp.body) as? [String: Any])
    let photoResult = try #require(photoJson["result"] as? [String: Any])
    let blocks = try #require(photoResult["content"] as? [[String: Any]])
    #expect(blocks.first?["type"] as? String == "image")
    #expect(blocks.first?["data"] as? String == "AQID")
    #expect(blocks.last?["type"] as? String == "text")

    // HTTP framing parser check
    let rawHTTP = "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:8823\r\nContent-Length: 2\r\n\r\n{}"
    switch AppleMcpServer.parseHTTPBuffer(Data(rawHTTP.utf8), remoteIP: "127.0.0.1") {
    case .complete(let parsed):
        #expect(parsed.method == "POST" && parsed.path == "/mcp" && parsed.body == Data("{}".utf8))
    default:
        Issue.record("Expected complete HTTP request")
    }

    // Re-enable mail and check tools/list reflects dynamically
    mock.enabledServices["mail"] = true
    let listBody = Data(#"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#.utf8)
    let listResp = await server.handleHTTPRequest(AppleMcpHTTPRequest(
        method: "POST", path: "/mcp", headers: ["authorization": "Bearer \(token)"], body: listBody, remoteIP: "127.0.0.1"
    ))
    let listJson = try #require(JSONSerialization.jsonObject(with: listResp.body) as? [String: Any])
    let listResult = try #require(listJson["result"] as? [String: Any])
    let tools = try #require(listResult["tools"] as? [[String: Any]])
    #expect(tools.contains { ($0["name"] as? String) == "mail_list_accounts" })
}

@Test("Settings search discovers new local Mac power & Apple MCP pages and UsageReport aggregates multiple servers")
func settingsDiscoveryAndMultiServerUsage() throws {
    let localPages = SettingsPage.pages(server: nil, user: nil)
    #expect(SettingsPage.search("合盖", in: localPages, usable: []).first?.id == "power/lid")
    #expect(SettingsPage.search("定时休眠", in: localPages, usable: []).first?.id == "power/schedule")
    #expect(SettingsPage.search("Apple MCP", in: localPages, usable: []).first?.id == "apple/mcp")
    #expect(SettingsPage.search("备忘录", in: localPages, usable: []).first?.id == "apple/apps")

    let d1 = try JSONDecoder().decode(SettingValue.self, from: Data(#"{"admin":true,"rows":[{"day":"2027-01-02","agent":"claude","input":100,"output":50,"costUsd":0.25}]}"#.utf8))
    let d2 = try JSONDecoder().decode(SettingValue.self, from: Data(#"{"admin":true,"rows":[{"day":"2027-01-02","agent":"codex","input":200,"output":100,"costUsd":0.50}]}"#.utf8))
    let date = try #require(Calendar(identifier: .gregorian).date(from: DateComponents(year: 2027, month: 1, day: 2)))
    let merged = UsageReport(aggregating: [
        (serverId: "mac", serverName: "💻 本机", data: d1, agents: []),
        (serverId: "sg", serverName: "🇸🇬 新加坡", data: d2, agents: [])
    ], period: .month, date: date)

    #expect(merged.total.tokens == 450)
    #expect(merged.servers.count == 2)
    #expect(merged.servers.first?.name == "🇸🇬 新加坡" && merged.servers.first?.value.tokens == 300)
    #expect(merged.servers.last?.name == "💻 本机" && merged.servers.last?.value.tokens == 150)
}
