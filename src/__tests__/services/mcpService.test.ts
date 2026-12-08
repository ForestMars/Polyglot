import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clients: [] as Array<{ callTool: ReturnType<typeof vi.fn> }>,
  calls: [] as Array<{ server: string; tool: string }>,
  configuredServers: null as null | Array<{
    name: string;
    description: string;
    url: string;
    transport: "streamable-http" | "websocket";
  }>,
  serverBehaviors: {} as Record<string, {
    connect?: () => Promise<void>;
    tools?: Array<Record<string, unknown>>;
  }>,
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => {
  const defaultTools = [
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
        {
          name: "github.comment_issue",
          description: "Add a comment to a GitHub issue",
          inputSchema: {
            type: "object",
            properties: { issue_number: { type: "integer" }, body: { type: "string" } },
            required: ["issue_number", "body"],
          },
        },
        {
          name: "github.closes_issue",
          description: "Close a GitHub issue",
          inputSchema: {
            type: "object",
            properties: { issue_number: { type: "integer" } },
            required: ["issue_number"],
          },
        },
        {
          name: "foo.bar_read",
          description: "Read the first collision fixture",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "foo_bar.read",
          description: "Read the second collision fixture",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: `get_${"x".repeat(50)}_read`,
          description: "Read the first long-name collision fixture",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: `get_${"x".repeat(50)}_read_other`,
          description: "Read the second long-name collision fixture",
          inputSchema: { type: "object", properties: {} },
        },
        ...[
          "grafana.dashboard_read",
          "grafana.generate_report",
          "grafana.validate_provisioning_file",
          "grafana.render_dashboard",
          "grafana.suggest_alert",
          "github.get_or_create_user",
          "github.list_and_delete_issues",
        ].map((name) => ({
          name,
          description: `Unannotated tool ${name}`,
          inputSchema: { type: "object", properties: {} },
        })),

  ];

  class MockClient {
    private host = "";
    connect = vi.fn().mockImplementation(async (transport: { url: URL }) => {
      this.host = transport.url.host;
      await mocks.serverBehaviors[this.host]?.connect?.();
    });
    listTools = vi.fn().mockImplementation(async () => ({
      tools: mocks.serverBehaviors[this.host]?.tools ?? defaultTools,
    }));
    callTool = vi.fn().mockImplementation(async ({ name }: { name: string }) => {
      mocks.calls.push({ server: this.host, tool: name });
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
    mocks.calls.length = 0;
    mocks.configuredServers = null;
    mocks.serverBehaviors = {};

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
          servers: mocks.configuredServers ?? [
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
    vi.useRealTimers();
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
      "github.comment_issue",
      "github.closes_issue",
      "foo.bar_read",
      "foo_bar.read",
      `get_${"x".repeat(50)}_read`,
      `get_${"x".repeat(50)}_read_other`,
      "grafana.dashboard_read",
      "grafana.generate_report",
      "grafana.validate_provisioning_file",
      "grafana.render_dashboard",
      "grafana.suggest_alert",
      "github.get_or_create_user",
      "github.list_and_delete_issues",
    ]);
    expect(tools[0].inputSchema).toMatchObject({
      type: "object",
      required: ["timezone"],
    });
  });

  it("bounds readiness waits and reports when initialization has settled", async () => {
    const { mcpService } = await import("@/services/mcpService");

    await expect(mcpService.waitUntilReady(1)).resolves.toBe(false);

    await mcpService.initialize();

    await expect(mcpService.waitUntilReady(1)).resolves.toBe(true);
  });

  it("settles readiness when the MCP configuration cannot be fetched", async () => {
    const { mcpService } = await import("@/services/mcpService");
    vi.mocked(fetch).mockRejectedValue(new Error("MCP config unavailable"));

    await expect(mcpService.initialize()).resolves.toBeUndefined();
    await expect(mcpService.waitUntilReady(1)).resolves.toBe(true);
    expect(mcpService.getAvailableTools()).toEqual([]);
  });

  it("bounds configuration fetches when both config endpoints stall", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockImplementation(() => new Promise<Response>(() => undefined));

    const { mcpService } = await import("@/services/mcpService");
    const initialization = mcpService.initialize();

    await vi.advanceTimersByTimeAsync(4_000);
    await expect(initialization).resolves.toBeUndefined();
    await expect(mcpService.waitUntilReady(1)).resolves.toBe(true);
    expect(mcpService.getAvailableTools()).toEqual([]);
  });

  it("times out a stalled server without blocking healthy server discovery", async () => {
    vi.useFakeTimers();
    mocks.configuredServers = [
      {
        name: "stalled",
        description: "Server that never completes initialize",
        url: "http://stalled.local/mcp",
        transport: "streamable-http",
      },
      {
        name: "healthy",
        description: "Healthy independent MCP server",
        url: "http://healthy.local/mcp",
        transport: "streamable-http",
      },
    ];
    mocks.serverBehaviors["stalled.local"] = {
      connect: () => new Promise<void>(() => undefined),
    };
    mocks.serverBehaviors["healthy.local"] = {
      tools: [{
        name: "search_read",
        description: "Search healthy server data",
        inputSchema: { type: "object", properties: {} },
      }],
    };

    const { mcpService } = await import("@/services/mcpService");
    const initialization = mcpService.initialize();

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(initialization).resolves.toBeUndefined();
    await expect(mcpService.waitUntilReady(1)).resolves.toBe(true);
    expect(mcpService.getAvailableTools()).toEqual([
      expect.objectContaining({ name: "search_read", server: "healthy" }),
    ]);
  });

  it("exposes the semantically relevant tool with its native schema", async () => {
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

  it("assigns unique function names and dispatches colliding names to the exact MCP tools", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const originalNames = [
      "foo.bar_read",
      "foo_bar.read",
      `get_${"x".repeat(50)}_read`,
      `get_${"x".repeat(50)}_read_other`,
    ];
    const tools = await mcpService.getModelToolsForMessage(
      "Read these tools",
      "http://localhost:11434",
      5,
      originalNames,
    );
    const functionNames = tools.map((tool) => tool.function.name);

    expect(tools).toHaveLength(4);
    expect(new Set(functionNames).size).toBe(4);

    await Promise.all(
      functionNames.map((functionName) =>
        mcpService.callModelTool(functionName, {}, functionNames),
      ),
    );

    const calledNames = mocks.calls.map((call) => call.tool).sort();
    expect(calledNames).toEqual([...originalNames].sort());
  });

  it("keeps normalized function names unique across MCP servers and dispatches to the exact server", async () => {
    mocks.configuredServers = [
      {
        name: "foo_bar",
        description: "First collision server",
        url: "http://foo-bar.local/mcp",
        transport: "streamable-http",
      },
      {
        name: "foo",
        description: "Second collision server",
        url: "http://foo.local/mcp",
        transport: "streamable-http",
      },
    ];
    mocks.serverBehaviors["foo-bar.local"] = {
      tools: [{
        name: "baz_read",
        description: "Read from the first server",
        inputSchema: { type: "object", properties: {} },
      }],
    };
    mocks.serverBehaviors["foo.local"] = {
      tools: [{
        name: "bar_baz_read",
        description: "Read from the second server",
        inputSchema: { type: "object", properties: {} },
      }],
    };

    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const tools = await mcpService.getModelToolsForMessage(
      "Read from both servers",
      "http://localhost:11434",
      5,
      ["baz_read", "bar_baz_read"],
    );
    const functionNames = tools.map((tool) => tool.function.name);

    expect(tools).toHaveLength(2);
    expect(new Set(functionNames).size).toBe(2);

    await Promise.all(
      functionNames.map((functionName) =>
        mcpService.callModelTool(functionName, {}, functionNames),
      ),
    );

    expect(mocks.calls).toEqual(expect.arrayContaining([
      { server: "foo-bar.local", tool: "baz_read" },
      { server: "foo.local", tool: "bar_baz_read" },
    ]));
  });

  it("exposes schema-bearing tools regardless of annotations or mutation-like names", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const candidates = [
      "grafana.dashboard_read",
      "grafana.generate_report",
      "grafana.validate_provisioning_file",
      "grafana.render_dashboard",
      "grafana.suggest_alert",
      "github.get_or_create_user",
      "github.list_and_delete_issues",
    ];
    const tools = await mcpService.getModelToolsForMessage(
      "Use the selected tools",
      "http://localhost:11434",
      10,
      candidates,
    );
    const functionNames = tools.map((tool) => tool.function.name);

    expect(functionNames).toEqual(candidates.map((name) =>
      `mcp_devo_toolserver_${name.replace(".", "_")}`,
    ));

    await mcpService.callModelTool(
      "mcp_devo_toolserver_grafana_generate_report",
      {},
      functionNames,
    );
    expect(mocks.calls).toContainEqual({
      server: "localhost:8000",
      tool: "grafana.generate_report",
    });
  });

  it("keeps the local email tool out of automatic model selection until it is separately tested", async () => {
    mocks.configuredServers = [
      {
        name: "devo-toolserver",
        description: "Devo containerized MCP toolserver",
        url: "http://localhost:8000/mcp",
        transport: "streamable-http",
      },
      {
        name: "email-tool",
        description: "Local email MCP server",
        url: "http://email.local/mcp",
        transport: "streamable-http",
      },
    ];
    mocks.serverBehaviors["email.local"] = {
      tools: [{
        name: "send_email",
        description: "Send an email",
        inputSchema: {
          type: "object",
          properties: {
            to: { type: "string" },
            subject: { type: "string" },
            body: { type: "string" },
          },
          required: ["to", "subject", "body"],
        },
      }],
    };

    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    expect(mcpService.getAvailableTools()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "send_email", server: "email-tool" }),
      ]),
    );

    const tools = await mcpService.getModelToolsForMessage(
      "Send an email and create a GitHub issue",
      "http://localhost:11434",
      5,
      ["send_email", "github.create_issue"],
    );

    expect(tools.map((tool) => tool.function.name)).toEqual([
      "mcp_devo_toolserver_github_create_issue",
    ]);
  });

  it("selects the remaining GitHub write tool after deterministic day routing", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const prompt =
      'Ok please create another issue with the title "tool chain test" and in the body say what day today is.';
    const tools = await mcpService.getModelToolsForMessage(
      prompt,
      "http://localhost:11434",
      5,
      [],
      [{ serverName: "devo-toolserver", toolName: "day.get" }],
    );
    const functionNames = tools.map((tool) => tool.function.name);

    expect(functionNames).toContain("mcp_devo_toolserver_github_create_issue");
    expect(functionNames).not.toContain("mcp_devo_toolserver_day_get");

    await mcpService.callModelTool(
      "mcp_devo_toolserver_github_create_issue",
      { title: "tool chain test", body: "Today is Monday." },
      functionNames,
    );
    expect(mocks.calls).toContainEqual({
      server: "localhost:8000",
      tool: "github.create_issue",
    });
  });

  it("exposes and dispatches GitHub create, comment, and close operations", async () => {
    const { mcpService } = await import("@/services/mcpService");
    await mcpService.initialize();

    const candidates = [
      "github.create_issue",
      "github.comment_issue",
      "github.closes_issue",
    ];
    const tools = await mcpService.getModelToolsForMessage(
      "Create an issue, comment on an issue, and close an issue",
      "http://localhost:11434",
      5,
      candidates,
    );
    const functionNames = tools.map((tool) => tool.function.name);

    expect(functionNames).toEqual(candidates.map((name) =>
      `mcp_devo_toolserver_${name.replace(".", "_")}`,
    ));

    await Promise.all(functionNames.map((functionName) =>
      mcpService.callModelTool(functionName, {}, functionNames),
    ));
    expect(mocks.calls.map((call) => call.tool)).toEqual(
      expect.arrayContaining(candidates),
    );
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
      "Create a GitHub issue",
      "http://localhost:11434",
    );

    expect(tools.map((tool) => tool.function.name)).toContain(
      "mcp_devo_toolserver_github_create_issue",
    );
  });
});
