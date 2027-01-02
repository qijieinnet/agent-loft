import AppKit
import ImageIO
import LoftKit
import UniformTypeIdentifiers

struct StagedUpload: Identifiable, Hashable {
    enum State: Hashable {
        case waiting, uploading, ready(String), failed(String)
    }

    // SwiftUI identity must survive retries and the transition to a server token.
    let id: String
    let name: String
    let kind: String
    let size: Int64?
    let localPath: String?
    let remotePath: String?
    var state: State

    init(id: String, name: String, kind: String, size: Int64?, localPath: String? = nil, remotePath: String? = nil) {
        self.id = id
        self.name = name
        self.kind = kind
        self.size = size
        self.localPath = localPath
        self.remotePath = remotePath
        state = localPath == nil ? .ready(id) : .waiting
    }

    var uploadID: String? {
        if case .ready(let token) = state { return token }
        return nil
    }

    var canQueue: Bool {
        switch state {
        case .waiting, .ready: true
        case .uploading, .failed: false
        }
    }

    var attachment: OutboxAttachment {
        let type = UTType(filenameExtension: (name as NSString).pathExtension)
        return OutboxAttachment(uploadId: uploadID, localPath: localPath, filename: name, mimeType: type?.preferredMIMEType)
    }
}

/// The upload endpoint is fixed by the originating chat, never by the selected tab.
struct ChatUploadDestination: Sendable {
    let kind: OutboxKind
    let key: String

    func upload(_ attachment: OutboxAttachment, using api: LoftAPIClient) async throws -> String {
        try Task.checkCancellation()
        guard let path = attachment.localPath else { throw CocoaError(.fileNoSuchFile) }
        let data = try Data(contentsOf: URL(fileURLWithPath: path), options: .mappedIfSafe)
        let mime = attachment.mimeType ?? "application/octet-stream"
        let result: AttachmentUploadResponse
        switch kind {
        case .conv:
            result = try await api.uploadConversationAttachment(convKey: key, data: data, filename: attachment.filename, mimeType: mime)
        case .channel:
            result = try await api.uploadChannelAttachment(channelId: key, data: data, filename: attachment.filename, mimeType: mime)
        }
        guard !result.id.isEmpty else { throw LoftAPIError.invalidResponse }
        return result.id
    }
}

extension OutboxEntry {
    func canRenewUploads(after error: Error) -> Bool {
        guard !uploadIds.isEmpty else { return false }
        let hasCopy = attachments.isEmpty ? !localFilePaths.isEmpty : attachments.contains { $0.localPath != nil && $0.uploadId != nil }
        guard hasCopy else { return false }
        switch error {
        case LoftAPIError.serverError(statusCode: 410, message: _): return true
        case LoftWSError.serverRejected(let message): return message.contains("附件已失效")
        default: return false
        }
    }

    /// The flat uploadIds list has no placeholders for offline files. Resolve in
    /// attachment order and checkpoint successes so a later failure can't duplicate them.
    @MainActor
    func resolveUploads(db: LoftDatabase, replacing previous: [String] = [],
                        upload: (OutboxAttachment) async throws -> String) async throws -> [String] {
        var files = attachments
        if files.isEmpty {
            files = localFilePaths.map { OutboxAttachment(localPath: $0, filename: URL(fileURLWithPath: $0).lastPathComponent) }
        }
        guard files.count == expectedAttachmentCount else { throw LoftAPIError.invalidResponse }
        if !previous.isEmpty {
            guard previous.count == files.count else { throw LoftAPIError.invalidResponse }
            for index in files.indices where files[index].localPath != nil {
                // The server rejected a pre-existing token. Keep any files just uploaded
                // on this attempt, and never invalidate library items lacking a local copy.
                files[index].uploadId = !attachments.isEmpty && files[index].uploadId == nil ? previous[index] : nil
            }
        }
        var ids = files.compactMap(\.uploadId)
        for index in files.indices where files[index].uploadId == nil {
            files[index].uploadId = try await upload(files[index])
            ids = files.compactMap(\.uploadId)
            try await db.updateOutboxAttachments(clientMsgId: clientMsgId, uploadIds: ids, attachments: files)
        }
        return ids
    }
}

extension FleetStore {
    func stagePastedImage(_ data: Data, target: ChatTarget) {
        guard target.channel?.archivedAt == nil else { return }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let identifier = CGImageSourceGetType(source), let type = UTType(identifier as String),
              type.conforms(to: .image), let ext = type.preferredFilenameExtension else {
            lastActionError = "无法读取粘贴的图片"
            return
        }
        let name = "截图-\(UUID().uuidString.prefix(8))"
        if type == .tiff {
            // Screenshots commonly arrive as TIFF, which web clients cannot preview.
            guard let png = NSBitmapImageRep(data: data)?.representation(using: .png, properties: [:]) else {
                lastActionError = "无法转换 TIFF 图片"
                return
            }
            stageAttachment(png, name: name + ".png", server: target.server, bucket: target.bucket)
        } else {
            stageAttachment(data, name: name + "." + ext, server: target.server, bucket: target.bucket)
        }
        uploadStagedFiles(for: target)
    }

    /// Serialize a draft's uploads so a multi-file paste never maps all files into
    /// requests at once. Other drafts and servers can proceed independently.
    func uploadStagedFiles(for target: ChatTarget) {
        guard target.channel?.archivedAt == nil else { return }
        let bucket = target.bucket
        let server = target.server
        guard statuses[server]?.isConnected == true, !draftSubmissions.contains(bucket), draftUploadTasks[bucket] == nil,
              let index = stagedUploadsByConv[bucket]?.firstIndex(where: { $0.state == .waiting }),
              let item = stagedUploadsByConv[bucket]?[index], let api = try? sessionClient(server) else { return }
        let destination: ChatUploadDestination
        switch target {
        case .direct(let conversation): destination = .init(kind: .conv, key: conversation.key)
        case .group(_, let channel, _): destination = .init(kind: .channel, key: channel.id)
        }
        stagedUploadsByConv[bucket]?[index].state = .uploading
        draftUploadTasks[bucket] = Task { [weak self] in
            let state: StagedUpload.State
            do {
                state = .ready(try await destination.upload(item.attachment, using: api))
            } catch {
                state = self?.statuses[server]?.isConnected == true ? .failed(error.localizedDescription) : .waiting
            }
            guard let self, !Task.isCancelled else { return }
            self.draftUploadTasks[bucket] = nil
            if let i = self.stagedUploadsByConv[bucket]?.firstIndex(where: { $0.id == item.id }) {
                self.stagedUploadsByConv[bucket]?[i].state = (try? self.sessionClient(server)) === api ? state : .waiting
            }
            self.uploadStagedFiles(for: target)
        }
    }

    func retryStagedUpload(id: String, target: ChatTarget) {
        let bucket = target.bucket
        guard let index = stagedUploadsByConv[bucket]?.firstIndex(where: { $0.id == id }),
              case .failed = stagedUploadsByConv[bucket]?[index].state else { return }
        stagedUploadsByConv[bucket]?[index].state = .waiting
        uploadStagedFiles(for: target)
    }
}
