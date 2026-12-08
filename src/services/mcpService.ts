import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const MCP_CONFIG_FETCH_TIMEOUT_MS = 2_000;
const MCP_SERVER_CONNECT_TIMEOUT_MS = 5_000;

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
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

export interface OllamaFunctionTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface ToolDocument {
  tool: McpTool;
  functionName: string;
  text: string;
}

interface PolyglotImportMeta extends ImportMeta {
  readonly env: {
    MODE?: string;
    VITE_SYNC_SERVER_URL?: string;
  };
}

interface LegacyRpcMessage {
  id?: number;
  result?: {
    tools?: unknown;
  };
  error?: {
    message?: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMcpServers(payload: unknown): McpServer[] {
  if (!isRecord(payload) || !Array.isArray(payload.servers)) return [];

  return payload.servers.filter((server): server is McpServer => {
    if (!isRecord(server)) return false;
    return typeof server.name === "string" &&
      typeof server.description === "string" &&
      typeof server.url === "string" &&
      (server.transport === undefined ||
        server.transport === "streamable-http" ||
        server.transport === "websocket");
  });
}

function legacyMessageTools(value: unknown, serverName: string): McpTool[] {
  if (!Array.isArray(value)) return [];

  return value.filter(isRecord).filter(
    (tool) => typeof tool.name === "string",
  ).map((tool) => ({
    name: tool.name as string,
    description: typeof tool.description === "string" ? tool.description : "",
    server: serverName,
    inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : undefined,
    annotations: isRecord(tool.annotations)
      ? {
          readOnlyHint: typeof tool.annotations.readOnlyHint === "boolean"
            ? tool.annotations.readOnlyHint : undefined,
          destructiveHint: typeof tool.annotations.destructiveHint === "boolean"
            ? tool.annotations.destructiveHint : undefined,
          idempotentHint: typeof tool.annotations.idempotentHint === "boolean"
            ? tool.annotations.idempotentHint : undefined,
        }
      : undefined,
  }));
}

class McpService {
  private servers: McpServer[] = [];
  // WebSocket remains supported for existing deployments until the next tagged release.
  private connections: Map<string, WebSocket | Client> = new Map();
  private tools: McpTool[] = [];
  private embeddingCache = new Map<string, Promise<number[][]>>();
  private pendingToolDiscovery: Map<string, { resolve: () => void; reject: (error: unknown) => void }> = new Map();
  // Ready promise resolves when initialize() completes (successful or not)
  public ready: Promise<void>;
  private _resolveReady: (() => void) | null = null;
  private initializationPromise: Promise<void> | null = null;

  constructor() {
    this.ready = new Promise((resolve) => { this._resolveReady = resolve; });
  }

  initialize(): Promise<void> {
    if (!this.initializationPromise) {
      this.initializationPromise = this.initializeInternal().finally(() => {
        // Readiness means the initialization attempt has settled, even when an
        // unexpected error aborts it. Callers still handle missing connections.
        this._resolveReady?.();
        this._resolveReady = null;
      });
    }
    return this.initializationPromise;
  }

  private async fetchMcpServers(url: string): Promise<{ response: Response; servers?: McpServer[] }> {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const request = (async () => {
      const response = await fetch(url, { signal: controller.signal });
      return {
        response,
        servers: response.ok ? parseMcpServers(await response.json()) : undefined,
      };
    })();

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(new Error(`MCP config request timed out after ${MCP_CONFIG_FETCH_TIMEOUT_MS}ms: ${url}`));
      }, MCP_CONFIG_FETCH_TIMEOUT_MS);
    });

    try {
      // The deadline covers both fetching the response and parsing its JSON body.
      return await Promise.race([request, timeoutPromise]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  private async initializeInternal() {
    console.log('🔌 Initializing MCP service...');

    const runtimeEnv = (import.meta as PolyglotImportMeta).env;
    const syncEndpoint = runtimeEnv.VITE_SYNC_SERVER_URL || "http://localhost:4002";

    // Load servers from /config/mcp.json (served by the app). Do not hardcode local servers here.
    try {
      console.log('🌐 Attempting to fetch /config/mcp.json...');
      const { response: resp, servers } = await this.fetchMcpServers('/config/mcp.json');
      if (!resp.ok) {
        console.warn(`⚠️ /config/mcp.json returned HTTP ${resp.status}; attempting fallback to sync server...`);
        // Try fallback to sync server which may be serving the config
        const fallbackUrl = `${syncEndpoint.replace(/\/$/, "")}/config/mcp.json`;
        try {
          const { response: resp2, servers } = await this.fetchMcpServers(fallbackUrl);
          if (resp2.ok) {
            this.servers = servers ?? [];
            console.log("📥 Loaded MCP config from sync server:", this.servers.map((server) => server.name));
          } else {
            console.warn('⚠️ Sync server did not serve config; no MCP servers will be configured.');
            this.servers = [];
          }
        } catch (err) {
          console.warn('⚠️ Failed to fetch config from sync server fallback:', err);
          this.servers = [];
        }
      } else {
        this.servers = servers ?? [];
        console.log("📥 Loaded MCP config from /config/mcp.json:", this.servers.map((server) => server.name));
      }
    } catch (err) {
      console.warn('⚠️ Could not load /config/mcp.json; attempting fallback to sync server...', err);
      // Try the same sync-server fallback if the primary config fetch failed.
      try {
        const fallbackUrl = `${syncEndpoint.replace(/\/$/, "")}/config/mcp.json`;
        const { response: resp2, servers } = await this.fetchMcpServers(fallbackUrl);
        if (resp2.ok) {
          this.servers = servers ?? [];
          console.log("📥 Loaded MCP config from sync server:", this.servers.map((server) => server.name));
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

    // Connect independently and concurrently. A server that stalls or fails
    // must not prevent other configured servers from becoming available.
    await Promise.allSettled(this.servers.map(async (server) => {
      console.log(`🔗 Attempting to connect to ${server.name} at ${server.url}...`);
      try {
        await this.connectToServer(server);
        console.log(`✅ Successfully connected to ${server.name}`);
      } catch (error) {
        console.error(`❌ Failed to connect to ${server.name}:`, error);
      }
    }));

    console.log(`🛠️ MCP initialization complete. Total tools available: ${this.tools.length}`);

    // Tool metadata remains in the client-side registry. It is retrieved per
    // request and never serialized wholesale into the model's system prompt.
    this.embeddingCache.clear();
  }

  /**
   * Wait for MCP initialization to settle without allowing a request to hang.
   * A settled attempt does not guarantee every configured server connected;
   * tool execution reports missing-server and invocation errors separately.
   */
  async waitUntilReady(timeoutMs = 1500): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.ready.then(() => true),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  /**
   * Return the complete tool catalog only to local application code. Models
   * receive a small, request-specific set of native function definitions.
   */
  getAvailableTools(): McpTool[] {
    return this.tools;
  }

  /**
   * This is an exposure heuristic, not authorization. MCP annotations are
   * descriptive hints and may only be relied on for operator-trusted servers.
   * Every MCP server must enforce authorization for every tools/call itself;
   * hiding a tool here does not protect deterministic routes or other clients.
   */
  private isSafeReadOnlyTool(tool: McpTool): boolean {
    if (tool.annotations?.destructiveHint === true) return false;
    if (tool.annotations?.readOnlyHint === true) return true;
    if (tool.annotations?.readOnlyHint === false) return false;

    // Tool names are not an authorization signal. For unannotated tools,
    // default-deny anything outside a narrow read-shaped naming convention.
    const action = tool.name.split(".").pop()?.toLowerCase() ?? "";
    const containsMutationVerb =
      /(?:^|_)(create|update|delete|remove|write|send|post|put|patch|set|reset|close|apply|execute|run|trigger|provision|import|export|upload|download|install|uninstall|enable|disable)(?:_|$)/.test(action);
    if (containsMutationVerb) return false;

    return /^(get|list|search|query|check|describe|read)(?:_[a-z0-9]+)*$/.test(action) ||
      action === "user_info" ||
      /^[a-z0-9]+(?:_[a-z0-9]+)*_read$/.test(action);
  }

  private buildFunctionRegistry(): {
    nameByTool: Map<McpTool, string>;
    toolByName: Map<string, McpTool>;
  } {
    const nameByTool = new Map<McpTool, string>();
    const toolByName = new Map<string, McpTool>();
    const sortedTools = [...this.tools].sort((left, right) =>
      `${left.server}\u0000${left.name}`.localeCompare(
        `${right.server}\u0000${right.name}`,
      ),
    );

    for (const tool of sortedTools) {
      const server = tool.server.toLowerCase().replace(/[^a-z0-9_]/g, "_");
      const name = tool.name.toLowerCase().replace(/[^a-z0-9_]/g, "_");
      const baseName = `mcp_${server}_${name}`.slice(0, 64);
      let functionName = baseName;
      let suffix = 1;

      // Sanitization and the 64-character limit can collapse distinct MCP
      // identities. Allocate a stable suffix rather than allowing misdispatch.
      while (toolByName.has(functionName)) {
        const suffixText = `_${suffix}`;
        suffix += 1;
        functionName = `${baseName.slice(0, 64 - suffixText.length)}${suffixText}`;
      }

      nameByTool.set(tool, functionName);
      toolByName.set(functionName, tool);
    }

    return { nameByTool, toolByName };
  }

  private toolDocument(tool: McpTool): string {
    const schema = tool.inputSchema ?? {};
    return [
      `Tool: ${tool.name}`,
      `Server: ${tool.server}`,
      `Description: ${tool.description ?? ""}`,
      `Input schema: ${JSON.stringify(schema)}`,
    ].join("\n");
  }

  private async embed(
    input: string | string[],
    baseUrl: string,
    model = "nomic-embed-text",
  ): Promise<number[][]> {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input, truncate: true, keep_alive: "10m" }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Ollama embedding request failed (${response.status}): ${detail}`);
    }
    const payload = await response.json() as { embeddings?: number[][] };
    if (!Array.isArray(payload.embeddings) || payload.embeddings.length === 0) {
      throw new Error("Ollama embedding response did not contain embeddings");
    }
    return payload.embeddings;
  }

  private cosineSimilarity(left: number[], right: number[]): number {
    if (left.length === 0 || left.length !== right.length) return -1;
    let dot = 0;
    let leftNorm = 0;
    let rightNorm = 0;
    for (let i = 0; i < left.length; i += 1) {
      dot += left[i] * right[i];
      leftNorm += left[i] * left[i];
      rightNorm += right[i] * right[i];
    }
    if (leftNorm === 0 || rightNorm === 0) return -1;
    return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
  }

  private lexicalRank(query: string, documents: ToolDocument[]): ToolDocument[] {
    const tokens = (value: string) =>
      value.toLowerCase().match(/[a-z0-9]+/g)?.filter((token) => token.length > 2) ?? [];
    const queryTokens = new Set(tokens(query));
    if (queryTokens.size === 0) return [];
    return documents
      .map((document) => {
        const docTokens = tokens(document.text);
        const overlap = docTokens.reduce(
          (total, token) => total + (queryTokens.has(token) ? 1 : 0),
          0,
        );
        const nameTokens = tokens(document.tool.name);
        const nameOverlap = nameTokens.reduce(
          (total, token) => total + (queryTokens.has(token) ? 2 : 0),
          0,
        );
        return { document, score: (overlap + nameOverlap) / queryTokens.size };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((entry) => entry.document);
  }

  async getModelToolsForMessage(
    message: string,
    baseUrl = "http://localhost:11434",
    limit = 5,
    preferredToolNames: string[] = [],
  ): Promise<OllamaFunctionTool[]> {
    if (!message.trim()) return [];

    const { nameByTool } = this.buildFunctionRegistry();
    const documents: ToolDocument[] = this.tools
      .filter((tool) => this.isSafeReadOnlyTool(tool) && tool.inputSchema)
      .map((tool) => ({
        tool,
        functionName: nameByTool.get(tool)!,
        text: this.toolDocument(tool),
      }));

    if (documents.length === 0) return [];

    let selected: ToolDocument[] = [];
    const hinted = documents.filter((document) =>
      preferredToolNames.includes(document.tool.name),
    );

    if (hinted.length > 0) {
      // Rules nominate exact candidates, but the model still chooses whether
      // to call them and generates the actual function arguments.
      selected = hinted.slice(0, limit);
    } else {
      const cacheKey = `${baseUrl}::nomic-embed-text::${documents.map((d) => d.functionName).join("|")}`;

      try {
        let documentEmbeddings = this.embeddingCache.get(cacheKey);
        if (!documentEmbeddings) {
          documentEmbeddings = this.embed(
            documents.map((document) => document.text),
            baseUrl,
          ).catch((error) => {
            this.embeddingCache.delete(cacheKey);
            throw error;
          });
          this.embeddingCache.set(cacheKey, documentEmbeddings);
        }

        const [vectors, queryVectors] = await Promise.all([
          documentEmbeddings,
          this.embed(message, baseUrl),
        ]);
        const queryVector = queryVectors[0];
        selected = documents
          .map((document, index) => ({
            document,
            score: this.cosineSimilarity(queryVector, vectors[index] ?? []),
          }))
          .filter((entry) => entry.score >= 0.18)
          .sort((a, b) => b.score - a.score)
          .slice(0, Math.min(Math.max(limit, 1), 5))
          .map((entry) => entry.document);
      } catch (error) {
        console.warn(
          "[mcpService] Semantic tool retrieval unavailable; using lexical fallback:",
          error,
        );
      }

      if (selected.length === 0) {
        selected = this.lexicalRank(message, documents)
          .slice(0, Math.min(Math.max(limit, 1), 5));
      }
    }

    console.info(
      "[mcpService] Selected request-specific read-only tools:",
      selected.map((document) => document.tool.name),
    );

    return selected.map((document) => ({
      type: "function",
      function: {
        name: document.functionName,
        description: document.tool.description,
        parameters: document.tool.inputSchema ?? { type: "object", properties: {} },
      },
    }));
  }

  async callModelTool(
    functionName: string,
    argumentsValue: Record<string, unknown>,
    allowedFunctionNames: string[],
  ): Promise<string> {
    if (!allowedFunctionNames.includes(functionName)) {
      throw new Error(`Tool "${functionName}" was not exposed for this request`);
    }
    const { toolByName } = this.buildFunctionRegistry();
    const tool = toolByName.get(functionName);
    if (!tool || !this.isSafeReadOnlyTool(tool)) {
      throw new Error(`Tool "${functionName}" is not registered as safe for automatic execution`);
    }
    const result = await this.callTool(tool.name, tool.server, argumentsValue);
    return result ?? "(tool returned no content)";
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
    let active = true;
    let closed = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const closeClient = () => {
      if (closed) return;
      closed = true;
      // Closing is best-effort: a transport that has already stalled must not
      // make service initialization wait on its own cleanup.
      void client.close().catch((error) =>
        console.warn(`[mcpService] Failed to close server "${server.name}":`, error),
      );
    };

    const connectionAttempt = (async () => {
      await client.connect(httpTransport);
      if (!active) return;

      const response = await client.listTools();
      if (!active) return;

      const serverTools: McpTool[] = response.tools.map((tool) => ({
        ...tool,
        description: tool.description ?? "",
        server: server.name,
        // Keep MCP 2.0 inputSchema intact; do not reduce it to a parameter-name list.
        inputSchema: tool.inputSchema as Record<string, unknown>,
      }));
      this.tools = [
        ...this.tools.filter((tool) => tool.server !== server.name),
        ...serverTools,
      ];
      this.connections.set(server.name, client);
      console.log(
        `🛠️ Received ${serverTools.length} MCP 2.0 tools from ${server.name}:`,
        serverTools.map((tool) => tool.name)
      );
    })();

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        active = false;
        closeClient();
        reject(new Error(
          `MCP server "${server.name}" did not connect and complete tools/list within ${MCP_SERVER_CONNECT_TIMEOUT_MS}ms`,
        ));
      }, MCP_SERVER_CONNECT_TIMEOUT_MS);
    });

    try {
      await Promise.race([connectionAttempt, timeoutPromise]);
    } catch (error) {
      active = false;
      closeClient();
      throw error;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  /**
   * @deprecated Legacy WebSocket JSON-RPC transport. Retained through the next
   * tagged release for deployments that have not migrated to Streamable HTTP.
   */
  private async connectWebSocketToServer(server: McpServer): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(server.url);
      let settled = false;
      let timeout: ReturnType<typeof setTimeout>;

      const finishError = (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);

        const pending = this.pendingToolDiscovery.get(server.name);
        if (pending) {
          this.pendingToolDiscovery.delete(server.name);
          pending.reject(error);
        }
        this.connections.delete(server.name);
        this.tools = this.tools.filter((tool) => tool.server !== server.name);
        try {
          ws.close();
        } catch {
          // The socket may already be closed.
        }
        reject(error);
      };

      const toolDiscoveryPromise = new Promise<void>((resolveTools, rejectTools) => {
        this.pendingToolDiscovery.set(server.name, { resolve: resolveTools, reject: rejectTools });
      });
      // A connection can fail before onopen starts awaiting discovery.
      void toolDiscoveryPromise.catch(() => undefined);

      timeout = setTimeout(() => {
        finishError(new Error(
          `MCP WebSocket server "${server.name}" did not open and complete tools/list within ${MCP_SERVER_CONNECT_TIMEOUT_MS}ms`,
        ));
      }, MCP_SERVER_CONNECT_TIMEOUT_MS);

      ws.onopen = async () => {
        if (settled) return;
        console.log(`🟢 Legacy WebSocket connection established to ${server.name}`);
        this.connections.set(server.name, ws);
        this.discoverTools(server.name);
        try {
          await toolDiscoveryPromise;
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          resolve();
        } catch (error) {
          finishError(error);
        }
      };

      ws.onerror = (error) => finishError(error);
      ws.onclose = () => {
        if (!settled) {
          finishError(new Error(`MCP WebSocket server "${server.name}" closed before tool discovery completed`));
        }
      };

      ws.onmessage = (event) => {
        try {
          this.handleMessage(server.name, JSON.parse(event.data));
        } catch (error) {
          finishError(error);
        }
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
  private handleMessage(serverName: string, message: LegacyRpcMessage) {
    if (Array.isArray(message.result?.tools)) {
      const serverTools = legacyMessageTools(message.result.tools, serverName);
      this.tools = [
        ...this.tools.filter((tool) => tool.server !== serverName),
        ...serverTools,
      ];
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
        let message: LegacyRpcMessage;
        try {
          const parsed: unknown = JSON.parse(event.data);
          if (!isRecord(parsed)) {
            throw new Error("Invalid legacy MCP response");
          }
          message = parsed as LegacyRpcMessage;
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

  private getTextFromToolResult(result: unknown): string | null {
    if (!isRecord(result)) return null;

    // Structured MCP output is authoritative. Do not prefer a short textual
    // summary over structured records (for example, total count plus issues[]).
    const structuredContent = result.structuredContent;
    if (isRecord(structuredContent) && Object.keys(structuredContent).length > 0) {
      return JSON.stringify(structuredContent);
    }

    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .filter(isRecord)
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text as string)
      .join("\n");
    return text || null;
  }

}

export const mcpService = new McpService();

// Expose for debugging in non-production builds.
if (typeof window !== "undefined" && runtimeIsDevelopment()) {
  (window as Window & { mcpService?: McpService }).mcpService = mcpService;
}

function runtimeIsDevelopment(): boolean {
  return (import.meta as PolyglotImportMeta).env.MODE !== "production";
}