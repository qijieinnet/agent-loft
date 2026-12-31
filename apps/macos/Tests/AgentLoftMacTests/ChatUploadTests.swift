import AppKit
import CoreTransferable
import SwiftUI
import Testing
import UniformTypeIdentifiers
@testable import AgentLoftMac
@testable import LoftKit

@MainActor
private func clipboardImage(_ format: NSBitmapImageRep.FileType) throws -> Data {
    let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 2,
                                              bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false,
                                              isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
    for x in 0..<2 {
        for y in 0..<2 { bitmap.setColor(.red, atX: x, y: y) }
    }
    return try #require(bitmap.representation(using: format, properties: [:]))
}

@MainActor
@Test("Finder multi-file paste keeps image-only items and their order, without attaching file previews or textual paths")
func chatMixedPasteOutbox() async throws {
    _ = NSApplication.shared
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let server = "paste-\(UUID())"
    let db = try LoftDatabase(path: ":memory:")
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: db)
    let target = ChatTarget.direct(ConversationSummary(serverProfileId: server, key: "web:one", title: "One"))
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(server, isDirectory: true)
    let staged = try #require(FleetStore.stagingRootDirectory()).appendingPathComponent(server, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer {
        try? FileManager.default.removeItem(at: root)
        try? FileManager.default.removeItem(at: staged)
    }
    let first = root.appendingPathComponent("第 1 个 +.txt")
    let second = root.appendingPathComponent("second.png")
    let png = try clipboardImage(.png)
    let jpeg = try clipboardImage(.jpeg)
    let tiff = try clipboardImage(.tiff)
    try Data("test".utf8).write(to: first)
    try png.write(to: second)

    let preview = NSPasteboardItem()
    preview.setString(second.absoluteString, forType: .fileURL)
    preview.setData(tiff, forType: .tiff)
    let screenshot = NSPasteboardItem()
    screenshot.setString("Screenshot", forType: .string)
    screenshot.setData(tiff, forType: .tiff)
    let photo = NSPasteboardItem()
    photo.setData(jpeg, forType: .init(UTType.jpeg.identifier))
    photo.setData(tiff, forType: .tiff)
    let picture = NSPasteboardItem()
    picture.setData(png, forType: .png)
    try #require(board.writeObjects([first as NSURL, preview, screenshot, photo, picture]))

    let input = ChatEditor.Input(frame: .zero)
    input.isRichText = false
    input.string = "caption"
    input.owner = ChatEditor(text: .constant("caption"), height: .constant(26), placeholder: "", submit: {},
                             navigate: { _ in false }, dismissSuggestions: { false },
                             pasteImage: { fleet.stagePastedImage($0, target: target) },
                             addFiles: { fleet.stageFileURLs($0, target: target) }, focusRequest: 0)
    #expect(input.receiveAttachments(from: board))
    board.clearContents()
    board.setString(first.absoluteString, forType: .string)
    #expect(!input.receiveAttachments(from: board))
    #expect(input.string == "caption")
    let files = try #require(fleet.stagedUploadsByConv[target.bucket])
    #expect(files.map(\.kind) == ["file", "image", "image", "image", "image"])
    #expect(files.allSatisfy { $0.state == .waiting && $0.canQueue })
    #expect(files.prefix(2).map(\.name) == [first.lastPathComponent, second.lastPathComponent])
    #expect(files.map(\.attachment.mimeType) == ["text/plain", "image/png", "image/png", "image/jpeg", "image/png"])
    try #require(await fleet.submitChatDraft(target))
    let queued = try await db.pendingOutbox(serverProfileId: server)
    let entry = try #require(queued.first)
    #expect(entry.uploadIds.isEmpty && entry.attachments == files.map(\.attachment))
    let paths = entry.allLocalFilePaths
    try #require(paths.count == 5)
    #expect(try Data(contentsOf: URL(fileURLWithPath: paths[3])) == jpeg)
    #expect(try Data(contentsOf: URL(fileURLWithPath: paths[4])) == png)
    await fleet.discardOutboxEntry(entry)
    #expect(paths.allSatisfy { !FileManager.default.fileExists(atPath: $0) })
    #expect(try Data(contentsOf: second) == png)
}

@MainActor
private func droppedItem(_ representations: [(UTType, Data)]) async throws -> ChatTransfer {
    let provider = NSItemProvider()
    for (type, data) in representations {
        provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { reply in
            reply(data, nil)
            return nil
        }
    }
    return try await withCheckedThrowingContinuation { continuation in
        _ = provider.loadTransferable(type: ChatTransfer.self) { continuation.resume(with: $0) }
    }
}

@MainActor
@Test("Chat panel drops accept URL and PNG representations, not the preview alongside the original")
func chatPanelMixedDrop() async throws {
    let first = URL(fileURLWithPath: "/tmp/example 1.png")
    let second = URL(fileURLWithPath: "/tmp/example 2.pdf")
    let png = try clipboardImage(.png)
    let file = try await droppedItem([(.fileURL, first.dataRepresentation), (.png, png)])
    let image = try await droppedItem([(.png, png)])
    let other = try await droppedItem([(.fileURL, second.dataRepresentation)])
    var files: [URL] = []
    var images: [Data] = []
    let handled = ChatTransfer.receive([file, image, file, other], addFiles: { files += $0 }, pasteImage: { images.append($0) })
    #expect(handled && files == [first, second] && images == [png])
}

@MainActor
@Test("Uploading and failed files block a send; retry offline and already issued tokens survive queueing")
func chatUploadRetryAndRemoval() async throws {
    let server = "upload-\(UUID())"
    let root = try #require(FleetStore.stagingRootDirectory()).appendingPathComponent(server, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let db = try LoftDatabase(path: ":memory:")
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: db)
    let target = ChatTarget.direct(ConversationSummary(serverProfileId: server, key: "web:x", title: "X"))
    let other = ChatTarget.direct(ConversationSummary(serverProfileId: server, key: "web:y", title: "Y"))
    let png = try clipboardImage(.png)
    fleet.stagePastedImage(png, target: target)
    fleet.stagePastedImage(png, target: target)
    fleet.stagePastedImage(png, target: other)
    let id = try #require(fleet.stagedUploadsByConv[target.bucket]?.first?.id)
    try #require(fleet.stagedUploadsByConv[target.bucket]?.count == 2)
    fleet.stagedUploadsByConv[target.bucket]?[1].state = .ready("token")
    let otherFile = try #require(fleet.stagedUploadsByConv[other.bucket]?.first)
    let otherPath = try #require(otherFile.localPath)
    fleet.stagedUploadsByConv[target.bucket]?[0].state = .uploading
    #expect(await fleet.submitChatDraft(target) == false)
    fleet.stagedUploadsByConv[target.bucket]?[0].state = .failed("network")
    #expect(await fleet.submitChatDraft(target) == false)
    fleet.retryStagedUpload(id: id, target: other)
    #expect(fleet.stagedUploadsByConv[target.bucket]?.first?.canQueue == false)
    fleet.retryStagedUpload(id: id, target: target)
    try #require(await fleet.submitChatDraft(target))
    let saved = try await db.pendingOutbox(serverProfileId: server)
    let queued = try #require(saved.first)
    #expect(queued.uploadIds == ["token"] && queued.attachments.map(\.uploadId) == [nil, "token"])
    #expect(queued.allLocalFilePaths.count == 2 && !queued.allLocalFilePaths.contains(otherPath))
    #expect(FileManager.default.fileExists(atPath: otherPath))
    fleet.removeStagedUpload(id: otherFile.id, target: other)
    #expect(!FileManager.default.fileExists(atPath: otherPath))
    await fleet.discardOutboxEntry(queued)
}

@MainActor
@Test("Partial offline recovery checkpoints successes and replaces only rejected local tokens")
func chatOutboxUploadRecovery() async throws {
    let db = try LoftDatabase(path: ":memory:")
    let entry = OutboxEntry(kind: .channel, serverProfileId: "server", convKey: "channel", text: "",
                            uploadIds: ["pre", "lib"], attachments: [
                                .init(uploadId: "pre", localPath: "local1", filename: "a.png"),
                                .init(localPath: "local2", filename: "b.png"),
                                .init(uploadId: "lib", filename: "library.pdf"),
                                .init(localPath: "local3", filename: "c.png")
                            ])
    try await db.enqueueOutbox(entry)
    var attempts: [String] = []
    do {
        _ = try await entry.resolveUploads(db: db) { spec in
            attempts.append(spec.filename)
            if spec.filename == "c.png" { throw URLError(.networkConnectionLost) }
            return "b"
        }
        Issue.record("A missing attachment must stop the entire message")
    } catch let failure as URLError {
        #expect(failure.code == .networkConnectionLost)
    }
    let pending = try await db.pendingOutbox()
    let retry = try #require(pending.first)
    let ids = try await retry.resolveUploads(db: db) { spec in
        attempts.append(spec.filename)
        return "c"
    }
    #expect(attempts == ["b.png", "c.png", "c.png"])
    #expect(ids == ["pre", "b", "lib", "c"])
    #expect(!retry.canRenewUploads(after: LoftWSError.ackTimeout))
    #expect(retry.canRenewUploads(after: LoftAPIError.serverError(statusCode: 410, message: "附件已失效")))
    let renewed = try await retry.resolveUploads(db: db, replacing: ids) { "new-" + $0.filename }
    #expect(renewed == ["new-a.png", "new-b.png", "lib", "c"])
}
