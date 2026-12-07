import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// src/services/mcpService.ts - Service that manages MCP connections
interface McpServer {
  name: string;
  description: string;
  url: string;
  /** Preferred transport. Omitted legacy ws:// URLs continue to use WebSocket. */
  transport?: "streamable-http" | "websocket";
}

interface McpTool {
  name: string;
  description: string;
  server: string;
  /** MCP 2.0 tool metadata, including the complete JSON Schema. */
  inputSchema?: Record<string, unknown>;
}

interface ToolExecutionResult {
  executed: boolean;
  originalContent: string;
  // Raw outcome of the call, for the caller to feed back to the model.
  toolName?: string;
  toolResultMessage?: string;
  error?: string;
}

class McpService {
  private servers: McpServer[] = [];
  // WebSocket remains supported for existing deployments until the next tagged release.
  private connections: Map<string, WebSocket | Client> = new Map();
  private tools: McpTool[] = [];
  private cachedSystemPrompt: string = '';
  private pendingToolDiscovery: Map<string, { resolve: () => void; reject: (error: any) => void }> = new Map();
  // Ready promise resolves when initialize() completes (successful or not)
  public ready: Promise<void>;
  private _resolveReady: (() => void) | null = null;

  constructor() {
    this.ready = new Promise((resolve) => { this._resolveReady = resolve; });
  }

  async initialize() {
    console.log('🔌 Initializing MCP service...');

    // Load servers from /config/mcp.json (served by the app). Do not hardcode local servers here.
    try {
      console.log('🌐 Attempting to fetch /config/mcp.json...');
      const resp = await fetch('/config/mcp.json');
      if (!resp.ok) {
        console.warn(`⚠️ /config/mcp.json returned HTTP ${resp.status}; attempting fallback to sync server...`);
        // Try fallback to sync server which may be serving the config
  const syncEndpoint = (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_SYNC_SERVER_URL) || 'http://localhost:4002';
        try {
          const resp2 = await fetch(`${syncEndpoint.replace(/\/$/, '')}/config/mcp.json`);
          if (resp2.ok) {
            const cfg2 = await resp2.json();
            this.servers = Array.isArray(cfg2?.servers) ? cfg2.servers : [];
            console.log(`📥 Loaded MCP config from sync server:`, this.servers.map((s: any) => s.name));
          } else {
            console.warn('⚠️ Sync server did not serve config; no MCP servers will be configured.');
            this.servers = [];
          }
        } catch (err) {
          console.warn('⚠️ Failed to fetch config from sync server fallback:', err);
          this.servers = [];
        }
      } else {
        const config = await resp.json();
        this.servers = Array.isArray(config?.servers) ? config.servers : [];
        console.log(`📥 Loaded MCP config from /config/mcp.json:`, this.servers.map((s: any) => s.name));
      }
    } catch (err) {
      console.warn('⚠️ Could not load /config/mcp.json; attempting fallback to sync server...', err);
      // Try sync server fallback if initial fetch errored
  const syncEndpoint = (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_SYNC_SERVER_URL) || 'http://localhost:4002';
      try {
        const resp2 = await fetch(`${syncEndpoint.replace(/\/$/, '')}/config/mcp.json`);
        if (resp2.ok) {
          const cfg2 = await resp2.json();
          this.servers = Array.isArray(cfg2?.servers) ? cfg2.servers : [];
          console.log(`📥 Loaded MCP config from sync server:`, this.servers.map((s: any) => s.name));
        } else {
          console.warn('⚠️ Sync server did not serve config; no MCP servers will be configured.');
          this.servers = [];
        }
      } catch (err2) {
        console.warn('⚠️ Sync server fallback failed as well:', err2);
        this.servers = [];
      }
    }
    console.log(`📋 Found ${this.servers.length} MCP servers in config:`, this.servers.map(s => s.name));

    // If no servers were provided in config, do not auto-detect or hardcode any local servers.
    // Operator (or deployment) should provide `/config/mcp.json` listing local tool servers when needed.

    // Connect to all configured servers
    for (const server of this.servers) {
      console.log(`🔗 Attempting to connect to ${server.name} at ${server.url}...`);
      try {
        await this.connectToServer(server);
        console.log(`✅ Successfully connected to ${server.name}`);
      } catch (error) {
        console.error(`❌ Failed to connect to ${server.name}:`, error);
      }
    }

    console.log(`🛠️ MCP initialization complete. Total tools available: ${this.tools.length}`);

    // Cache a plain-text system prompt containing discovered tools for reuse by the app.
    try {
      this.cachedSystemPrompt = this.getToolsAsSystemPrompt();
    } catch (err) {
      console.warn('⚠️ Failed to build cached system prompt:', err);
      this.cachedSystemPrompt = '';
    }

    // For testing/dev: if we discovered tools, optionally send the cached system-prompt injection text to the local sync server.
    // This behavior is gated by the VITE_ALLOW_MCP_INJECT build-time flag to avoid accidental repo writes in production.
    try {
      const injectText = this.cachedSystemPrompt;
      const allowInject = (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_ALLOW_MCP_INJECT === 'true')
        || (typeof window !== 'undefined' && (window as any).ALLOW_MCP_INJECT === true);

      if (injectText && injectText.length > 0 && allowInject) {
        // POST to the local sync server which exposes a write endpoint for dev
        const syncEndpoint = (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_SYNC_SERVER_URL) || (typeof window !== 'undefined' && (window as any).VITE_SYNC_SERVER_URL) || 'http://localhost:4002';
        const url = `${syncEndpoint.replace(/\/$/, '')}/mcp/inject`;
        console.log('📤 (dev-only) Sending MCP inject text to', url);
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inject: injectText })
        });
        if (!resp.ok) {
          console.warn('⚠️ MCP inject POST returned', resp.status, await resp.text().catch(() => ''));
        } else {
          console.log('📥 MCP inject written to server (dev-only)');
        }
      }
    } catch (err) {
      console.warn('⚠️ Failed to write MCP inject to server (dev-only):', err);
    }

    // Mark ready regardless of success so callers won't wait indefinitely. Resolve AFTER cached prompt (and optional dev write)
    try { this._resolveReady?.(); } catch {};
  }

  /**
   * Detects a tool_code block in model output and executes it.
   * Returns the raw outcome in `toolResultMessage`. The caller appends that to the
   * conversation and asks the model for its reply, so the model writes the confirmation.
   */
  async detectAndExecuteTool(content: string): Promise<ToolExecutionResult> {
    // MCP 2.0 generic tool invocation. Tool names remain dotted and schemas are
    // supplied to the model in getToolsAsSystemPrompt().
    const genericBlock = content.match(/```tool_code\s*\n([\s\S]*?)\n```/);
    if (genericBlock) {
      try {
        const request = JSON.parse(genericBlock[1]);
        if (request && typeof request.tool === "string" && typeof request.server === "string" &&
            request.arguments && typeof request.arguments === "object" && !Array.isArray(request.arguments)) {
          const registered = this.tools.find((tool) => tool.name === request.tool && tool.server === request.server);
          if (!registered) throw new Error('Tool "' + request.tool + '" is not registered on server "' + request.server + '"');
          const result = await this.callTool(registered.name, registered.server, request.arguments as Record<string, unknown>);
          return {
            executed: true,
            originalContent: content,
            toolName: registered.name,
            toolResultMessage: 'Tool result for ' + registered.name + ' from ' + registered.server + ': ' + (result ?? "(no text content returned)")
          };
        }
      } catch (error) {
        if (genericBlock[1].trim().startsWith("{")) {
          return { executed: false, originalContent: content, error: String(error), toolResultMessage: "MCP tool invocation failed: " + String(error) };
        }
      }
    }

    // Deprecated send_email(...) syntax remains supported through the next tagged release.
    // Try to match array format first
    let toolCallMatch = content.match(/```tool_code\s*\n\s*send_email\(to=\[(.*?)\],\s*subject="([^"]+)"(?:,\s*body="([^"]+)")?\)\s*\n\s*```/s);
    let to: string | string[] | undefined;
    let subject: string | undefined;
    let body: string | undefined;

    if (toolCallMatch) {
      to = toolCallMatch[1].split(',').map(email => email.trim().replace(/['"]/g, ''));
      subject = toolCallMatch[2];
      body = toolCallMatch[3];
    } else {
      // Try string format
      toolCallMatch = content.match(/```tool_code\s*\n\s*send_email\(to="([^"]+)",\s*subject="([^"]+)"(?:,\s*body="([^"]+)")?\)\s*\n\s*```/s);
      if (toolCallMatch) {
        [, to, subject, body] = toolCallMatch;
      }
    }

    if (!to || !subject) {
      return { executed: false, originalContent: content };
    }

    const toolName = 'send_email';
    const args = { to, subject, body: body || '(No message body)' };
    console.log('[mcpService] Detected tool call: send_email', args);

    const emailServer = this.servers.find(server => server.name === 'email-tool');

    if (!emailServer) {
      console.error('[mcpService] MCP server "email-tool" is missing from config');
      return {
        executed: false,
        originalContent: content,
        toolName,
        error: 'MCP server "email-tool" is not configured',
        toolResultMessage: `Tool result for send_email: FAILED. The MCP server "email-tool" is not configured. No email was sent.`
      };
    }

    if (!this.connections.has(emailServer.name)) {
      console.error(`[mcpService] No active connection to "${emailServer.name}"`);
      return {
        executed: false,
        originalContent: content,
        toolName,
        error: `MCP server "${emailServer.name}" is not connected`,
        toolResultMessage: `Tool result for send_email: FAILED. The MCP server "${emailServer.name}" is not connected. No email was sent.`
      };
    }

    try {
      const serverResult = await this.callTool(toolName, emailServer.name, args);
      console.log('[mcpService] send_email server result:', serverResult);

      const detail = serverResult
        ? `Server response: ${serverResult}`
        : 'The server returned no content, which it also does on a normal successful send.';

      return {
        executed: true,
        originalContent: content,
        toolName,
        toolResultMessage:
          `Tool result for send_email: the call completed without error. ` +
          `Recipient: ${Array.isArray(to) ? to.join(', ') : to}. Subject: "${subject}". ${detail}`
      };
    } catch (error) {
      console.error('[mcpService] Tool execution failed:', error);
      return {
        executed: false,
        originalContent: content,
        toolName,
        error: String(error),
        toolResultMessage: `Tool result for send_email: FAILED with error: ${String(error)}. No email was sent.`
      };
    }
  }

  /**
   * Return the cached system prompt built at initialization (or empty string).
   */
  getCachedSystemPrompt(): string {
    return this.cachedSystemPrompt || '';
  }




  /**
   * Return a plain-text summary of available tools suitable for insertion into a system prompt.
   * Example:
   * "Available tools:\n- toolA (day-server): description\n- toolB (other-server): description"
   */
getToolsAsSystemPrompt(): string {
  if (!this.tools || this.tools.length === 0) return "";
  const definitions = this.tools.map((tool) => ({
    name: tool.name,
    server: tool.server,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema ?? {},
  }));
  const example = JSON.stringify({
    server: "devo-toolserver",
    tool: "github.search_issues",
    arguments: { query: "example" },
  });
  const routingRules =
    "Tool routing rules (follow these before selecting a tool):\\n" +
    "- GitHub repository issues are handled by github.search_issues on server devo-toolserver.\\n" +
    "- For a count or list of open GitHub issues, use github.search_issues with arguments {\\\"query\\\":\\\"\\\",\\\"state\\\":\\\"open\\\"}. Its result includes total and issues.\\n" +
    "- Never use grafana.* tools for GitHub repository issues. Grafana tools are only for Grafana observability resources.\\n" +
    "- The native date tool is day.get on devo-toolserver.\\n\\n";
  return routingRules + "Available MCP tools (MCP 2.0):\\n" + JSON.stringify(definitions, null, 2) +
    "\\n\\nTo invoke a discovered tool, emit exactly one tool_code block containing JSON, using the exact server and dotted tool name shown above. Arguments must conform to inputSchema. For consequential actions, explain the proposed action and obtain user confirmation first.\\n" +
    "Example:\\n```tool_code\\n" + example + "\\n```\\n\\n" +
    "Deprecated email compatibility: the legacy send_email(to=..., subject=..., body=...) tool_code syntax remains accepted until the next tagged release.";
}

  private async connectToServer(server: McpServer): Promise<void> {
    const transport = server.transport ?? (server.url.startsWith("ws:") || server.url.startsWith("wss:")
      ? "websocket"
      : "streamable-http");

    if (transport === "websocket") {
      console.warn(
        `[mcpService] WebSocket transport for "${server.name}" is deprecated and will be removed after the next tagged release.`
      );
      return this.connectWebSocketToServer(server);
    }

    const client = new Client(
      { name: "polyglot", version: "2.0.0" },
      { capabilities: {} }
    );
    const httpTransport = new StreamableHTTPClientTransport(new URL(server.url));

    try {
      await client.connect(httpTransport);
      const response = await client.listTools();
      const serverTools: McpTool[] = response.tools.map((tool) => ({
        ...tool,
        description: tool.description ?? "",
        server: server.name,
        // Keep MCP 2.0 inputSchema intact; do not reduce it to a parameter-name list.
        inputSchema: tool.inputSchema as Record<string, unknown>,
      }));
      this.tools.push(...serverTools);
      this.connections.set(server.name, client);
      console.log(
        `🛠️ Received ${serverTools.length} MCP 2.0 tools from ${server.name}:`,
        serverTools.map((tool) => tool.name)
      );
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * @deprecated Legacy WebSocket JSON-RPC transport. Retained through the next
   * tagged release for deployments that have not migrated to Streamable HTTP.
   */
  private async connectWebSocketToServer(server: McpServer): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(server.url);

      const toolDiscoveryPromise = new Promise<void>((resolveTools, rejectTools) => {
        this.pendingToolDiscovery.set(server.name, { resolve: resolveTools, reject: rejectTools });
        setTimeout(() => {
          if (this.pendingToolDiscovery.has(server.name)) {
            this.pendingToolDiscovery.delete(server.name);
            rejectTools(new Error(`Tool discovery timeout for ${server.name}`));
          }
        }, 10000);
      });

      ws.onopen = async () => {
        console.log(`🟢 Legacy WebSocket connection established to ${server.name}`);
        this.connections.set(server.name, ws);
        this.discoverTools(server.name);
        try {
          await toolDiscoveryPromise;
          resolve();
        } catch (error) {
          reject(error);
        }
      };

      ws.onerror = (error) => {
        if (this.pendingToolDiscovery.has(server.name)) {
          this.pendingToolDiscovery.delete(server.name);
        }
        reject(error);
      };

      ws.onmessage = (event) => {
        this.handleMessage(server.name, JSON.parse(event.data));
      };
    });
  }

  /** @deprecated Legacy WebSocket-only discovery; use Client.listTools for MCP 2.0. */
  private discoverTools(serverName: string) {
    const connection = this.connections.get(serverName);
    if (!(connection instanceof WebSocket)) return;

    connection.send(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list"
    }));
  }

  /** @deprecated Legacy WebSocket JSON-RPC response handler. */
  private handleMessage(serverName: string, message: any) {
    if (message.result?.tools) {
      const serverTools: McpTool[] = message.result.tools.map((tool: any) => ({
        ...tool,
        server: serverName,
        inputSchema: tool.inputSchema,
      }));
      this.tools.push(...serverTools);
      const pending = this.pendingToolDiscovery.get(serverName);
      if (pending) {
        this.pendingToolDiscovery.delete(serverName);
        pending.resolve();
      }
    }

    if (message.error) {
      const pending = this.pendingToolDiscovery.get(serverName);
      if (pending) {
        this.pendingToolDiscovery.delete(serverName);
        pending.reject(new Error(message.error.message || "Unknown MCP error"));
      }
    }
  }

  async callTool(toolName: string, serverName: string, args: Record<string, unknown> = {}): Promise<string | null> {
    const connection = this.connections.get(serverName);
    if (!connection) {
      throw new Error(`No connection to MCP server "${serverName}" for tool "${toolName}"`);
    }

    console.log(`🔧 Calling tool ${toolName} on ${serverName} with args:`, args);

    if (connection instanceof Client) {
      const result = await connection.callTool({ name: toolName, arguments: args });
      if (result.isError) {
        throw new Error(this.getTextFromToolResult(result) || `MCP tool ${toolName} failed`);
      }
      return this.getTextFromToolResult(result);
    }

    // Legacy WebSocket JSON-RPC execution path; retained until the next tagged release.
    return new Promise((resolve, reject) => {
      const id = Date.now();
      const handler = (event: MessageEvent) => {
        let message: any;
        try {
          message = JSON.parse(event.data);
        } catch (error) {
          connection.removeEventListener("message", handler);
          reject(error);
          return;
        }
        if (message.id !== id) return;
        connection.removeEventListener("message", handler);
        if (message.error) {
          reject(new Error(message.error.message || "MCP tool call failed"));
          return;
        }
        resolve(this.getTextFromToolResult(message.result));
      };

      connection.addEventListener("message", handler);
      connection.send(JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: toolName, arguments: args }
      }));
    });
  }

  private getTextFromToolResult(result: any): string | null {
    if (!result) return null;

    // Prefer a concise human-readable field when the server returns structured
    // output as well as a machine-readable content block (e.g. day.get's text).
    const structuredText = result.structuredContent?.text;
    if (typeof structuredText === "string" && structuredText.trim()) {
      return structuredText;
    }

    const text = Array.isArray(result.content)
      ? result.content
          .filter((item: any) => item?.type === "text" && typeof item.text === "string")
          .map((item: any) => item.text)
          .join("\n")
      : "";
    if (text) return text;
    return result.structuredContent ? JSON.stringify(result.structuredContent) : null;
  }

  getAvailableTools(): McpTool[] {
    return this.tools;
  }
}

export const mcpService = new McpService();

// Expose for debugging in the browser console in non-production environments
try {
  if (typeof window !== 'undefined' && (import.meta as any)?.env?.MODE !== 'production') {
    (window as any).mcpService = mcpService;
  }
} catch (err) {
  // ignore - defensive for non-browser or weird bundlers
}