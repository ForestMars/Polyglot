# MCP 2.0 migration

Polyglot now uses the MCP SDK's Streamable HTTP client for the decoupled Devo toolserver.

The default local configuration points `devo-toolserver` at `http://localhost:8000/mcp`. Change that URL in the deployed `/config/mcp.json` when the toolserver is hosted elsewhere. ### Required CORS allowlist

The Devo toolserver implements MCP Streamable HTTP CORS, but its default
`TOOLSERVER_ALLOWED_ORIGINS` value is empty. Consequently, browser requests
carrying an `Origin` header are rejected until the Polyglot origin is
explicitly allowlisted. This is required before browser-based discovery or
tool-call tests can succeed.

Add the exact origin from the browser address bar to the Devo application's
`.env`. For the default Vite development server, that is commonly:

```dotenv
TOOLSERVER_ALLOWED_ORIGINS=http://localhost:5173
```

Use the actual scheme, hostname, and port Polyglot is served from. For example,
`http://127.0.0.1:5173` is a different origin from
`http://localhost:5173`; include both as comma-separated values only when
Polyglot is accessed through both. For a deployed Polyglot instance, configure
its exact HTTPS origin instead.

Restart/recreate the Devo toolserver after changing the Devo application's
`.env`, so Compose applies the updated environment. The Devo toolserver's
CORS middleware already handles the MCP preflight and exposes the MCP response
headers; this setting supplies the required origin allowlist.

## Legacy WebSocket compatibility

The WebSocket JSON-RPC transport remains available for existing MCP servers. Configure it explicitly with `"transport": "websocket"`; existing `ws://` and `wss://` entries without a transport field continue to select it automatically.

WebSocket transport and the legacy `send_email(...)` tool-code syntax are deprecated. They remain in this release and will be removed only after the next tagged release, in accordance with the deployment migration policy. New integrations should use Streamable HTTP and MCP 2.0 `inputSchema`.

## Tool invocation

Polyglot retains each discovered tool's complete `inputSchema`, including dotted tool names. The model receives the server, tool name, description, and schema, then invokes a tool through a JSON `tool_code` block. The server and tool must match a discovered registration; callers cannot invoke arbitrary unregistered names.
