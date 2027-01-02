import CoreFoundation
import Foundation

/// Exact 1:1 Swift port of Electron's `desktop/src/apple-tools.js` (33 tools + `apple_status`).
/// Converts MCP JSON-RPC `tools/list` schemas and `tools/call` arguments into `Agent Loft Bridge` CLI flags.
enum AppleMcpTools {
    enum ArgError: Error, LocalizedError, Equatable {
        case unknownTool(String)
        case invalidInput(String)

        var errorDescription: String? {
            switch self {
            case .unknownTool(let name): return "没有这个工具：\(name)"
            case .invalidInput(let msg): return msg
            }
        }
    }

    enum PropKind: Sendable {
        case string(enumValues: [String]? = nil)
        case bool
        case int(min: Int = 1, max: Int? = 1000)
        case stringArray(maxItems: Int = 200)
        case labeledArray(maxItems: Int = 50)
    }

    enum FlagMapping: Sendable {
        case automatic          // `--key-with-dashes`
        case custom(String)     // e.g. `--body`
        case subcommandOnly     // omitted from CLI flags
    }

    struct PropDef: Sendable {
        let name: String
        let kind: PropKind
        let description: String
        let flag: FlagMapping

        init(_ name: String, _ kind: PropKind, _ description: String, flag: FlagMapping = .automatic) {
            self.name = name
            self.kind = kind
            self.description = description
            self.flag = flag
        }

        func jsonSchema() -> [String: Any] {
            switch kind {
            case .string(let enumValues):
                var d: [String: Any] = ["type": "string", "description": description]
                if let enumValues { d["enum"] = enumValues }
                return d
            case .bool:
                return ["type": "boolean", "description": description]
            case .int(let min, let max):
                var d: [String: Any] = ["type": "integer", "minimum": min, "description": description]
                if let max { d["maximum"] = max }
                return d
            case .stringArray(let maxItems):
                return [
                    "type": "array",
                    "items": ["type": "string"],
                    "maxItems": maxItems,
                    "description": description
                ]
            case .labeledArray(let maxItems):
                return [
                    "type": "array",
                    "maxItems": maxItems,
                    "items": [
                        "type": "object",
                        "properties": [
                            "label": ["type": "string", "description": "mobile / home / work / other / iphone / main，或自定义"],
                            "value": ["type": "string"]
                        ],
                        "required": ["value"],
                        "additionalProperties": false
                    ],
                    "description": "\(description)。修改时传的列表会整个替换原来的"
                ]
            }
        }
    }

    struct Annotations: Sendable {
        let readOnly: Bool
        let destructive: Bool
        let idempotent: Bool?
        let openWorld: Bool

        static let read = Annotations(readOnly: true, destructive: false, idempotent: true, openWorld: false)
        static let write = Annotations(readOnly: false, destructive: false, idempotent: nil, openWorld: false)
        static let writeIdempotent = Annotations(readOnly: false, destructive: false, idempotent: true, openWorld: false)
        static let writeNonIdempotent = Annotations(readOnly: false, destructive: false, idempotent: false, openWorld: false)
        static let destructive = Annotations(readOnly: false, destructive: true, idempotent: nil, openWorld: false)

        func jsonObject(title: String) -> [String: Any] {
            var d: [String: Any] = [
                "title": title,
                "readOnlyHint": readOnly,
                "destructiveHint": destructive,
                "openWorldHint": openWorld
            ]
            if let idempotent { d["idempotentHint"] = idempotent }
            return d
        }
    }

    struct ToolDef: Sendable {
        let name: String
        let title: String
        let description: String
        let baseCommand: [String]
        let dynamicCommand: (@Sendable ([String: Any]) -> [String])?
        let props: [PropDef]
        let required: [String]
        let annotations: Annotations
        let timeoutMs: Int
        let returnsImages: Bool

        init(
            name: String,
            title: String,
            description: String,
            cmd: [String],
            props: [PropDef] = [],
            required: [String] = [],
            annotations: Annotations,
            timeoutMs: Int = 60_000,
            returnsImages: Bool = false
        ) {
            self.name = name
            self.title = title
            self.description = description
            self.baseCommand = cmd
            self.dynamicCommand = nil
            self.props = props
            self.required = required
            self.annotations = annotations
            self.timeoutMs = timeoutMs
            self.returnsImages = returnsImages
        }

        init(
            name: String,
            title: String,
            description: String,
            dynamicCmd: @escaping @Sendable ([String: Any]) -> [String],
            props: [PropDef] = [],
            required: [String] = [],
            annotations: Annotations,
            timeoutMs: Int = 60_000,
            returnsImages: Bool = false
        ) {
            self.name = name
            self.title = title
            self.description = description
            self.baseCommand = []
            self.dynamicCommand = dynamicCmd
            self.props = props
            self.required = required
            self.annotations = annotations
            self.timeoutMs = timeoutMs
            self.returnsImages = returnsImages
        }
    }

    struct ResolvedCall: Equatable, Sendable {
        let args: [String]
        let timeoutMs: Int
        let returnsImages: Bool
    }

    private static let dateHint = "本地时间：YYYY-MM-DD、'YYYY-MM-DD HH:mm'、ISO8601，或 today / tomorrow / yesterday / now"
    private static let confirmHint = "默认会在 Mac 上弹窗等用户点「允许」（2 分钟没人点就拒绝）；用户拒绝时什么都不会改，不要重试。"

    private static func idProp(_ what: String) -> PropDef {
        PropDef("id", .string(), "\(what)的 id（从列表 / 搜索结果里拿，不要猜）")
    }

    private static let occurrenceProps: [PropDef] = [
        PropDef("occurrence", .string(), "重复事件：要改 / 删的那一次的开始时间（list 结果里的 start）"),
        PropDef("span", .string(enumValues: ["this", "future"]), "重复事件的范围：this 只这一次（要配合 occurrence），future 这次及以后；只给 future 不给 occurrence 是整个系列")
    ]

    private static let eventFieldProps: [PropDef] = [
        PropDef("title", .string(), "标题"),
        PropDef("start", .string(), "开始时间，\(dateHint)。只给日期就是全天事件"),
        PropDef("end", .string(), "结束时间"),
        PropDef("duration", .int(), "时长（分钟），和 end 二选一；都不给默认 1 小时"),
        PropDef("all_day", .bool, "是否全天"),
        PropDef("calendar", .string(), "日历名称或 id"),
        PropDef("location", .string(), "地点（修改时传空字符串清空）"),
        PropDef("notes", .string(), "备注（修改时传空字符串清空）"),
        PropDef("url", .string(), "链接（修改时传空字符串清空）"),
        PropDef("alarm", .string(), "提前几分钟提醒，多个用逗号分隔，例如 15 或 10,60；修改时 none 清除")
    ]

    private static let reminderFieldProps: [PropDef] = [
        PropDef("title", .string(), "标题"),
        PropDef("list", .string(), "提醒事项列表名称或 id"),
        PropDef("due", .string(), "截止时间，\(dateHint)。带时刻的会到点通知；修改时 none 清除"),
        PropDef("notes", .string(), "备注（修改时传空字符串清空）"),
        PropDef("priority", .string(enumValues: ["none", "low", "medium", "high"]), "优先级"),
        PropDef("url", .string(), "链接（修改时传空字符串清空）")
    ]

    private static let contactFieldProps: [PropDef] = [
        PropDef("given_name", .string(), "名"),
        PropDef("family_name", .string(), "姓"),
        PropDef("nickname", .string(), "昵称"),
        PropDef("organization", .string(), "公司"),
        PropDef("job_title", .string(), "职位"),
        PropDef("birthday", .string(), "生日：YYYY-MM-DD 或 MM-DD，修改时 none 清除"),
        PropDef("phones", .labeledArray(), "电话"),
        PropDef("emails", .labeledArray(), "邮箱"),
        PropDef("urls", .labeledArray(), "网址")
    ]

    static let all: [ToolDef] = [
        ToolDef(
            name: "apple_status",
            title: "权限状态",
            description: "查看 Agent Loft Bridge 对日历、提醒事项、备忘录、通讯录、照片、邮件的授权情况，哪些应用开着（enabled），以及删改前是否要在 Mac 上确认。calendars / reminders / contacts / photos 应该是 fullAccess（limited 是只给了一部分），notes / mail 应该是 granted（App 没运行时是 unknown，不代表有问题）。不对的话请用户打开 Agent Loft 桌面端 → 设置 → 苹果应用 处理。",
            cmd: ["status"],
            annotations: .read
        ),

        // MARK: - 日历
        ToolDef(
            name: "calendar_list_calendars",
            title: "列出日历",
            description: "列出所有日历（writable=false 的是只读的，比如节假日、生日）。",
            cmd: ["calendars"],
            annotations: .read
        ),
        ToolDef(
            name: "calendar_list_events",
            title: "查日程",
            description: "按时间范围查日历事件，默认今天起 7 天。只写日期的 to 包含那一天。",
            cmd: ["events", "list"],
            props: [
                PropDef("from", .string(), "开始，\(dateHint)"),
                PropDef("to", .string(), "结束（只写日期时包含当天）"),
                PropDef("calendar", .string(), "只看这些日历，名称或 id，多个用逗号分隔"),
                PropDef("query", .string(), "按标题、地点、备注搜索"),
                PropDef("limit", .int(), "最多返回几条")
            ],
            annotations: .read
        ),
        ToolDef(
            name: "calendar_add_event",
            title: "新建日程",
            description: "新建一个日历事件。不给 calendar 就放默认日历。",
            cmd: ["events", "add"],
            props: eventFieldProps,
            required: ["title", "start"],
            annotations: .write
        ),
        ToolDef(
            name: "calendar_update_event",
            title: "修改日程",
            description: "修改日历事件，只改传了的字段；只改 start 会保留原来的时长。重复事件必须给 occurrence 或 span。\(confirmHint)",
            cmd: ["events", "update"],
            props: [idProp("事件")] + occurrenceProps + eventFieldProps,
            required: ["id"],
            annotations: .destructive,
            timeoutMs: 180_000
        ),
        ToolDef(
            name: "calendar_delete_event",
            title: "删除日程",
            description: "删除日历事件，删了不能恢复。重复事件必须给 occurrence 或 span。\(confirmHint)",
            cmd: ["events", "delete"],
            props: [idProp("事件")] + occurrenceProps,
            required: ["id"],
            annotations: .destructive,
            timeoutMs: 180_000
        ),

        // MARK: - 提醒事项
        ToolDef(
            name: "reminders_list_lists",
            title: "列出提醒列表",
            description: "列出所有提醒事项列表。",
            cmd: ["reminders", "lists"],
            annotations: .read
        ),
        ToolDef(
            name: "reminders_list",
            title: "查提醒事项",
            description: "查提醒事项，默认所有未完成的，按截止时间排序。",
            cmd: ["reminders", "list"],
            props: [
                PropDef("list", .string(), "只看这些列表，名称或 id，多个用逗号分隔"),
                PropDef("status", .string(enumValues: ["incomplete", "completed", "all"]), "看哪些"),
                PropDef("query", .string(), "按标题、备注搜索"),
                PropDef("due_before", .string(), "截止时间早于（只写日期时包含当天），例如 today 查今天及逾期的"),
                PropDef("due_after", .string(), "截止时间不早于"),
                PropDef("limit", .int(), "最多返回几条")
            ],
            annotations: .read
        ),
        ToolDef(
            name: "reminders_add",
            title: "新建提醒",
            description: "新建一条提醒事项。不给 list 就放默认列表。",
            cmd: ["reminders", "add"],
            props: reminderFieldProps,
            required: ["title"],
            annotations: .write
        ),
        ToolDef(
            name: "reminders_update",
            title: "修改提醒",
            description: "修改提醒事项，只改传了的字段。只想勾完成用 reminders_set_completed。\(confirmHint)",
            cmd: ["reminders", "update"],
            props: [idProp("提醒事项")] + reminderFieldProps,
            required: ["id"],
            annotations: .destructive,
            timeoutMs: 180_000
        ),
        ToolDef(
            name: "reminders_set_completed",
            title: "勾完成 / 取消完成",
            description: "把提醒事项标成完成或未完成，不用确认。不想要的提醒一般标完成，而不是删除。",
            dynamicCmd: { input in
                if let raw = input["completed"], let b = AppleMcpTools.strictBool(raw), b == false {
                    return ["reminders", "reopen"]
                }
                return ["reminders", "complete"]
            },
            props: [
                idProp("提醒事项"),
                PropDef("completed", .bool, "true 标完成（默认），false 取消完成", flag: .subcommandOnly)
            ],
            required: ["id"],
            annotations: .writeIdempotent
        ),
        ToolDef(
            name: "reminders_delete",
            title: "删除提醒",
            description: "删除提醒事项，删了不能恢复；不需要的一般用 reminders_set_completed 标完成。\(confirmHint)",
            cmd: ["reminders", "delete"],
            props: [idProp("提醒事项")],
            required: ["id"],
            annotations: .destructive,
            timeoutMs: 180_000
        ),

        // MARK: - 备忘录
        ToolDef(
            name: "notes_list_folders",
            title: "列出备忘录文件夹",
            description: "列出所有账户下的备忘录文件夹和各自的条数。",
            cmd: ["notes", "folders"],
            annotations: .read
        ),
        ToolDef(
            name: "notes_list",
            title: "列出备忘录",
            description: "列出备忘录（不含正文），按修改时间从新到旧，默认 50 条。",
            cmd: ["notes", "list"],
            props: [
                PropDef("folder", .string(), "只看这些文件夹，名称或 id，多个用逗号分隔"),
                PropDef("account", .string(), "账户名，比如 iCloud"),
                PropDef("limit", .int(), "最多返回几条")
            ],
            annotations: .read
        ),
        ToolDef(
            name: "notes_search",
            title: "搜索备忘录",
            description: "按标题搜索备忘录；in_body 为 true 时也搜正文，并返回匹配片段。",
            cmd: ["notes", "search"],
            props: [
                PropDef("query", .string(), "关键词"),
                PropDef("in_body", .bool, "也搜正文（慢一些）", flag: .custom("--body")),
                PropDef("folder", .string(), "只搜这些文件夹"),
                PropDef("account", .string(), "账户名"),
                PropDef("limit", .int(), "最多返回几条")
            ],
            required: ["query"],
            annotations: .read
        ),
        ToolDef(
            name: "notes_read",
            title: "读备忘录",
            description: "读一条备忘录的内容，默认纯文本。加密的备忘录读不了。",
            cmd: ["notes", "read"],
            props: [
                idProp("备忘录"),
                PropDef("format", .string(enumValues: ["text", "html", "both"]), "text 纯文本（默认），html 原始 HTML，both 两个都要")
            ],
            required: ["id"],
            annotations: .read
        ),
        ToolDef(
            name: "notes_create",
            title: "新建备忘录",
            description: "新建一条备忘录。正文默认按纯文本处理、保留换行；要格式就传 Notes HTML 并设 html=true。",
            cmd: ["notes", "create"],
            props: [
                PropDef("title", .string(), "标题"),
                PropDef("body", .string(), "正文"),
                PropDef("html", .bool, "body 是 HTML"),
                PropDef("folder", .string(), "文件夹名称或 id，不给就放默认文件夹"),
                PropDef("account", .string(), "账户名")
            ],
            required: ["title"],
            annotations: .write
        ),
        ToolDef(
            name: "notes_append",
            title: "追加到备忘录",
            description: "在备忘录末尾追加内容。实际是重写整篇正文：有附件、图片、表格、清单的备忘录会被拒绝，告诉用户风险、用户同意后才能加 force=true。",
            cmd: ["notes", "append"],
            props: [
                idProp("备忘录"),
                PropDef("body", .string(), "要追加的内容"),
                PropDef("html", .bool, "body 是 HTML"),
                PropDef("force", .bool, "用户已经同意可能丢失附件、表格、清单等格式")
            ],
            required: ["id", "body"],
            annotations: .write
        ),
        ToolDef(
            name: "notes_update",
            title: "改写备忘录",
            description: "改标题，或者用 body 替换标题以下的全部内容。有附件、图片、表格、清单的备忘录会被拒绝，用户同意后才能加 force=true。\(confirmHint)",
            cmd: ["notes", "update"],
            props: [
                idProp("备忘录"),
                PropDef("title", .string(), "新标题"),
                PropDef("body", .string(), "新正文（替换标题以下全部内容）"),
                PropDef("html", .bool, "body 是 HTML"),
                PropDef("force", .bool, "用户已经同意可能丢失附件、表格、清单等格式")
            ],
            required: ["id"],
            annotations: .destructive,
            timeoutMs: 180_000
        ),
        ToolDef(
            name: "notes_move",
            title: "移动备忘录",
            description: "把备忘录移到另一个文件夹。",
            cmd: ["notes", "move"],
            props: [
                idProp("备忘录"),
                PropDef("folder", .string(), "目标文件夹名称或 id"),
                PropDef("account", .string(), "账户名（文件夹重名时用）")
            ],
            required: ["id", "folder"],
            annotations: .write
        ),
        ToolDef(
            name: "notes_delete",
            title: "删除备忘录",
            description: "删除备忘录，会移到「最近删除」，约 30 天内能恢复。\(confirmHint)",
            cmd: ["notes", "delete"],
            props: [idProp("备忘录")],
            required: ["id"],
            annotations: .destructive,
            timeoutMs: 180_000
        ),
        ToolDef(
            name: "notes_create_folder",
            title: "新建备忘录文件夹",
            description: "新建一个备忘录文件夹。",
            cmd: ["notes", "create-folder"],
            props: [
                PropDef("name", .string(), "文件夹名称"),
                PropDef("account", .string(), "账户名")
            ],
            required: ["name"],
            annotations: .write
        ),

        // MARK: - 通讯录
        ToolDef(
            name: "contacts_search",
            title: "搜索联系人",
            description: "按姓名、公司、邮箱或电话号码片段（至少 3 位数字）搜索联系人；不给 query 列出全部。返回姓名、电话、邮箱，详情用 contacts_get。",
            cmd: ["contacts", "search"],
            props: [
                PropDef("query", .string(), "关键词"),
                PropDef("limit", .int(), "最多返回几条，默认 50")
            ],
            annotations: .read
        ),
        ToolDef(
            name: "contacts_get",
            title: "联系人详情",
            description: "读一个联系人的全部信息：电话、邮箱、地址、生日、公司、职位、网址。",
            cmd: ["contacts", "get"],
            props: [idProp("联系人")],
            required: ["id"],
            annotations: .read
        ),
        ToolDef(
            name: "contacts_list_groups",
            title: "列出联系人分组",
            description: "列出通讯录里的分组。",
            cmd: ["contacts", "groups"],
            annotations: .read
        ),
        ToolDef(
            name: "contacts_add",
            title: "新建联系人",
            description: "新建联系人，given_name、family_name、organization 至少给一个。",
            cmd: ["contacts", "add"],
            props: contactFieldProps,
            annotations: .write
        ),
        ToolDef(
            name: "contacts_update",
            title: "修改联系人",
            description: "修改联系人，只改传了的字段。phones / emails / urls 传了就整个替换，要保留原来的先用 contacts_get 读出来再合并；birthday 传 none 清除。\(confirmHint)",
            cmd: ["contacts", "update"],
            props: [idProp("联系人")] + contactFieldProps,
            required: ["id"],
            annotations: .destructive,
            timeoutMs: 180_000
        ),
        ToolDef(
            name: "contacts_delete",
            title: "删除联系人",
            description: "删除联系人，删了不能恢复，iCloud 上也一起删。\(confirmHint)",
            cmd: ["contacts", "delete"],
            props: [idProp("联系人")],
            required: ["id"],
            annotations: .destructive,
            timeoutMs: 180_000
        ),

        // MARK: - 照片（只读）
        ToolDef(
            name: "photos_list_albums",
            title: "列出相册",
            description: "列出相簿和有内容的智能相册（个人收藏、视频、截屏……）及张数。",
            cmd: ["photos", "albums"],
            annotations: .read
        ),
        ToolDef(
            name: "photos_search",
            title: "找照片",
            description: "按时间、相册、类型、收藏、地点找照片和视频，默认从新到旧 50 张（最多 200），用 offset 翻页。只返回信息（时间、尺寸、地点坐标、文件名），要看内容用 photos_get_thumbnails。没法按人物或画面内容搜。",
            cmd: ["photos", "search"],
            props: [
                PropDef("from", .string(), "拍摄时间不早于，\(dateHint)"),
                PropDef("to", .string(), "拍摄时间不晚于（只写日期时包含当天）"),
                PropDef("album", .string(), "相册名称或 id"),
                PropDef("type", .string(enumValues: ["image", "video", "all"]), "类型"),
                PropDef("favorite", .bool, "只要收藏的"),
                PropDef("near", .string(), "在这个坐标附近：'纬度,经度'，例如 '31.2304,121.4737'"),
                PropDef("radius", .string(), "配合 near：半径（公里），默认 1"),
                PropDef("order", .string(enumValues: ["newest", "oldest"]), "排序"),
                PropDef("offset", .int(min: 0, max: nil), "跳过前几张（翻页）"),
                PropDef("limit", .int(), "最多返回几张，默认 50，最多 200")
            ],
            annotations: .read
        ),
        ToolDef(
            name: "photos_get_thumbnails",
            title: "看照片",
            description: "取照片的缩略图（JPEG），直接作为图片返回，一次最多 10 张。原图在 iCloud 上时会先下载，可能要等一会儿。",
            cmd: ["photos", "thumbnails"],
            props: [
                PropDef("ids", .stringArray(maxItems: 200), "照片 id（photos_search 结果里的），最多 10 个"),
                PropDef("size", .int(min: 64, max: 1024), "最长边像素，默认 512")
            ],
            required: ["ids"],
            annotations: .read,
            timeoutMs: 180_000,
            returnsImages: true
        ),
        ToolDef(
            name: "photos_export",
            title: "导出原图",
            description: "把原图 / 原视频导出到这台 Mac 上的一个目录（不存在会新建，同名文件不覆盖，自动加编号），一次最多 200 个。iCloud 上的会先下载。",
            cmd: ["photos", "export"],
            props: [
                PropDef("ids", .stringArray(maxItems: 200), "照片 id"),
                PropDef("out", .string(), "导出到哪个目录，例如 ~/Desktop/导出的照片")
            ],
            required: ["ids", "out"],
            annotations: .writeNonIdempotent,
            timeoutMs: 10 * 60_000
        ),

        // MARK: - 邮件（只读 + 起草）
        ToolDef(
            name: "mail_list_accounts",
            title: "列出邮件账户",
            description: "列出「邮件」App 里的账户、各邮箱（文件夹）路径和未读数。",
            cmd: ["mail", "accounts"],
            annotations: .read,
            timeoutMs: 120_000
        ),
        ToolDef(
            name: "mail_search",
            title: "搜邮件",
            description: "搜邮件，从新到旧，默认 20 封。不给 mailbox 就搜所有账户的收件箱。query 匹配主题，from 匹配发件人。大邮箱会慢一些。",
            cmd: ["mail", "search"],
            props: [
                PropDef("query", .string(), "主题里包含"),
                PropDef("from", .string(), "发件人里包含（名字或地址）"),
                PropDef("mailbox", .string(), "邮箱路径，例如 INBOX、已发送、归档/2026（见 mail_list_accounts）"),
                PropDef("account", .string(), "账户名"),
                PropDef("since", .string(), "收到时间不早于：YYYY-MM-DD / today / yesterday"),
                PropDef("unread", .bool, "只要未读的"),
                PropDef("limit", .int(), "最多返回几封，默认 20，最多 100")
            ],
            annotations: .read,
            timeoutMs: 180_000
        ),
        ToolDef(
            name: "mail_read",
            title: "读邮件",
            description: "读一封邮件的纯文本正文、收件人、附件名。不会把邮件标成已读以外的状态。",
            cmd: ["mail", "read"],
            props: [
                idProp("邮件"),
                PropDef("max_chars", .int(), "正文最多返回多少字，默认 20000")
            ],
            required: ["id"],
            annotations: .read,
            timeoutMs: 120_000
        ),
        ToolDef(
            name: "mail_create_draft",
            title: "起草邮件",
            description: "起草一封邮件，存进草稿箱，**不会发送**：告诉用户去「邮件」App 的草稿箱里检查后自己发。",
            cmd: ["mail", "draft"],
            props: [
                PropDef("to", .string(), "收件人，多个用逗号分隔"),
                PropDef("cc", .string(), "抄送，多个用逗号分隔"),
                PropDef("bcc", .string(), "密送，多个用逗号分隔"),
                PropDef("subject", .string(), "主题"),
                PropDef("body", .string(), "正文（纯文本）"),
                PropDef("account", .string(), "用哪个账户发（账户名）")
            ],
            required: ["to", "subject"],
            annotations: .write,
            timeoutMs: 120_000
        )
    ]

    private static let byName: [String: ToolDef] = Dictionary(uniqueKeysWithValues: all.map { ($0.name, $0) })

    private static let servicePrefixMap: [String: String] = [
        "calendar": "calendars",
        "reminders": "reminders",
        "notes": "notes",
        "contacts": "contacts",
        "photos": "photos",
        "mail": "mail"
    ]

    static func serviceOf(_ toolName: String) -> String? {
        guard let prefix = toolName.split(separator: "_").first else { return nil }
        return servicePrefixMap[String(prefix)]
    }

    static func toolList(enabledServices: [String: Bool]?) -> [[String: Any]] {
        all.filter { tool in
            guard let enabledServices, let svc = serviceOf(tool.name) else { return true }
            return enabledServices[svc] == true
        }.map { tool in
            var properties: [String: Any] = [:]
            for prop in tool.props {
                properties[prop.name] = prop.jsonSchema()
            }
            var inputSchema: [String: Any] = [
                "type": "object",
                "properties": properties,
                "additionalProperties": false
            ]
            if !tool.required.isEmpty {
                inputSchema["required"] = tool.required
            }
            return [
                "name": tool.name,
                "title": tool.title,
                "description": tool.description,
                "inputSchema": inputSchema,
                "annotations": tool.annotations.jsonObject(title: tool.title)
            ]
        }
    }

    static func resolveArgs(name: String, input: [String: Any]?) throws -> ResolvedCall {
        guard let tool = byName[name] else {
            throw ArgError.unknownTool(name)
        }
        let a = input ?? [:]
        for req in tool.required {
            guard let val = a[req], !(val is NSNull) else {
                throw ArgError.invalidInput("缺少参数 \(req)")
            }
            if let str = val as? String, str.isEmpty {
                throw ArgError.invalidInput("缺少参数 \(req)")
            }
        }

        let propMap = Dictionary(uniqueKeysWithValues: tool.props.map { ($0.name, $0) })
        var args = tool.dynamicCommand?(a) ?? tool.baseCommand

        // Iterate in deterministic property order so CLI args are predictable and testable.
        for key in a.keys.sorted() {
            guard let prop = propMap[key] else {
                throw ArgError.invalidInput("\(name) 没有参数 \(key)")
            }
            let raw = a[key]!
            if raw is NSNull { continue }

            let flagName: String
            switch prop.flag {
            case .subcommandOnly:
                continue
            case .custom(let custom):
                flagName = custom
            case .automatic:
                flagName = "--\(key.replacingOccurrences(of: "_", with: "-"))"
            }

            let textValue: String
            switch prop.kind {
            case .bool:
                guard let b = strictBool(raw) else {
                    throw ArgError.invalidInput("参数 \(key) 要是 true 或 false")
                }
                textValue = b ? "true" : "false"

            case .int(let min, let max):
                guard let n = strictInt(raw), n >= min, max == nil || n <= max! else {
                    let maxPart = max.map { "，最大 \($0)" } ?? ""
                    throw ArgError.invalidInput("参数 \(key) 要是\(min == 0 ? "非负" : "正")整数\(maxPart)")
                }
                textValue = String(n)

            case .string(let enumValues):
                guard let s = raw as? String else {
                    throw ArgError.invalidInput("参数 \(key) 要是字符串")
                }
                if let enumValues, !enumValues.contains(s) {
                    throw ArgError.invalidInput("参数 \(key) 只能是 \(enumValues.joined(separator: " / "))")
                }
                if s.count > 200_000 {
                    throw ArgError.invalidInput("参数 \(key) 太长了")
                }
                textValue = s

            case .stringArray(let maxItems):
                guard let arr = raw as? [Any], arr.count <= maxItems else {
                    throw ArgError.invalidInput("参数 \(key) 要是数组，最多 \(maxItems) 项")
                }
                var strings: [String] = []
                strings.reserveCapacity(arr.count)
                for item in arr {
                    guard let s = item as? String else {
                        throw ArgError.invalidInput("参数 \(key) 的每一项格式不对")
                    }
                    strings.append(s)
                }
                textValue = try encodeJSONCompact(strings)

            case .labeledArray(let maxItems):
                guard let arr = raw as? [Any], arr.count <= maxItems else {
                    throw ArgError.invalidInput("参数 \(key) 要是数组，最多 \(maxItems) 项")
                }
                var normalized: [[String: String]] = []
                normalized.reserveCapacity(arr.count)
                for item in arr {
                    guard let dict = item as? [String: Any],
                          let val = dict["value"] as? String else {
                        throw ArgError.invalidInput("参数 \(key) 的每一项格式不对")
                    }
                    if let rawLabel = dict["label"], !(rawLabel is NSNull), !(rawLabel is String) {
                        throw ArgError.invalidInput("参数 \(key) 的每一项格式不对")
                    }
                    let label = (dict["label"] as? String) ?? ""
                    normalized.append(["label": label, "value": val])
                }
                textValue = try encodeJSONCompact(normalized)
            }

            args.append("\(flagName)=\(textValue)")
        }

        return ResolvedCall(args: args, timeoutMs: tool.timeoutMs, returnsImages: tool.returnsImages)
    }

    static func strictBool(_ value: Any) -> Bool? {
        if let num = value as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return num.boolValue
            }
            return nil
        }
        return value as? Bool
    }

    static func strictInt(_ value: Any) -> Int? {
        if let num = value as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return nil
            }
            let d = num.doubleValue
            if d.isFinite && floor(d) == d && d >= Double(Int.min) && d <= Double(Int.max) {
                return num.intValue
            }
            return nil
        }
        return value as? Int
    }

    private static func encodeJSONCompact(_ object: Any) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
        return String(data: data, encoding: .utf8) ?? "[]"
    }
}
