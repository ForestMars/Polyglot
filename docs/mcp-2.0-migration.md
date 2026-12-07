# MCP 2.0 migration

Polyglot now uses the MCP SDK's Streamable HTTP client for the decoupled Devo toolserver.

The default local configuration points `devo-toolserver` at `http://localhost:8000/mcp`. Change that URL in the deployed `/config/mcp.json` when the toolserver is hosted elsewhere. The toolserver must allow the browser origin through its CORS configuration.

## Legacy WebSocket compatibility

The WebSocket JSON-RPC transport remains available for existing MCP servers. Configure it explicitly with `"transport": "websocket"`; existing `ws://` and `wss://` entries without a transport field continue to select it automatically.

WebSocket transport and the legacy `send_email(...)` tool-code syntax are deprecated. They remain in this release and will be removed only after the next tagged release, in accordance with the deployment migration policy. New integrations should use Streamable HTTP and MCP 2.0 `inputSchema`.

## Tool invocation

Polyglot retains each discovered tool's complete `inputSchema`, including dotted tool names. The model receives the server, tool name, description, and schema, then invokes a tool through a JSON `tool_code` block. The server and tool must match a discovered registration; callers cannot invoke arbitrary unregistered names.
