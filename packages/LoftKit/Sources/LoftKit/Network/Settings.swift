import Foundation

/// Config keys are extension-defined. Keep untouched values typed when patching a section.
public enum SettingValue: Codable, Sendable, Equatable {
    case null, bool(Bool), number(Double), string(String), array([SettingValue]), object([String: SettingValue])

    public init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if box.decodeNil() { self = .null }
        else if let flag = try? box.decode(Bool.self) { self = .bool(flag) }
        else if let n = try? box.decode(Double.self) { self = .number(n) }
        else if let s = try? box.decode(String.self) { self = .string(s) }
        else if let items = try? box.decode([SettingValue].self) { self = .array(items) }
        else { self = .object(try box.decode([String: SettingValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var box = encoder.singleValueContainer()
        switch self {
        case .null: try box.encodeNil()
        case .bool(let value): try box.encode(value)
        case .number(let value): try box.encode(value)
        case .string(let value): try box.encode(value)
        case .array(let value): try box.encode(value)
        case .object(let value): try box.encode(value)
        }
    }

    public subscript(_ key: String) -> SettingValue { object[key] ?? .null }
    public var bool: Bool? { if case .bool(let v) = self { return v }; return nil }
    public var double: Double? { if case .number(let v) = self { return v }; return nil }
    public var int: Int? { double.flatMap(Int.init(exactly:)) }
    public var string: String? { if case .string(let v) = self { return v }; return nil }
    public var array: [SettingValue] { if case .array(let v) = self { return v }; return [] }
    public var object: [String: SettingValue] { if case .object(let v) = self { return v }; return [:] }
}

extension LoftAPIClient {
    @discardableResult
    public func settings(_ segments: [String], method: String = "GET", body: [String: SettingValue]? = nil,
                         query: [URLQueryItem] = []) async throws -> SettingValue {
        let path = ["api"] + segments
        if let body {
            return try await sendJSON(segments: path, query: query, method: method, body: body, authenticated: true)
        }
        return try await sendJSON(segments: path, query: query, method: method, authenticated: true)
    }
}
