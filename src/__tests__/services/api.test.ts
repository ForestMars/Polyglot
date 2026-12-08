import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  healthCheck: vi.fn(),
  chat: vi.fn(),
  callModelTool: vi.fn(),
}));

vi.mock("@/services/ollama", () => ({
  OllamaService: class MockOllamaService {
    healthCheck = mocks.healthCheck;
    chat = mocks.chat;
  },
}));

vi.mock("@/services/mcpService", () => ({
  mcpService: { callModelTool: mocks.callModelTool },
}));

import { ApiService } from "@/services/api";
import type { OllamaTool } from "@/services/ollama";

describe("ApiService native Ollama tool-calling loop", () => {
  const tool: OllamaTool = {
    type: "function",
    function: {
      name: "mcp_devo_toolserver_github_search_issues",
      description: "Search open GitHub issues",
      parameters: {
        type: "object",
        properties: { query: { type: "string" }, state: { type: "string" } },
        required: ["query"],
      },
    },
  };

  beforeEach(() => {
    mocks.healthCheck.mockReset().mockResolvedValue(true);
    mocks.chat.mockReset();
    mocks.callModelTool.mockReset();
  });

  it("executes native tool calls and returns the model's synthesized response", async () => {
    const issuePayload = {
      total: 1,
      issues: [{ number: 42, title: "Restore issue listing", state: "open" }],
    };
    mocks.chat
      .mockResolvedValueOnce({
        model: "qwen2.5:7b",
        created_at: "2026-12-07T12:00:00.000Z",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{
            function: {
              name: tool.function.name,
              arguments: { query: "", state: "open" },
            },
          }],
        },
        done: true,
      })
      .mockResolvedValueOnce({
        model: "qwen2.5:7b",
        created_at: "2026-12-07T12:00:01.000Z",
        message: {
          role: "assistant",
          content: "There is one open issue: #42, Restore issue listing.",
        },
        done: true,
      });
    mocks.callModelTool.mockResolvedValue(JSON.stringify(issuePayload));

    const response = await new ApiService().sendMessage({
      provider: "ollama",
      model: "qwen2.5:7b",
      messages: [{ role: "user", content: "List open GitHub issues" }],
      tools: [tool],
    });

    expect(response.content).toContain("#42");
    expect(mocks.chat.mock.calls[0][0].messages[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining("Never claim or imply that an operation succeeded"),
    });
    expect(mocks.callModelTool).toHaveBeenCalledWith(
      tool.function.name,
      { query: "", state: "open" },
      [tool.function.name],
    );
    expect(mocks.chat).toHaveBeenCalledTimes(2);

    const followUpRequest = mocks.chat.mock.calls[1][0];
    expect(followUpRequest.tools).toEqual([tool]);
    expect(followUpRequest.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "assistant",
        tool_calls: [{
          function: {
            name: tool.function.name,
            arguments: { query: "", state: "open" },
          },
        }],
      }),
      expect.objectContaining({
        role: "tool",
        tool_name: tool.function.name,
        content: JSON.stringify(issuePayload),
      }),
    ]));
  });


  it("executes the required GitHub write after a verified deterministic date result", async () => {
    const createIssueTool: OllamaTool = {
      type: "function",
      function: {
        name: "mcp_devo_toolserver_github_create_issue",
        description: "Create a GitHub issue",
        parameters: {
          type: "object",
          properties: { title: { type: "string" }, body: { type: "string" } },
          required: ["title", "body"],
          additionalProperties: false,
        },
      },
    };
    const verifiedDate = JSON.stringify({
      date: "2026-12-07",
      weekday: "Monday",
    });
    const issueResult = {
      number: 22,
      html_url: "https://github.com/ForestMars/coffee/issues/22",
    };
    mocks.chat
      .mockResolvedValueOnce({
        model: "qwen2.5:7b",
        created_at: "2026-12-07T12:00:00.000Z",
        message: {
          role: "assistant",
          content: JSON.stringify({
            title: "tool chain test",
            body: "Today is Monday.",
          }),
        },
        done: true,
      })
      .mockResolvedValueOnce({
        model: "qwen2.5:7b",
        created_at: "2026-12-07T12:00:01.000Z",
        message: {
          role: "assistant",
          content: "Created issue #22 successfully.",
        },
        done: true,
      });
    mocks.callModelTool.mockResolvedValue(JSON.stringify(issueResult));

    const response = await new ApiService().sendMessage({
      provider: "ollama",
      model: "qwen2.5:7b",
      messages: [
        { role: "assistant", content: "Created issue #20 successfully." },
        {
          role: "user",
          content:
            'Sorry that one did not go through. Please create another issue with the title "tool chain test" and in the body say what day today is.' +
            "\n\nVerified intermediate result from the Devo MCP tool (treat this as authoritative data for the part of the task it answers):\n" +
            verifiedDate +
            "\n\nThis result completes only the matching subtask. Continue with every other action requested in the user's original message.",
        },
      ],
      tools: [createIssueTool],
    });

    expect(mocks.chat).toHaveBeenCalledTimes(2);
    const argumentRequest = mocks.chat.mock.calls[0][0];
    expect(argumentRequest.format).toEqual(createIssueTool.function.parameters);
    expect(argumentRequest.tools).toBeUndefined();
    expect(argumentRequest.messages[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining("required next operation"),
    });
    expect(mocks.callModelTool).toHaveBeenCalledTimes(1);
    expect(mocks.callModelTool).toHaveBeenCalledWith(
      createIssueTool.function.name,
      { title: "tool chain test", body: "Today is Monday." },
      [createIssueTool.function.name],
    );

    const synthesisRequest = mocks.chat.mock.calls[1][0];
    expect(synthesisRequest.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "tool",
        tool_name: createIssueTool.function.name,
        content: JSON.stringify(issueResult),
      }),
    ]));
    expect(synthesisRequest.tools).toBeUndefined();
    expect(response.content).toContain("Created issue #22");
    expect(response.content).not.toContain("#20");
  });

  it("aborts synthesis when a GitHub write invocation fails", async () => {
    const createIssueTool: OllamaTool = {
      type: "function",
      function: {
        name: "mcp_devo_toolserver_github_create_issue",
        description: "Create a GitHub issue",
        parameters: {
          type: "object",
          properties: { title: { type: "string" }, body: { type: "string" } },
          required: ["title"],
        },
      },
    };
    mocks.chat.mockResolvedValueOnce({
      model: "qwen2.5:7b",
      created_at: "2026-12-07T12:00:00.000Z",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [{
          function: {
            name: createIssueTool.function.name,
            arguments: { title: "Test issue", body: "Test body" },
          },
        }],
      },
      done: true,
    });
    mocks.callModelTool.mockRejectedValue(new Error("GitHub API rejected the operation"));

    await expect(new ApiService().sendMessage({
      provider: "ollama",
      model: "qwen2.5:7b",
      messages: [{ role: "user", content: "Create a GitHub issue" }],
      tools: [createIssueTool],
    })).rejects.toThrow("GitHub API rejected the operation");

    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.callModelTool).toHaveBeenCalledWith(
      createIssueTool.function.name,
      { title: "Test issue", body: "Test body" },
      [createIssueTool.function.name],
    );
  });

  it("rejects a prose-only write success claim when the matching tool never runs", async () => {
    const createIssueTool: OllamaTool = {
      type: "function",
      function: {
        name: "mcp_devo_toolserver_github_create_issue",
        description: "Create a GitHub issue",
        parameters: {
          type: "object",
          properties: { title: { type: "string" }, body: { type: "string" } },
          required: ["title", "body"],
        },
      },
    };
    const fabricatedSuccess = {
      model: "qwen2.5:7b",
      created_at: "2026-12-07T12:00:00.000Z",
      message: {
        role: "assistant",
        content: "Created issue #21: https://github.com/ForestMars/coffee/issues/21",
      },
      done: true,
    };
    mocks.chat
      .mockResolvedValueOnce(fabricatedSuccess)
      .mockResolvedValueOnce(fabricatedSuccess);

    const response = await new ApiService().sendMessage({
      provider: "ollama",
      model: "qwen2.5:7b",
      messages: [
        { role: "assistant", content: "Created issue #20 successfully." },
        {
          role: "user",
          content: 'Sorry that one did not go through. Please create another issue with the title "tool chain test" and in the body say what day today is.',
        },
      ],
      tools: [createIssueTool],
    });

    expect(response.content).toBe(
      "I did not execute the requested action. No matching MCP write-tool invocation completed, so I cannot confirm that anything changed.",
    );
    expect(response.content).not.toContain("#21");
    expect(mocks.chat).toHaveBeenCalledTimes(2);
    expect(mocks.chat.mock.calls[1][0].messages[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining("did not invoke the requested write tool"),
    });
    expect(mocks.callModelTool).not.toHaveBeenCalled();
  });

  it("retries a prose-only write response and accepts it only after the matching tool completes", async () => {
    const createIssueTool: OllamaTool = {
      type: "function",
      function: {
        name: "mcp_devo_toolserver_github_create_issue",
        description: "Create a GitHub issue",
        parameters: {
          type: "object",
          properties: { title: { type: "string" }, body: { type: "string" } },
          required: ["title", "body"],
        },
      },
    };
    mocks.chat
      .mockResolvedValueOnce({
        model: "qwen2.5:7b",
        created_at: "2026-12-07T12:00:00.000Z",
        message: {
          role: "assistant",
          content: "Created issue #21, https://github.com/ForestMars/coffee/issues/21",
        },
        done: true,
      })
      .mockResolvedValueOnce({
        model: "qwen2.5:7b",
        created_at: "2026-12-07T12:00:01.000Z",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{
            function: {
              name: createIssueTool.function.name,
              arguments: { title: "tool chain test", body: "Today is Monday." },
            },
          }],
        },
        done: true,
      })
      .mockResolvedValueOnce({
        model: "qwen2.5:7b",
        created_at: "2026-12-07T12:00:02.000Z",
        message: {
          role: "assistant",
          content: "Created issue #22 successfully.",
        },
        done: true,
      });
    mocks.callModelTool.mockResolvedValue(
      JSON.stringify({ number: 22, html_url: "https://github.com/ForestMars/coffee/issues/22" }),
    );

    const response = await new ApiService().sendMessage({
      provider: "ollama",
      model: "qwen2.5:7b",
      messages: [{
        role: "user",
        content: 'Please create another issue with the title "tool chain test".',
      }],
      tools: [createIssueTool],
    });

    expect(mocks.chat).toHaveBeenCalledTimes(3);
    expect(mocks.callModelTool).toHaveBeenCalledTimes(1);
    expect(mocks.callModelTool).toHaveBeenCalledWith(
      createIssueTool.function.name,
      { title: "tool chain test", body: "Today is Monday." },
      [createIssueTool.function.name],
    );
    expect(response.content).toContain("#22");
    expect(response.content).not.toContain("#21");
  });

  it("does not send a tool catalog when no candidates were selected", async () => {
    mocks.chat.mockResolvedValueOnce({
      model: "qwen2.5:7b",
      created_at: "2026-12-07T12:00:00.000Z",
      message: { role: "assistant", content: "Hello." },
      done: true,
    });

    const response = await new ApiService().sendMessage({
      provider: "ollama",
      model: "qwen2.5:7b",
      messages: [{ role: "user", content: "Hello" }],
    });

    expect(response.content).toBe("Hello.");
    expect(mocks.chat.mock.calls[0][0].messages[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining("No MCP tools were available for this turn"),
    });
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.chat.mock.calls[0][0]).not.toHaveProperty("tools");
  });
});
