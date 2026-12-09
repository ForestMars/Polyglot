# MCP 2.0 migration

Polyglot connects to the Devo containerized toolserver through MCP Streamable HTTP. The default local configuration points `devo-toolserver` at `http://localhost:8000/mcp`. Change that URL in the deployed `/config/mcp.json` when the toolserver is hosted elsewhere.

The shared day, GitHub, and Grafana tools live in the Devo toolserver, not in this repository. Polyglot retains only the local `tools/email-tool` implementation as a separate MCP integration. The email server remains in `config/mcp.json`, but its tools are deliberately excluded from automatic model exposure until the integration receives separate testing.

## Required CORS allowlist

The Devo toolserver implements MCP Streamable HTTP CORS, but its default
`TOOLSERVER_ALLOWED_ORIGINS` value is empty. Consequently, browser requests
carrying an `Origin` header are rejected until the Polyglot origin is
explicitly allowlisted.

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
`.env`, so Compose applies the updated environment. The toolserver's CORS
middleware handles MCP preflight and exposes the MCP response headers.

## Tool discovery and execution

Polyglot retains each discovered tool's complete MCP `inputSchema`. For
Ollama requests, it selects a small, request-specific set of schema-bearing
tools from the complete catalog. Mutating tools are eligible alongside
read-only tools; the client-side allowlist ensures that only tools exposed for
the current request can be invoked. This selection mechanism is not an
authorization boundary. The MCP server must enforce authorization for every
`tools/call`.

A failed MCP invocation aborts response synthesis rather than being passed
back to the model as an ordinary tool result. When no tools are available, the
model receives an explicit instruction not to claim that an external operation
was executed.

## Deprecated WebSocket compatibility

The WebSocket JSON-RPC transport is deprecated and retained for the local
email tool only. Do not add new WebSocket MCP integrations. Keep this
compatibility path until after a tagged release; remove it in the subsequent
cleanup once the email integration has been addressed.
