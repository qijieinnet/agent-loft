import Foundation
import LoftKit

struct ToolEditorTarget: Identifiable {
    enum Kind { case skill, mcp, variables, sharing, detail, machine }
    let kind: Kind
    var item: SettingValue = .null
    var id: String { "\(kind):\(kind == .machine ? item.agentName : item.agentID)" }
}

struct ToolField: Identifiable, Equatable {
    let id = UUID()
    var name: String
    var value: String
    var secret: Bool
    var required: Bool
    var hosts: String
    var set: Bool
    var clear = false
    var approve = false
    let original: String
    let description: String
    var guarded = false
    var pending: [String] = []
    var allowed: [String] = []

    init(_ data: SettingValue = .null, skill: Bool = false, current: SettingValue? = nil, destinations: SettingValue = .null) {
        name = data.agentName
        secret = data["secret"].bool == true
        required = data["required"].bool == true
        hosts = data["hosts"].agentStrings.joined(separator: ", ")
        description = data["description"].string ?? ""
        let stored = current ?? data
        set = stored["set"].bool == true
        guarded = stored["guarded"].bool == true
        pending = destinations["pending"].agentStrings
        allowed = destinations["allowed"].agentStrings
        value = skill ? description : secret || guarded ? "" : stored["value"].string ?? ""
        original = value
    }

    static func variableName(_ raw: String) -> String {
        raw.uppercased().replacing(/[^A-Z0-9_]/, with: "_")
    }

    func definition(skill: Bool) -> SettingValue {
        var item: AgentFields = ["name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)), "secret": .bool(secret)]
        if skill {
            item["description"] = .string(value.trimmingCharacters(in: .whitespacesAndNewlines))
            item["required"] = .bool(required)
            if secret && !hosts.isEmpty {
                item["hosts"] = .agentList(hosts.split { ",，、".contains($0) || $0.isWhitespace }.map(String.init))
            }
        } else { item["value"] = .string(value) }
        return .object(item)
    }

    var change: SettingValue? {
        if clear { return .null }
        guard value != original else { return nil }
        return value.isEmpty ? .null : .string(value)
    }
}

struct ToolDraft: Equatable {
    static let template = """
    ## 什么时候用

    （用户要做什么的时候用这个技能）

    ## 怎么做

    1. 第一步……
    2. 调接口的例子：`curl -H "Authorization: Bearer $MY_API_KEY" https://example.com/api`

    ## 注意

    - 不要把密钥打印出来
    """
    var fields: AgentFields
    var pairs: [ToolField] = []
    var environment: [ToolField] = []
    var process: Bool { fields["type"] == .string("stdio") }
    var shared: Bool { fields["shared"] == .bool(true) }
    var oauthEnabled: Bool { !process && fields["oauthEnabled"] == .bool(true) }

    init(kind: ToolEditorTarget.Kind, item: SettingValue, list: SettingValue) {
        fields = item.object
        switch kind {
        case .mcp:
            if item == .null { fields["type"] = .string(list["stdio"].bool == true ? "stdio" : "http") }
            fields["arguments"] = .string(item["args"].agentStrings.joined(separator: "\n"))
            let oauth = item["oauth"]
            fields["oauthEnabled"] = .bool(oauth["enabled"].bool == true)
            fields["oauthClientId"] = .string(oauth["clientId"].string ?? "")
            fields["oauthClientSecret"] = .string("")
            fields["oauthClearSecret"] = .bool(false)
            fields["oauthHasSecret"] = .bool(oauth["hasClientSecret"].bool == true)
            fields["oauthScope"] = .string(oauth["scope"].string ?? "")
            if item["mine"].bool == false {
                pairs = item[process ? "env" : "headers"].array.filter { $0["secret"].bool == true }.map { ToolField($0) }
            } else {
                environment = item["env"].array.map { ToolField($0) }
                pairs = item["headers"].array.map { ToolField($0) }
            }
        case .skill:
            if item == .null { fields["body"] = .string(Self.template) }
            pairs = item["vars"].array.map { ToolField($0, skill: true) }
        case .variables:
            pairs = item["vars"].array.map { field in
                ToolField(field, current: list["vars"][field.agentName], destinations: item["hosts"][field.agentName])
            }
        case .detail, .sharing, .machine: break
        }
    }

    func credentials(skillID: String?) throws -> AgentFields {
        var changes: AgentFields = [:]
        var approvals: [String] = []
        for pair in pairs {
            if let change = pair.change {
                guard pair.clear || pair.value.utf16.count <= 4000 else { throw LoftAPIError.conflict("\(pair.name) 的值最多 4000 个字符") }
                changes[pair.name] = change
            }
            if pair.approve && !pair.clear { approvals.append(pair.name) }
        }
        guard !changes.isEmpty || !approvals.isEmpty else { return [:] }
        var payload: AgentFields = ["values": .object(changes)]
        if let skillID {
            payload["skill"] = .string(skillID)
            payload["approve"] = .agentList(approvals)
        }
        return payload
    }

    func visibility() throws -> AgentFields {
        let scope = fields["visibility"] ?? .string("private")
        let recipients = scope == .string("users") ? fields["sharedWith"] ?? .array([]) : .array([])
        guard scope != .string("users") || !recipients.array.isEmpty else { throw LoftAPIError.conflict("指定用户时请至少勾选一人") }
        return ["visibility": scope, "sharedWith": recipients]
    }

    func definition(skill: Bool, creating: Bool) throws -> AgentFields {
        var payload: AgentFields = [:]
        if creating {
            let name = (fields["name"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if skill && name.wholeMatch(of: /[a-z0-9][a-z0-9-]{0,47}/) == nil {
                throw LoftAPIError.conflict("技能名需以字母或数字开头，只能用小写字母、数字和 -，最多 48 个字符")
            }
            if !skill && name.wholeMatch(of: /[a-z0-9][a-z0-9_-]{0,31}/) == nil {
                throw LoftAPIError.conflict("MCP 名需以字母或数字开头，只能用小写字母、数字、- 和 _，最多 32 个字符")
            }
            payload["name"] = .string(name)
        }
        let description = (fields["description"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let limit = skill ? 1024 : 500
        guard description.utf16.count <= limit else { throw LoftAPIError.conflict("说明最多 \(limit) 个字符") }
        if skill {
            guard !description.isEmpty else { throw LoftAPIError.conflict("请写一句说明，方便智能体判断何时使用这个技能") }
            let body = fields["body"]?.string ?? ""
            guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw LoftAPIError.conflict("技能正文不能为空") }
            payload["body"] = .string(body)
            for (key, value) in try visibility() { payload[key] = value }
        } else {
            if creating { payload["type"] = fields["type"] }
            payload["ask"] = fields["ask"] ?? .bool(false)
            payload["shared"] = .bool(shared)
            if process {
                let command = (fields["command"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !command.isEmpty else { throw LoftAPIError.conflict("请填写启动命令") }
                payload["command"] = .string(command)
                let args = (fields["arguments"]?.string ?? "").split(whereSeparator: \.isNewline)
                    .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                payload["args"] = .agentList(args)
            } else {
                let raw = (fields["url"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard let address = URL(string: raw), ["http", "https"].contains(address.scheme?.lowercased() ?? ""),
                      address.host?.isEmpty == false else { throw LoftAPIError.conflict("请填写完整的 http:// 或 https:// 地址") }
                payload["url"] = .string(raw)
                if oauthEnabled {
                    var oauthPayload: AgentFields = [
                        "enabled": .bool(true),
                        "clientId": .string((fields["oauthClientId"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)),
                        "scope": .string((fields["oauthScope"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)),
                    ]
                    if fields["oauthClearSecret"] == .bool(true) {
                        oauthPayload["clientSecret"] = .null
                    } else if let secret = fields["oauthClientSecret"]?.string, !secret.isEmpty {
                        oauthPayload["clientSecret"] = .string(secret)
                    }
                    payload["oauth"] = .object(oauthPayload)
                } else {
                    payload["oauth"] = .object(["enabled": .bool(false)])
                }
            }
        }
        payload["description"] = .string(description)
        var names = Set<String>()
        var rows: [SettingValue] = []
        for pair in (!skill && process ? environment : pairs) {
            let row = pair.definition(skill: skill)
            let name = row.agentName
            if name.isEmpty && pair.value.isEmpty && pair.hosts.isEmpty { continue }
            guard names.insert(name).inserted else { throw LoftAPIError.conflict("「\(name)」重复了") }
            if skill && name.wholeMatch(of: /[A-Z][A-Z0-9_]{1,63}/) == nil {
                throw LoftAPIError.conflict("变量名要以大写字母开头，限大写字母、数字及 _，2～64 个字符")
            }
            if !skill && name.wholeMatch(of: /[A-Za-z_][A-Za-z0-9_-]{0,63}/) == nil {
                throw LoftAPIError.conflict("请求头或环境变量名要以字母或 _ 开头，限字母、数字、- 和 _，最多 64 个字符")
            }
            if skill && pair.value.utf16.count > 200 { throw LoftAPIError.conflict("变量 \(name) 的说明最多 200 个字符") }
            rows.append(row)
        }
        payload[skill ? "vars" : process ? "env" : "headers"] = .array(rows)
        return payload
    }
}

extension SettingValue {
    var skillVisibility: String {
        switch self["visibility"].string {
        case "all": "所有人可见"
        case "users": "共享给指定用户"
        default: "仅自己可见"
        }
    }

    func skillAttention(_ values: SettingValue) -> String? {
        var missing = 0, pending = false
        for field in self["vars"].array {
            if field["required"].bool == true && values[field.agentName]["set"].bool != true { missing += 1 }
            if !self["hosts"][field.agentName]["pending"].array.isEmpty { pending = true }
        }
        if missing > 0 { return "\(missing) 个必填变量未填写" }
        return pending ? "确认密钥的发送地址" : nil
    }
}
