import Foundation
import SQLite3

private let SQLITE_TRANSIENT_DESTRUCTOR = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

public enum LoftDatabaseError: Error, LocalizedError {
    case openFailed(String)
    case executeFailed(String)
    case prepareFailed(String)

    public var errorDescription: String? {
        switch self {
        case .openFailed(let msg): return "无法打开本地数据库：\(msg)"
        case .executeFailed(let msg): return "数据库写入失败：\(msg)"
        case .prepareFailed(let msg): return "数据库语句错误：\(msg)"
        }
    }
}

private final class SQLiteHandle: @unchecked Sendable {
    let raw: OpaquePointer
    init(_ raw: OpaquePointer) { self.raw = raw }
    deinit { sqlite3_close(raw) }
}

/// Zero-dependency native SQLite3 persistence layer (WAL mode) for offline-first caching,
/// server profiles, multi-server federated conversations, complete message payloads (steps & attachments),
/// incremental cursors, and unified private/group/attachment idempotent outbox.
public actor LoftDatabase {
    private let handle: SQLiteHandle
    private var db: OpaquePointer { handle.raw }

    public init(path: String) throws {
        var rawHandle: OpaquePointer?
        let flags = SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX
        if sqlite3_open_v2(path, &rawHandle, flags, nil) != SQLITE_OK {
            let err = rawHandle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "unknown"
            if let rawHandle { sqlite3_close(rawHandle) }
            throw LoftDatabaseError.openFailed(err)
        }
        guard let opened = rawHandle else {
            throw LoftDatabaseError.openFailed("null handle")
        }
        self.handle = SQLiteHandle(opened)
        try Self.executeRaw("PRAGMA journal_mode = WAL;", on: opened)
        try Self.executeRaw("PRAGMA synchronous = NORMAL;", on: opened)
        try Self.executeRaw("PRAGMA foreign_keys = ON;", on: opened)
        try Self.migrate(on: opened)
    }

    private static func migrate(on handle: OpaquePointer) throws {
        let schema = """
        CREATE TABLE IF NOT EXISTS server_profiles (
            id TEXT PRIMARY KEY,
            server_id TEXT,
            payload_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS conversations (
            server_profile_id TEXT NOT NULL,
            conv_key TEXT NOT NULL,
            title TEXT NOT NULL,
            agent TEXT NOT NULL,
            model TEXT,
            effort TEXT,
            cwd TEXT,
            bot_id TEXT,
            bot_role TEXT,
            busy INTEGER NOT NULL DEFAULT 0,
            unread_count INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0,
            synced_seq INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (server_profile_id, conv_key)
        );
        CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations (updated_at DESC);

        CREATE TABLE IF NOT EXISTS messages (
            server_profile_id TEXT NOT NULL,
            conv_key TEXT NOT NULL,
            msg_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            role TEXT NOT NULL,
            agent TEXT,
            model TEXT,
            text TEXT NOT NULL,
            steps_json TEXT,
            attachments_json TEXT,
            footer TEXT,
            ts INTEGER NOT NULL,
            client_msg_id TEXT,
            PRIMARY KEY (server_profile_id, conv_key, msg_id)
        );
        CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages (server_profile_id, conv_key, seq ASC);

        CREATE TABLE IF NOT EXISTS outbox (
            client_msg_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL DEFAULT 'conv',
            server_profile_id TEXT NOT NULL,
            conv_key TEXT NOT NULL,
            text TEXT NOT NULL,
            topic_id TEXT,
            target_bot_ids_json TEXT,
            uploads_json TEXT,
            local_file_paths_json TEXT,
            attachments_json TEXT,
            reply_to_id TEXT,
            quote_text TEXT,
            owner_user_id TEXT,
            created_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_server_created ON outbox (server_profile_id, created_at ASC);
        """
        try Self.executeRaw(schema, on: handle)

        // Safe idempotent ALTER TABLE migrations for existing local caches
        try addColumnIfMissing(on: handle, table: "conversations", column: "effort", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "messages", column: "steps_json", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "messages", column: "attachments_json", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "messages", column: "anchor", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "messages", column: "segment", def: "INTEGER")
        try addColumnIfMissing(on: handle, table: "outbox", column: "kind", def: "TEXT NOT NULL DEFAULT 'conv'")
        try addColumnIfMissing(on: handle, table: "outbox", column: "topic_id", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "outbox", column: "target_bot_ids_json", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "outbox", column: "uploads_json", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "outbox", column: "local_file_paths_json", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "outbox", column: "attachments_json", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "outbox", column: "reply_to_id", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "outbox", column: "quote_text", def: "TEXT")
        try addColumnIfMissing(on: handle, table: "outbox", column: "owner_user_id", def: "TEXT")
    }

    private static func addColumnIfMissing(on handle: OpaquePointer, table: String, column: String, def: String) throws {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "PRAGMA table_info(\(table));", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return
        }
        defer { sqlite3_finalize(stmt) }
        var exists = false
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let namePtr = sqlite3_column_text(stmt, 1), String(cString: namePtr) == column {
                exists = true
                break
            }
        }
        if !exists {
            try Self.executeRaw("ALTER TABLE \(table) ADD COLUMN \(column) \(def);", on: handle)
        }
    }

    // MARK: - Server Profiles

    public func upsertServerProfile(_ profile: ServerProfile) throws {
        let data = try JSONEncoder().encode(profile)
        guard let json = String(data: data, encoding: .utf8) else { return }
        let sql = """
        INSERT INTO server_profiles (id, server_id, payload_json, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            server_id = excluded.server_id,
            payload_json = excluded.payload_json,
            updated_at = excluded.updated_at;
        """
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, profile.id)
        bindOptionalText(stmt, 2, profile.serverId)
        bindText(stmt, 3, json)
        sqlite3_bind_int64(stmt, 4, Int64(profile.updatedAt.timeIntervalSince1970 * 1000))
        try stepDone(stmt)
    }

    public func listServerProfiles() throws -> [ServerProfile] {
        let stmt = try prepare("SELECT payload_json FROM server_profiles ORDER BY updated_at DESC;")
        defer { sqlite3_finalize(stmt) }
        var profiles: [ServerProfile] = []
        let decoder = JSONDecoder()
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let raw = readText(stmt, 0),
               let data = raw.data(using: .utf8),
               let profile = try? decoder.decode(ServerProfile.self, from: data) {
                profiles.append(profile)
            }
        }
        return profiles
    }

    /// Transactional cascade delete: removes profile AND all cached conversations, messages, and outbox rows.
    public func deleteServerProfile(id: String) throws {
        try execute("BEGIN IMMEDIATE;")
        do {
            for sql in [
                "DELETE FROM outbox WHERE server_profile_id = ?;",
                "DELETE FROM messages WHERE server_profile_id = ?;",
                "DELETE FROM conversations WHERE server_profile_id = ?;",
                "DELETE FROM server_profiles WHERE id = ?;"
            ] {
                let stmt = try prepare(sql)
                defer { sqlite3_finalize(stmt) }
                bindText(stmt, 1, id)
                try stepDone(stmt)
            }
            try execute("COMMIT;")
        } catch {
            try? execute("ROLLBACK;")
            throw error
        }
    }

    // MARK: - Conversations & Sync Cursors

    public func upsertConversations(_ list: [ConversationSummary]) throws {
        guard !list.isEmpty else { return }
        try execute("BEGIN IMMEDIATE;")
        do {
            let sql = """
            INSERT INTO conversations (
                server_profile_id, conv_key, title, agent, model, effort, cwd,
                bot_id, bot_role, busy, unread_count, updated_at, synced_seq
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(server_profile_id, conv_key) DO UPDATE SET
                title = excluded.title,
                agent = excluded.agent,
                model = excluded.model,
                effort = COALESCE(excluded.effort, conversations.effort),
                cwd = excluded.cwd,
                bot_id = excluded.bot_id,
                bot_role = excluded.bot_role,
                busy = excluded.busy,
                unread_count = excluded.unread_count,
                updated_at = excluded.updated_at,
                synced_seq = MAX(conversations.synced_seq, excluded.synced_seq);
            """
            let stmt = try prepare(sql)
            defer { sqlite3_finalize(stmt) }
            for conv in list {
                sqlite3_reset(stmt)
                sqlite3_clear_bindings(stmt)
                bindText(stmt, 1, conv.serverProfileId)
                bindText(stmt, 2, conv.key)
                bindText(stmt, 3, conv.title)
                bindText(stmt, 4, conv.agent)
                bindOptionalText(stmt, 5, conv.model)
                bindOptionalText(stmt, 6, conv.effort)
                bindOptionalText(stmt, 7, conv.cwd)
                bindOptionalText(stmt, 8, conv.botId)
                bindOptionalText(stmt, 9, conv.botRole)
                sqlite3_bind_int(stmt, 10, conv.busy ? 1 : 0)
                sqlite3_bind_int(stmt, 11, Int32(conv.unreadCount))
                sqlite3_bind_int64(stmt, 12, conv.updatedAt)
                sqlite3_bind_int64(stmt, 13, conv.syncedSeq)
                try stepDone(stmt)
            }
            try execute("COMMIT;")
        } catch {
            try? execute("ROLLBACK;")
            throw error
        }
    }

    public func deleteConversation(serverProfileId: String, convKey: String) throws {
        try execute("BEGIN IMMEDIATE;")
        do {
            for sql in [
                "DELETE FROM messages WHERE server_profile_id = ? AND conv_key = ?;",
                "DELETE FROM outbox WHERE server_profile_id = ? AND conv_key = ?;",
                "DELETE FROM conversations WHERE server_profile_id = ? AND conv_key = ?;"
            ] {
                let stmt = try prepare(sql)
                defer { sqlite3_finalize(stmt) }
                bindText(stmt, 1, serverProfileId)
                bindText(stmt, 2, convKey)
                try stepDone(stmt)
            }
            try execute("COMMIT;")
        } catch {
            try? execute("ROLLBACK;")
            throw error
        }
    }

    public func listConversations(serverProfileId: String? = nil) throws -> [ConversationSummary] {
        let sql: String
        if serverProfileId != nil {
            sql = """
            SELECT server_profile_id, conv_key, title, agent, model, effort, cwd,
                   bot_id, bot_role, busy, unread_count, updated_at, synced_seq
            FROM conversations WHERE server_profile_id = ? ORDER BY updated_at DESC;
            """
        } else {
            sql = """
            SELECT server_profile_id, conv_key, title, agent, model, effort, cwd,
                   bot_id, bot_role, busy, unread_count, updated_at, synced_seq
            FROM conversations ORDER BY updated_at DESC;
            """
        }
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        if let serverProfileId {
            bindText(stmt, 1, serverProfileId)
        }
        var items: [ConversationSummary] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            items.append(ConversationSummary(
                serverProfileId: readText(stmt, 0) ?? "",
                key: readText(stmt, 1) ?? "",
                title: readText(stmt, 2) ?? "",
                agent: readText(stmt, 3) ?? "claude",
                model: readText(stmt, 4),
                effort: readText(stmt, 5),
                cwd: readText(stmt, 6),
                botId: readText(stmt, 7),
                botRole: readText(stmt, 8),
                busy: sqlite3_column_int(stmt, 9) != 0,
                unreadCount: Int(sqlite3_column_int(stmt, 10)),
                updatedAt: sqlite3_column_int64(stmt, 11),
                syncedSeq: sqlite3_column_int64(stmt, 12)
            ))
        }
        return items
    }

    // MARK: - Messages & Cursors

    public func upsertMessages(_ messages: [ChatMessage], serverProfileId: String) throws -> Int64 {
        guard !messages.isEmpty else { return 0 }
        let encoder = JSONEncoder()
        try execute("BEGIN IMMEDIATE;")
        var maxSeq: Int64 = 0
        do {
            let sql = """
            INSERT INTO messages (
                server_profile_id, conv_key, msg_id, seq, role, agent, model, text,
                steps_json, attachments_json, footer, ts, client_msg_id, anchor, segment
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(server_profile_id, conv_key, msg_id) DO UPDATE SET
                seq = MAX(messages.seq, excluded.seq),
                text = excluded.text,
                steps_json = COALESCE(excluded.steps_json, messages.steps_json),
                attachments_json = COALESCE(excluded.attachments_json, messages.attachments_json),
                footer = COALESCE(excluded.footer, messages.footer),
                anchor = COALESCE(excluded.anchor, messages.anchor),
                segment = excluded.segment,
                model = COALESCE(excluded.model, messages.model);
            """
            let stmt = try prepare(sql)
            defer { sqlite3_finalize(stmt) }
            var convMax: [String: Int64] = [:]
            for msg in messages {
                sqlite3_reset(stmt)
                sqlite3_clear_bindings(stmt)
                bindText(stmt, 1, serverProfileId)
                bindText(stmt, 2, msg.convKey)
                bindText(stmt, 3, msg.id)
                sqlite3_bind_int64(stmt, 4, msg.seq)
                bindText(stmt, 5, msg.role.rawValue)
                bindOptionalText(stmt, 6, msg.agent)
                bindOptionalText(stmt, 7, msg.model)
                bindText(stmt, 8, msg.text)
                let stepsJSON = msg.steps.isEmpty ? nil : (try? String(data: encoder.encode(msg.steps), encoding: .utf8))
                let attJSON = msg.attachments.isEmpty ? nil : (try? String(data: encoder.encode(msg.attachments), encoding: .utf8))
                bindOptionalText(stmt, 9, stepsJSON)
                bindOptionalText(stmt, 10, attJSON)
                bindOptionalText(stmt, 11, msg.footer)
                sqlite3_bind_int64(stmt, 12, msg.ts)
                bindOptionalText(stmt, 13, msg.clientMsgId)
                bindOptionalText(stmt, 14, msg.anchor)
                sqlite3_bind_int(stmt, 15, msg.segment == true ? 1 : 0)
                try stepDone(stmt)
                maxSeq = max(maxSeq, msg.seq)
                convMax[msg.convKey] = max(convMax[msg.convKey] ?? 0, msg.seq)
            }
            let cursorStmt = try prepare("""
                UPDATE conversations
                SET synced_seq = MAX(synced_seq, ?)
                WHERE server_profile_id = ? AND conv_key = ?;
            """)
            defer { sqlite3_finalize(cursorStmt) }
            for (convKey, seq) in convMax {
                sqlite3_reset(cursorStmt)
                sqlite3_clear_bindings(cursorStmt)
                sqlite3_bind_int64(cursorStmt, 1, seq)
                bindText(cursorStmt, 2, serverProfileId)
                bindText(cursorStmt, 3, convKey)
                try stepDone(cursorStmt)
            }
            try execute("COMMIT;")
            return maxSeq
        } catch {
            try? execute("ROLLBACK;")
            throw error
        }
    }

    public func listMessages(serverProfileId: String, convKey: String) throws -> [ChatMessage] {
        let sql = """
        SELECT msg_id, conv_key, seq, role, agent, model, text, steps_json, attachments_json, footer, ts, client_msg_id, anchor, segment
        FROM messages
        WHERE server_profile_id = ? AND conv_key = ?
        ORDER BY seq ASC, ts ASC;
        """
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, serverProfileId)
        bindText(stmt, 2, convKey)
        let decoder = JSONDecoder()
        var result: [ChatMessage] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let role = MessageRole(rawValue: readText(stmt, 3) ?? "assistant") ?? .assistant
            let steps: [String] = readText(stmt, 7).flatMap { $0.data(using: .utf8) }.flatMap { try? decoder.decode([String].self, from: $0) } ?? []
            let attachments: [AttachmentInfo] = readText(stmt, 8).flatMap { $0.data(using: .utf8) }.flatMap { try? decoder.decode([AttachmentInfo].self, from: $0) } ?? []
            result.append(ChatMessage(
                id: readText(stmt, 0) ?? "",
                convKey: readText(stmt, 1) ?? convKey,
                seq: sqlite3_column_int64(stmt, 2),
                role: role,
                agent: readText(stmt, 4),
                model: readText(stmt, 5),
                text: readText(stmt, 6) ?? "",
                steps: steps,
                attachments: attachments,
                footer: readText(stmt, 9),
                ts: sqlite3_column_int64(stmt, 10),
                clientMsgId: readText(stmt, 11),
                anchor: readText(stmt, 12),
                segment: sqlite3_column_type(stmt, 13) == SQLITE_NULL ? nil : sqlite3_column_int(stmt, 13) != 0
            ))
        }
        return result
    }

    public func truncateHistory(serverProfileId: String, convKey: String, from seq: Int64) throws {
        let stmt = try prepare("DELETE FROM messages WHERE server_profile_id = ? AND conv_key = ? AND seq >= ?;")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, serverProfileId)
        bindText(stmt, 2, convKey)
        sqlite3_bind_int64(stmt, 3, seq)
        try stepDone(stmt)
    }

    public func syncedSeq(serverProfileId: String, convKey: String) throws -> Int64 {
        let stmt = try prepare("SELECT COALESCE(MAX(seq), 0) FROM messages WHERE server_profile_id = ? AND conv_key = ?;")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, serverProfileId)
        bindText(stmt, 2, convKey)
        if sqlite3_step(stmt) == SQLITE_ROW {
            return sqlite3_column_int64(stmt, 0)
        }
        return 0
    }

    /// Full-text offline search across cached messages in SQLite (instant local results across all servers).
    public func searchMessages(query: String, serverProfileId: String? = nil, limit: Int = 25) throws -> [OfflineSearchHit] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let escaped = trimmed
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "%", with: "\\%")
            .replacingOccurrences(of: "_", with: "\\_")
        let pattern = "%\(escaped)%"
        let safeLimit = max(1, min(limit, 100))

        let sql = serverProfileId == nil
            ? """
              SELECT m.msg_id, m.server_profile_id, m.conv_key, COALESCE(c.title, m.conv_key), m.seq, m.role, m.text, m.ts
              FROM messages m
              LEFT JOIN conversations c ON c.server_profile_id = m.server_profile_id AND c.conv_key = m.conv_key
              WHERE m.text LIKE ? ESCAPE '\\'
              ORDER BY m.ts DESC
              LIMIT ?;
              """
            : """
              SELECT m.msg_id, m.server_profile_id, m.conv_key, COALESCE(c.title, m.conv_key), m.seq, m.role, m.text, m.ts
              FROM messages m
              LEFT JOIN conversations c ON c.server_profile_id = m.server_profile_id AND c.conv_key = m.conv_key
              WHERE m.server_profile_id = ? AND m.text LIKE ? ESCAPE '\\'
              ORDER BY m.ts DESC
              LIMIT ?;
              """
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        if let serverProfileId {
            bindText(stmt, 1, serverProfileId)
            bindText(stmt, 2, pattern)
            sqlite3_bind_int(stmt, 3, Int32(safeLimit))
        } else {
            bindText(stmt, 1, pattern)
            sqlite3_bind_int(stmt, 2, Int32(safeLimit))
        }

        var hits: [OfflineSearchHit] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let fullText = readText(stmt, 6) ?? ""
            let snippet = Self.extractSnippet(from: fullText, matching: trimmed)
            hits.append(OfflineSearchHit(
                msgId: readText(stmt, 0) ?? "",
                serverProfileId: readText(stmt, 1) ?? "",
                convKey: readText(stmt, 2) ?? "",
                convTitle: readText(stmt, 3) ?? "",
                seq: sqlite3_column_int64(stmt, 4),
                role: MessageRole(rawValue: readText(stmt, 5) ?? "assistant") ?? .assistant,
                snippet: snippet,
                ts: sqlite3_column_int64(stmt, 7)
            ))
        }
        return hits
    }

    private static func extractSnippet(from text: String, matching query: String) -> String {
        let singleLine = text.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let range = singleLine.range(of: query, options: .caseInsensitive) else {
            return String(singleLine.prefix(120))
        }
        let start = singleLine.index(range.lowerBound, offsetBy: -32, limitedBy: singleLine.startIndex) ?? singleLine.startIndex
        let end = singleLine.index(range.upperBound, offsetBy: 64, limitedBy: singleLine.endIndex) ?? singleLine.endIndex
        let prefix = start > singleLine.startIndex ? "…" : ""
        let suffix = end < singleLine.endIndex ? "…" : ""
        return prefix + String(singleLine[start..<end]) + suffix
    }

    // MARK: - Outbox (Unified Private / Group / Attachment Idempotent Queue)

    public func enqueueOutbox(_ entry: OutboxEntry) throws {
        let encoder = JSONEncoder()
        let sql = """
        INSERT OR IGNORE INTO outbox (
            client_msg_id, kind, server_profile_id, conv_key, text, topic_id,
            target_bot_ids_json, uploads_json, local_file_paths_json, attachments_json, reply_to_id, quote_text,
            owner_user_id, created_at, attempts, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, entry.clientMsgId)
        bindText(stmt, 2, entry.kind.rawValue)
        bindText(stmt, 3, entry.serverProfileId)
        bindText(stmt, 4, entry.convKey)
        bindText(stmt, 5, entry.text)
        bindOptionalText(stmt, 6, entry.topicId)
        let botsJSON = entry.targetBotIds.isEmpty ? nil : (try? String(data: encoder.encode(entry.targetBotIds), encoding: .utf8))
        let uploadsJSON = entry.uploadIds.isEmpty ? nil : (try? String(data: encoder.encode(entry.uploadIds), encoding: .utf8))
        let pathsJSON = entry.localFilePaths.isEmpty ? nil : (try? String(data: encoder.encode(entry.localFilePaths), encoding: .utf8))
        let attachmentsJSON = entry.attachments.isEmpty ? nil : (try? String(data: encoder.encode(entry.attachments), encoding: .utf8))
        bindOptionalText(stmt, 7, botsJSON)
        bindOptionalText(stmt, 8, uploadsJSON)
        bindOptionalText(stmt, 9, pathsJSON)
        bindOptionalText(stmt, 10, attachmentsJSON)
        bindOptionalText(stmt, 11, entry.replyToId)
        bindOptionalText(stmt, 12, entry.quoteText)
        bindOptionalText(stmt, 13, entry.ownerUserId)
        sqlite3_bind_int64(stmt, 14, entry.createdAt)
        sqlite3_bind_int(stmt, 15, Int32(entry.attempts))
        bindOptionalText(stmt, 16, entry.lastError)
        try stepDone(stmt)
    }

    public func pendingOutbox(serverProfileId: String? = nil) throws -> [OutboxEntry] {
        let sql = serverProfileId == nil
            ? """
              SELECT client_msg_id, kind, server_profile_id, conv_key, text, topic_id,
                     target_bot_ids_json, uploads_json, local_file_paths_json, attachments_json, reply_to_id, quote_text,
                     owner_user_id, created_at, attempts, last_error
              FROM outbox ORDER BY created_at ASC;
              """
            : """
              SELECT client_msg_id, kind, server_profile_id, conv_key, text, topic_id,
                     target_bot_ids_json, uploads_json, local_file_paths_json, attachments_json, reply_to_id, quote_text,
                     owner_user_id, created_at, attempts, last_error
              FROM outbox WHERE server_profile_id = ? ORDER BY created_at ASC;
              """
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        if let serverProfileId {
            bindText(stmt, 1, serverProfileId)
        }
        let decoder = JSONDecoder()
        var rows: [OutboxEntry] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            let kind = OutboxKind(rawValue: readText(stmt, 1) ?? "conv") ?? .conv
            let bots = readText(stmt, 6).flatMap { $0.data(using: .utf8) }.flatMap { try? decoder.decode([String].self, from: $0) } ?? []
            let uploads = readText(stmt, 7).flatMap { $0.data(using: .utf8) }.flatMap { try? decoder.decode([String].self, from: $0) } ?? []
            let localPaths = readText(stmt, 8).flatMap { $0.data(using: .utf8) }.flatMap { try? decoder.decode([String].self, from: $0) } ?? []
            let attachments = readText(stmt, 9).flatMap { $0.data(using: .utf8) }.flatMap { try? decoder.decode([OutboxAttachment].self, from: $0) } ?? []
            rows.append(OutboxEntry(
                clientMsgId: readText(stmt, 0) ?? "",
                kind: kind,
                serverProfileId: readText(stmt, 2) ?? "",
                convKey: readText(stmt, 3) ?? "",
                text: readText(stmt, 4) ?? "",
                topicId: readText(stmt, 5),
                targetBotIds: bots,
                uploadIds: uploads,
                localFilePaths: localPaths,
                attachments: attachments,
                replyToId: readText(stmt, 10),
                quoteText: readText(stmt, 11),
                ownerUserId: readText(stmt, 12),
                createdAt: sqlite3_column_int64(stmt, 13),
                attempts: Int(sqlite3_column_int(stmt, 14)),
                lastError: readText(stmt, 15)
            ))
        }
        return rows
    }

    public func updateOutboxAttachments(clientMsgId: String, uploadIds: [String], attachments: [OutboxAttachment]) throws {
        let encoder = JSONEncoder()
        let uploadsJSON = uploadIds.isEmpty ? nil : (try? String(data: encoder.encode(uploadIds), encoding: .utf8))
        let attJSON = attachments.isEmpty ? nil : (try? String(data: encoder.encode(attachments), encoding: .utf8))
        let stmt = try prepare("UPDATE outbox SET uploads_json = ?, attachments_json = ? WHERE client_msg_id = ?;")
        defer { sqlite3_finalize(stmt) }
        bindOptionalText(stmt, 1, uploadsJSON)
        bindOptionalText(stmt, 2, attJSON)
        bindText(stmt, 3, clientMsgId)
        try stepDone(stmt)
    }

    /// Re-arms an expired outbox item with a fresh `clientMsgId` and timestamp after explicit user confirmation.
    public func rearmExpiredOutbox(oldClientMsgId: String, newClientMsgId: String) throws {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let stmt = try prepare("UPDATE outbox SET client_msg_id = ?, created_at = ?, attempts = 0, last_error = NULL WHERE client_msg_id = ?;")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, newClientMsgId)
        sqlite3_bind_int64(stmt, 2, nowMs)
        bindText(stmt, 3, oldClientMsgId)
        try stepDone(stmt)
    }

    public func markOutboxAttempt(clientMsgId: String, error: String?) throws {
        let stmt = try prepare("UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE client_msg_id = ?;")
        defer { sqlite3_finalize(stmt) }
        bindOptionalText(stmt, 1, error)
        bindText(stmt, 2, clientMsgId)
        try stepDone(stmt)
    }

    public func removeOutbox(clientMsgId: String) throws {
        let stmt = try prepare("DELETE FROM outbox WHERE client_msg_id = ?;")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, clientMsgId)
        try stepDone(stmt)
    }

    /// Reassigns pending outbox entries (and rewrites staged local file paths inside both
    /// `local_file_paths_json` and `attachments_json`) when merging a duplicate server profile.
    public func migrateOutbox(
        fromServerProfileId oldId: String,
        toServerProfileId newId: String,
        pathRewrites: [String: String] = [:]
    ) throws {
        guard oldId != newId else { return }
        try execute("BEGIN IMMEDIATE;")
        do {
            try migrateOutboxInTransaction(fromServerProfileId: oldId, toServerProfileId: newId, pathRewrites: pathRewrites)
            try execute("COMMIT;")
        } catch {
            try? execute("ROLLBACK;")
            throw error
        }
    }

    /// Atomically commits a duplicate-profile merge in a single SQLite transaction:
    /// upserts `canonicalProfile`, migrates `duplicateProfileId`'s outbox rows with rewritten
    /// attachment paths, and deletes `duplicateProfileId`'s stale cache rows & profile record.
    public func commitProfileMerge(
        canonicalProfile: ServerProfile,
        duplicateProfileId: String,
        pathRewrites: [String: String],
        requireAllLocalPathsRewritten: Bool = false
    ) throws {
        guard canonicalProfile.id != duplicateProfileId else { return }
        let profileData = try JSONEncoder().encode(canonicalProfile)
        guard let profileJSON = String(data: profileData, encoding: .utf8) else {
            throw LoftDatabaseError.executeFailed("无法序列化服务器配置")
        }
        try execute("BEGIN IMMEDIATE;")
        do {
            let upsertSQL = """
            INSERT INTO server_profiles (id, server_id, payload_json, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                server_id = excluded.server_id,
                payload_json = excluded.payload_json,
                updated_at = excluded.updated_at;
            """
            let upsertStmt = try prepare(upsertSQL)
            defer { sqlite3_finalize(upsertStmt) }
            bindText(upsertStmt, 1, canonicalProfile.id)
            bindOptionalText(upsertStmt, 2, canonicalProfile.serverId)
            bindText(upsertStmt, 3, profileJSON)
            sqlite3_bind_int64(upsertStmt, 4, Int64(canonicalProfile.updatedAt.timeIntervalSince1970 * 1000))
            try stepDone(upsertStmt)

            try migrateOutboxInTransaction(
                fromServerProfileId: duplicateProfileId,
                toServerProfileId: canonicalProfile.id,
                pathRewrites: pathRewrites,
                requireAllLocalPathsRewritten: requireAllLocalPathsRewritten
            )

            for sql in [
                "DELETE FROM messages WHERE server_profile_id = ?;",
                "DELETE FROM conversations WHERE server_profile_id = ?;",
                "DELETE FROM server_profiles WHERE id = ?;"
            ] {
                let stmt = try prepare(sql)
                defer { sqlite3_finalize(stmt) }
                bindText(stmt, 1, duplicateProfileId)
                try stepDone(stmt)
            }
            try execute("COMMIT;")
        } catch {
            try? execute("ROLLBACK;")
            throw error
        }
    }

    private func migrateOutboxInTransaction(
        fromServerProfileId oldId: String,
        toServerProfileId newId: String,
        pathRewrites: [String: String],
        requireAllLocalPathsRewritten: Bool = false
    ) throws {
        let entries = try pendingOutbox(serverProfileId: oldId)
        guard !entries.isEmpty else { return }
        let encoder = JSONEncoder()
        let updateSQL = """
        UPDATE outbox
        SET server_profile_id = ?, local_file_paths_json = ?, attachments_json = ?
        WHERE client_msg_id = ?;
        """
        let stmt = try prepare(updateSQL)
        defer { sqlite3_finalize(stmt) }
        for entry in entries {
            if requireAllLocalPathsRewritten {
                for localPath in entry.allLocalFilePaths where pathRewrites[localPath] == nil {
                    throw LoftDatabaseError.executeFailed("待发消息附件尚未完成迁移：\(localPath)")
                }
            }
            let rewrittenPaths = entry.localFilePaths.map { pathRewrites[$0] ?? $0 }
            let rewrittenAttachments = entry.attachments.map { att -> OutboxAttachment in
                var copy = att
                if let oldPath = copy.localPath, let newPath = pathRewrites[oldPath] {
                    copy.localPath = newPath
                }
                return copy
            }
            let pathsJSON = rewrittenPaths.isEmpty ? nil : (try? String(data: encoder.encode(rewrittenPaths), encoding: .utf8))
            let attJSON = rewrittenAttachments.isEmpty ? nil : (try? String(data: encoder.encode(rewrittenAttachments), encoding: .utf8))
            sqlite3_reset(stmt)
            sqlite3_clear_bindings(stmt)
            bindText(stmt, 1, newId)
            bindOptionalText(stmt, 2, pathsJSON)
            bindOptionalText(stmt, 3, attJSON)
            bindText(stmt, 4, entry.clientMsgId)
            try stepDone(stmt)
        }
    }

    // MARK: - SQLite Helpers

    private func execute(_ sql: String) throws {
        try Self.executeRaw(sql, on: db)
    }

    private static func executeRaw(_ sql: String, on handle: OpaquePointer) throws {
        var errMsg: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(handle, sql, nil, nil, &errMsg) != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "unknown"
            if let errMsg { sqlite3_free(errMsg) }
            throw LoftDatabaseError.executeFailed(msg)
        }
    }

    private func prepare(_ sql: String) throws -> OpaquePointer {
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) != SQLITE_OK {
            let msg = String(cString: sqlite3_errmsg(db))
            throw LoftDatabaseError.prepareFailed(msg)
        }
        return stmt!
    }

    private func stepDone(_ stmt: OpaquePointer) throws {
        let code = sqlite3_step(stmt)
        if code != SQLITE_DONE {
            let msg = String(cString: sqlite3_errmsg(db))
            throw LoftDatabaseError.executeFailed(msg)
        }
    }

    private func bindText(_ stmt: OpaquePointer, _ index: Int32, _ value: String) {
        sqlite3_bind_text(stmt, index, value, -1, SQLITE_TRANSIENT_DESTRUCTOR)
    }

    private func bindOptionalText(_ stmt: OpaquePointer, _ index: Int32, _ value: String?) {
        if let value {
            bindText(stmt, index, value)
        } else {
            sqlite3_bind_null(stmt, index)
        }
    }

    private func readText(_ stmt: OpaquePointer, _ index: Int32) -> String? {
        guard let cstr = sqlite3_column_text(stmt, index) else { return nil }
        return String(cString: cstr)
    }
}
