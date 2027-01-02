import AppKit
import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

@Test("ChatCompletion supports mid-draft cursor replacement, @全体, and parenthesis prefixes")
func chatCompletionCursorAndAllMention() throws {
    let botsJson = #"[{"botId":"b1","name":"莫斯","model":"claude","isLead":true},{"botId":"b2","name":"马文","model":"codex","isLead":false}]"#
    let bots = try JSONDecoder().decode([ChannelBotItem].self, from: Data(botsJson.utf8))

    // Mid-draft @mention replaces only the active token and preserves trailing text
    let draft = "请帮我看下 (@莫 这个问题"
    let cursorOffset = ("请帮我看下 (@莫" as NSString).length
    let hits = ChatCompletion.matches(draft, cursorUTF16: cursorOffset, bots: bots, commands: [])
    #expect(hits.count == 1)
    #expect(hits[0].token == "@莫斯")
    #expect(hits[0].replacement == "请帮我看下 (@莫斯 这个问题")
    #expect(hits[0].cursorAfterUTF16 == ("请帮我看下 (@莫斯 " as NSString).length)

    // @全体 appears when channel has >1 bot
    let allHits = ChatCompletion.matches("@all", cursorUTF16: 4, bots: bots, commands: [])
    #expect(allHits.first?.token == "@全体")

    // Cursor earlier in draft is not hijacked by a trailing @ token
    let earlierHits = ChatCompletion.matches("hello world @莫", cursorUTF16: 5, bots: bots, commands: [])
    #expect(earlierHits.isEmpty)
}

@Test("NativeMarkdownParser handles H4-H6 headings, 4-backtick and tilde fences, bare blockquotes, and GFM tables")
func markdownParserEdgeCases() {
    let md = """
    #### Level 4 Heading
    ###### Level 6 Heading

    ````markdown
    ```swift
    let x = 1
    ```
    ````

    ~~~bash
    echo hi
    ~~~

    > line 1
    >
    > line 2

    | Name | Expr |
    | - | :-: |
    | a | `x | y` |
    | b | p \\| q |
    """

    let blocks = NativeMarkdownParser.parse(md)
    let headings = blocks.compactMap { block -> (Int, String)? in
        if case .heading(_, let lvl, let txt) = block { return (lvl, txt) }
        return nil
    }
    #expect(headings.count == 2)
    #expect(headings[0].0 == 4 && headings[0].1 == "Level 4 Heading")
    #expect(headings[1].0 == 6 && headings[1].1 == "Level 6 Heading")

    let codes = blocks.compactMap { block -> (String, String)? in
        if case .code(_, let lang, let code) = block { return (lang, code) }
        return nil
    }
    #expect(codes.count == 2)
    #expect(codes[0].0 == "markdown" && codes[0].1.contains("```swift"))
    #expect(codes[1].0 == "bash" && codes[1].1 == "echo hi")

    let quotes = blocks.compactMap { block -> String? in
        if case .quote(_, let text) = block { return text }
        return nil
    }
    #expect(quotes.count == 1)
    #expect(quotes[0] == "line 1\n\nline 2")

    let tables = blocks.compactMap { block -> [[String]]? in
        if case .table(_, let rows) = block { return rows }
        return nil
    }
    #expect(tables.count == 1)
    #expect(tables[0].count == 3)
    #expect(tables[0][1] == ["a", "`x | y`"])
    #expect(tables[0][2] == ["b", "p | q"])
}

@MainActor
@Test("mergeChannelMessage preserves longer streamed text across waiting-to-streaming transitions")
func channelMessageMergePreservesProgress() {
    let existing = ChannelMessage(
        id: "m1", channelId: "c1", seq: 10,
        authorKind: "bot", authorId: "b1", authorName: "莫斯",
        text: "已经流式输出了很长一段正文内容", status: "waiting",
        topicId: nil, createdAt: 1000, isStreaming: false
    )
    let incoming = ChannelMessage(
        id: "m1", channelId: "c1", seq: 10,
        authorKind: "bot", authorId: "b1", authorName: "莫斯",
        text: "已经", status: "streaming",
        topicId: nil, createdAt: 1000, isStreaming: true
    )
    let merged = FleetStore.mergeChannelMessage(existing: existing, incoming: incoming)
    #expect(merged.text == "已经流式输出了很长一段正文内容")
    #expect(merged.isStreaming == true)
}

@Test("ChatTransfer prefers plain text when RTF/tabular text coexists with preview TIFF image")
func chatTransferPrefersRichTextOverPreviewImage() {
    let item = NSPasteboardItem()
    item.setString("ColA\tColB\n1\t2", forType: .string)
    item.setString("ColA\tColB\n1\t2", forType: .tabularText)
    item.setData(Data([0x49, 0x49, 0x2A, 0x00]), forType: .tiff)
    #expect(ChatTransfer(item) == nil)

    let pureImage = NSPasteboardItem()
    pureImage.setData(Data([0x89, 0x50, 0x4E, 0x47]), forType: .png)
    #expect(ChatTransfer(pureImage) != nil)
}

@MainActor
@Test("SentPin handles FIFO back-to-back sends and expanded slash commands without losing pins")
func sentPinFifoAndExpandedCommand() throws {
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let e1 = OutboxEntry(kind: .conv, serverProfileId: "s", convKey: "k", text: "/review")
    let e2 = OutboxEntry(kind: .conv, serverProfileId: "s", convKey: "k", text: "第二条")
    fleet.beginSentPin(bucket: "s::k", entry: e1, waitForStart: false)
    fleet.beginSentPin(bucket: "s::k", entry: e2, waitForStart: true)

    // Expanded slash command arrives with completely different expanded prompt text
    fleet.acceptSentUser(bucket: "s::k", id: "srv_1", text: "请严格审查当前 PR 的全部代码改动", queued: false)
    #expect(fleet.sentMessagePins["s::k"] == "srv_1")

    // Second message arrives as queued and then starts
    fleet.acceptSentUser(bucket: "s::k", id: "srv_2", text: "第二条", queued: true)
    #expect(fleet.queuedSentPins["s::k"]?.contains("srv_2") == true)
    fleet.resolveQueuedPin(bucket: "s::k", id: "srv_2", state: "started")
    #expect(fleet.sentMessagePins["s::k"] == "srv_2")
}
