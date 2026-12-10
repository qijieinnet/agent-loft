export const MCP_HUB_DEFINITIONS = [
  {
    name: "list_mcp_servers",
    description: "列出当前对话绑定的外接 MCP 服务、说明、授权要求和工具索引缓存状态。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "search_mcp_tools",
    description: "按关键词或服务名查找外接 MCP 工具，返回参数 Schema 和授权要求。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词，可用空格分隔" },
        server: { type: "string", description: "可选，只搜索此服务" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
        refresh: { type: "boolean", description: "重新向上游获取工具索引" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "call_mcp_tool",
    description: "按服务名和工具名调用外接 MCP。用 search_mcp_tools 查询工具参数。",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object", additionalProperties: true },
      },
      required: ["server", "tool"],
      additionalProperties: false,
    },
  },
];
