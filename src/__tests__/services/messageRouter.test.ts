import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callTool: vi.fn(),
}));

vi.mock("@/services/mcpService", () => ({
  mcpService: { callTool: mocks.callTool },
}));
import { MessageRouter } from "@/services/messageRouter";

describe("MessageRouter deterministic MCP candidate selection", () => {
  const router = new MessageRouter();

  it("routes day and time requests to day.get with the caller timezone", async () => {
    const route = await router.routeMessage("What day is it?");

    expect(route).toMatchObject({
      useMCP: true,
      toolName: "day.get",
      serverName: "devo-toolserver",
      arguments: {
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      },
    });
  });

  it("executes a deterministic route directly with its computed arguments", async () => {
    const route = await router.routeMessage("What day is it?");
    mocks.callTool.mockResolvedValue("Today is Monday");

    await expect(router.executeRoute(route)).resolves.toBe("Today is Monday");

    expect(mocks.callTool).toHaveBeenCalledWith(
      "day.get",
      "devo-toolserver",
      {
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      },
    );
  });

  it("prioritizes GitHub search for open issue counts", async () => {
    const route = await router.routeMessage("How many open GitHub issues are there?");

    expect(route).toMatchObject({
      useMCP: true,
      toolName: "github.search_issues",
      serverName: "devo-toolserver",
      arguments: { query: "", state: "open" },
    });
  });

  it("prioritizes the issue search tool for closed issue listings", async () => {
    const route = await router.routeMessage("List all closed GitHub issues");

    expect(route).toMatchObject({
      useMCP: true,
      toolName: "github.search_issues",
      arguments: { query: "", state: "closed" },
    });
  });

  it("preserves all-state intent when no explicit state is requested", async () => {
    const route = await router.routeMessage("List all GitHub issues");

    expect(route).toMatchObject({
      useMCP: true,
      toolName: "github.search_issues",
      arguments: { query: "", state: "all" },
    });
  });

  it('resolves "list them all" from the preceding open GitHub issue-count turn', async () => {
    const history = [
      { role: "user", content: "How many open GitHub issues do we have?" },
      { role: "assistant", content: "Currently, we have 18 open issues in GitHub." },
    ];

    const route = await router.routeMessage("Can you please list them all", history);

    expect(route).toMatchObject({
      useMCP: true,
      toolName: "github.search_issues",
      serverName: "devo-toolserver",
      arguments: { query: "", state: "open" },
    });
  });

  it("does not carry GitHub issue context across an intervening unrelated exchange", async () => {
    const history = [
      { role: "user", content: "How many open GitHub issues do we have?" },
      { role: "assistant", content: "Currently, we have 18 open issues in GitHub." },
      { role: "user", content: "What day is it?" },
      { role: "assistant", content: "Today is Monday." },
    ];

    expect(await router.routeMessage("Can you please list them all", history)).toEqual({
      useMCP: false,
    });
  });

  it("leaves unrelated requests to semantic candidate retrieval", async () => {
    expect(await router.routeMessage("Explain eventual coherence")).toEqual({
      useMCP: false,
    });
  });
});
