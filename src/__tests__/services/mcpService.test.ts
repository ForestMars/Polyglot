import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  clients: [] as any[],
}));

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  class MockClient {
    connect = vi.fn().mockResolvedValue(undefined);
    listTools = vi.fn().mockResolvedValue({
      tools: [
        {
          name: 'day.get',
          description: "Get today's date in the calling client's timezone",
          inputSchema: {
            type: 'object',
            properties: { timezone: { type: 'string' } },
            required: ['timezone'],
          },
        },
        {
          name: 'github.search_issues',
          description: 'Search GitHub issues',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
          },
        },
      ],
    });
    callTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: '{"date":"2026-12-07","text":"Today is Monday"}' }],
      structuredContent: {
        date: '2026-12-07',
        text: 'Today is Monday',
        timezone: 'America/New_York',
      },
    });
    close = vi.fn().mockResolvedValue(undefined);

    constructor() {
      mocks.clients.push(this);
    }
  }

  return { Client: MockClient };
});

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class MockTransport {
    constructor(public url: URL) {}
  },
}));

describe('McpService Streamable HTTP discovery and invocation', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.clients.length = 0;

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        servers: [
          {
            name: 'devo-toolserver',
            description: 'Devo MCP toolserver',
            url: 'http://localhost:8000/mcp',
            transport: 'streamable-http',
          },
        ],
      }),
    }) as any;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // @ts-ignore
    delete (global as any).fetch;
  });

  it('discovers Devo tools with their full MCP input schemas', async () => {
    const { mcpService } = await import('@/services/mcpService');

    await mcpService.initialize();

    const tools = mcpService.getAvailableTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'day.get',
      'github.search_issues',
    ]);
    expect(tools.every((tool) => tool.server === 'devo-toolserver')).toBe(true);
    expect(tools[0].inputSchema).toMatchObject({
      type: 'object',
      required: ['timezone'],
    });

    const prompt = mcpService.getCachedSystemPrompt();
    expect(prompt).toContain('day.get');
    expect(prompt).toContain('github.search_issues');
    expect(prompt).toContain('"inputSchema"');
  });

  it('invokes a discovered tool through the Devo Streamable HTTP client', async () => {
    const { mcpService } = await import('@/services/mcpService');
    await mcpService.initialize();

    const result = await mcpService.callTool(
      'day.get',
      'devo-toolserver',
      { timezone: 'America/New_York' },
    );

    expect(result).toBe('Today is Monday');
    expect(mocks.clients).toHaveLength(1);
    expect(mocks.clients[0].callTool).toHaveBeenCalledWith({
      name: 'day.get',
      arguments: { timezone: 'America/New_York' },
    });
  });
});
