# Progressive MCP Tool Disclosure

Polyglot keeps the complete MCP catalog and its JSON Schemas in the browser-side MCP client. The catalog is discovery metadata; it is not copied wholesale into an LLM prompt.

## Request flow

1. The MCP client discovers tools through `tools/list` and retains the full schema and server binding.
2. For an Ollama request, Polyglot retrieves a small candidate set for the current message and recent conversation context.
3. Candidate retrieval uses local Ollama embeddings from `nomic-embed-text` through `POST /api/embed`. Tool-document vectors are cached for the lifetime of the MCP client. If the embedding model is unavailable, a lexical ranker provides a best-effort fallback.
4. Polyglot exposes at most five candidate tools to Ollama using the native `tools` request field. It does not put the full catalog in a system prompt.
5. When the model returns `message.tool_calls`, Polyglot validates each function against the request's exposed tool set, executes it through the matching MCP server, and appends the result as a `role: "tool"` message with `tool_name`.
6. Ollama receives the tool result and generates the user-facing response. The loop is bounded to five tool rounds.

The deterministic date and GitHub issue fast paths in `MessageRouter` remain in place. Requests handled by those paths already have an MCP result and therefore do not send additional function definitions to Ollama.

## Automatic-execution boundary

This iteration automatically exposes only tools classified as read-only. MCP `readOnlyHint` annotations are honored when present. Until all upstream tools provide reliable annotations, Devo's current catalog also uses a conservative action-name allowlist for conventional `get`, `list`, `search`, `query`, `check`, `describe`, `analyze`, `suggest`, `validate`, `render`, `generate`, and `*_read` operations.

Write-capable tools such as GitHub issue creation, commenting, and closing are not offered for automatic model execution. A later change can add an explicit user-confirmation workflow before exposing those operations.

## Provider scope

Native function calling is implemented for the currently working Ollama provider. Other provider adapters in this repository do not yet have equivalent implemented chat APIs, so this change does not claim native tool calling for them.

## Local setup

The default semantic retrieval model is `nomic-embed-text`. Install it with:

```bash
ollama pull nomic-embed-text
```

When that model is unavailable, tool selection falls back to lexical retrieval; chat requests continue without a full-catalog prompt.
