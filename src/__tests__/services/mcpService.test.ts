import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clients: [] as Array<{ callTool: ReturnType<typeof vi.fn> }>,
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => {
  class MockClient {
    connect = vi.fn().mockResolvedValue(undefined);
    listTools = vi.fn().mockResolvedValue({
      tools: [
        {
          name: "day.get",
          description: "Get today's date and weekday in the client timezone",
          inputSchema: {
            type: "object",
            properties: { timezone: { type: "string" } },
            required: ["timezone"],
          },
          annotations: { readOnlyHint: true },
        },
        {
          name: "github.search_issues",
          description: "Search project issues in the configured GitHub repository",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
              state: { type: "string" },
            },
            required: ["query"],
          },
          annotations: { readOnlyHint: true },
        },
        {
          name: "github.create_issue",
          description: "Create a new project issue",
          inputSchema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          },
        },
      ],
    });
    callTool = vi.fn().mockImplementation(async ({ name }: { name: string }) => {
      if (name === "github.search_issues") {
        return {
          content: [{ type: "text", text: "Found 18 open issues." }],
          structuredContent: {
            total: 18,
            issues: [{ number: 42, title: "Restore issue listing", state: "open" }],
          },
        };
      }
      return {
        content: [{ type: "text", text: "Today is Monday" }],
        structuredContent: { date: "2026-12-07", weekday: "Monday" },
      };
    });
    close = vi.fn().mockResolvedValue(undefined);

    constructor() {
      mocks.clients.push(this);
    }
  }

  return { Client: MockClient };
});

vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class MockTransport {
    constructor(public url: URL) {}
  },
}));

describe("McpService Streamable HTTP and request-scoped tool selection", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.clients.length = 0;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/embed")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { input: string | string[] };
        if (Array.isArray(body.input)) {
          return {
            ok: true,
            json: async () => ({
              embeddings: body.input.map((document) =>
                document.includes("Tool: day.get") ? [1, 0] : [0, 1],
              ),
            }),
          } as Response;
        }
        return {
          ok: true,
          json: async () => ({
            embeddings: [body.input.toLowerCase().includes("day") ? [1, 0] : [0, 1]],
          }),
        } as Response;
      }

      return {
        ok: true,
        json: async () => ({
          servers: [
            {
              name: "devo-toolserver",
              description: "Devo MCP toolserver",
              url: "http://localhost:8000/mcp",
              transport: "streamable-http",
            },
          ],
        }),
      } as Response;
    }) as typeof fetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("discovers the complete MCP catalog and retains full input schemas locally", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const tools = mcpService.getAvailableTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "day.get",
      "github.search_issues",
      "github.create_issue",
    ]);
    expect(tools[0].inputSchema).toMatchObject({
      type: "object",
      required: ["timezone"],
    });
  });

  it("exposes only the semantically relevant read-only tool with its native schema", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const tools = await mcpService.getModelToolsForMessage(
      "What day is it?",
      "http://localhost:11434",
    );

    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      type: "function",
      function: {
        name: "mcp_devo_toolserver_day_get",
        description: "Get today's date and weekday in the client timezone",
        parameters: {
          type: "object",
          required: ["timezone"],
        },
      },
    });
    expect(tools.some((tool) => tool.function.name.includes("create_issue"))).toBe(false);
  });

  it("uses deterministic candidates ahead of semantic ranking", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const tools = await mcpService.getModelToolsForMessage(
      "What day is it?",
      "http://localhost:11434",
      5,
      ["github.search_issues"],
    );

    expect(tools.map((tool) => tool.function.name)).toEqual([
      "mcp_devo_toolserver_github_search_issues",
    ]);
  });

  it("preserves structured issue records instead of returning only the text summary", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const functionName = "mcp_devo_toolserver_github_search_issues";
    const result = await mcpService.callModelTool(
      functionName,
      { query: "", state: "open" },
      [functionName],
    );

    expect(JSON.parse(result)).toMatchObject({
      total: 18,
      issues: [{ number: 42, title: "Restore issue listing", state: "open" }],
    });
  });

  it("does not expose or automatically execute write-capable tools", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    await expect(
      mcpService.callModelTool(
        "mcp_devo_toolserver_github_create_issue",
        { title: "Unexpected write" },
        ["mcp_devo_toolserver_github_create_issue"],
      ),
    ).rejects.toThrow("not registered as safe for automatic execution");
    expect(mocks.clients[0].callTool).not.toHaveBeenCalled();
  });

  it("falls back to lexical tool retrieval when the embedding model is unavailable", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/embed")) {
        return { ok: false, status: 404, text: async () => "model not found" } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          servers: [{
            name: "devo-toolserver",
            description: "Devo MCP toolserver",
            url: "http://localhost:8000/mcp",
            transport: "streamable-http",
          }],
        }),
      } as Response;
    });

    const tools = await mcpService.getModelToolsForMessage(
      "Search GitHub issues",
      "http://localhost:11434",
    );

    expect(tools.map((tool) => tool.function.name)).toContain(
      "mcp_devo_toolserver_github_search_issues",
    );
    expect(tools.some((tool) => tool.function.name.includes("create_issue"))).toBe(false);
  });
});
