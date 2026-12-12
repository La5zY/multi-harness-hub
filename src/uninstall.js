// 卸载扩展时移除 Hub 注册的内置 MCP 服务
"use strict";

const { unregisterBuiltinHubMcpServer } = require("./core/mcpSync");

unregisterBuiltinHubMcpServer();
