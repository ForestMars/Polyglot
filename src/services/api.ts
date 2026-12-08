// src/services/api.ts
import {
  OllamaService,
  type OllamaMessage,
  type OllamaRequest,
  type OllamaResponse,
  type OllamaTool,
} from "./ollama";
import { OpenRouterService } from "./providers/openrouter";
import { TogetherService } from "./providers/together";
import { GroqService } from "./providers/groq";
import { MistralService } from "./providers/mistral";
import { OvenRouterService } from "./providers/ovenrouter";
import { mcpService } from "@/services/mcpService";


const WRITE_OPERATION_ALIASES: Record<string, string[]> = {
  create: ["create", "add", "make", "open", "file", "raise", "submit"],
  update: ["update", "edit", "modify", "change", "set", "rename"],
  delete: ["delete", "remove"],
  close: ["close", "resolve"],
  reopen: ["reopen"],
  comment: ["comment", "reply"],
  send: ["send", "email"],
  post: ["post", "publish"],
  assign: ["assign"],
  merge: ["merge"],
  archive: ["archive"],
  restore: ["restore"],
  approve: ["approve"],
  reject: ["reject"],
};

const TOOL_VERB_TO_OPERATION = Object.fromEntries(
  Object.entries(WRITE_OPERATION_ALIASES).flatMap(([operation, aliases]) =>
    aliases.map((alias) => [alias, operation]),
  ),
) as Record<string, string>;

function hasWriteActionRequest(message: string, aliases: string[]): boolean {
  const action = `(?:${aliases.join("|")})`;
  const patterns = [
    new RegExp(`^\\s*(?:please\\s+)?${action}\\b`, "i"),
    new RegExp(`\\bplease\\s+${action}\\b`, "i"),
    new RegExp(`\\b(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?${action}\\b`, "i"),
    new RegExp(`\\b(?:i need|i want|i'd like|i would like)\\s+you\\s+to\\s+${action}\\b`, "i"),
    new RegExp(`\\bgo ahead and\\s+${action}\\b`, "i"),
  ];
  return patterns.some((pattern) => pattern.test(message));
}

function getRequestedWriteOperations(message: string): string[] {
  return Object.entries(WRITE_OPERATION_ALIASES)
    .filter(([, aliases]) => hasWriteActionRequest(message, aliases))
    .map(([operation]) => operation);
}

function normalizeToolToken(token: string): string {
  return token.endsWith("s") && token.length > 3 ? token.slice(0, -1) : token;
}

function getMatchingWriteToolNames(
  message: string,
  tools: OllamaTool[],
  requestedOperations: string[],
): string[] {
  const requestTokens = new Set(
    (message.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(normalizeToolToken),
  );

  return tools
    .filter((tool) => {
      const nameTokens = tool.function.name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      const operationIndex = nameTokens.findIndex((token) => TOOL_VERB_TO_OPERATION[token]);
      if (operationIndex < 0) return false;

      const operation = TOOL_VERB_TO_OPERATION[nameTokens[operationIndex]];
      if (!requestedOperations.includes(operation)) return false;

      const resourceTokens = nameTokens
        .slice(operationIndex + 1)
        .filter((token) => token !== "tool" && token !== "tools" && !/^v\d+$/.test(token))
        .map(normalizeToolToken);

      return resourceTokens.length > 0 &&
        resourceTokens.some((token) => requestTokens.has(token));
    })
    .map((tool) => tool.function.name);
}

const UNVERIFIED_WRITE_RESPONSE =
  "I did not execute the requested action. No matching MCP write-tool invocation completed, so I cannot confirm that anything changed.";

export interface ChatRequest {
  provider: string;
  model: string;
  messages: Array<{ role: "user" | "assistant" | "system"; content: string }>;
  apiKey?: string;
  baseUrl?: string;
  /** Request-scoped native tools selected for this user turn. */
  tools?: OllamaTool[];
}

export interface ChatResponse {
  content: string;
  provider: string;
  model: string;
  timestamp: Date;
  responseTime?: number; // Total time in milliseconds from request to response
}

export class ApiService {
  private ollamaService: OllamaService;
  private openRouterService: OpenRouterService | null = null;
  private togetherService: TogetherService | null = null;
  private groqService: GroqService | null = null;
  private mistralService: MistralService | null = null;

  constructor() {
    this.ollamaService = new OllamaService();
  }

  private getOpenRouterService(apiKey: string): OpenRouterService {
    if (
      !this.openRouterService ||
      this.openRouterService["apiKey"] !== apiKey
    ) {
      this.openRouterService = new OpenRouterService(apiKey);
    }
    return this.openRouterService;
  }

  private getTogetherService(apiKey: string): TogetherService {
    if (!this.togetherService || this.togetherService["apiKey"] !== apiKey) {
      this.togetherService = new TogetherService(apiKey);
    }
    return this.togetherService;
  }

  private getGroqService(apiKey: string): GroqService {
    if (!this.groqService || this.groqService["apiKey"] !== apiKey) {
      this.groqService = new GroqService(apiKey);
    }
    return this.groqService;
  }

  private getMistralService(apiKey: string): MistralService {
    if (!this.mistralService || this.mistralService["apiKey"] !== apiKey) {
      this.mistralService = new MistralService(apiKey);
    }
    return this.mistralService;
  }

  async sendMessage(request: ChatRequest): Promise<ChatResponse> {
    const { provider, model, messages, baseUrl } = request;

    // @TODO Move configuration into declarative yaml. 
    try {
      switch (provider) {
        case "ollama":
          return await this.handleOllamaRequest(model, messages, baseUrl, request.tools ?? []);
        case "openai":
          return await this.handleOpenAIRequest(
            model,
            messages,
            request.apiKey,
          );
        case "anthropic":
          return await this.handleAnthropicRequest(
            model,
            messages,
            request.apiKey,
          );
        case "google":
          return await this.handleGoogleRequest(
            model,
            messages,
            request.apiKey,
          );
        case "openrouter":
          return await this.handleOpenRouterRequest(
            model,
            messages,
            request.apiKey,
          );
        case "together":
          return await this.handleTogetherRequest(
            model,
            messages,
            request.apiKey,
          );
        case "groq":
          return await this.handleGroqRequest(model, messages, request.apiKey);
        case "mistral":
          return await this.handleMistralRequest(
            model,
            messages,
            request.apiKey,
          );
        case "ovenrouter":
          return await this.handleOvenRouterRequest(messages, baseUrl);
        default:
          throw new Error(`Unsupported provider: ${provider}`);
      }
    } catch (error) {
      console.error(`API request failed for ${provider}:`, error);
      throw error;
    }
  }

  private async handleOllamaRequest(
    model: string,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    baseUrl?: string,
    tools: OllamaTool[] = [],
  ): Promise<ChatResponse> {
    console.log("[handleOllamaRequest] Starting request with model:", model);
    console.log("[handleOllamaRequest] Base URL:", baseUrl || "default");
    console.log("[handleOllamaRequest] Request-scoped MCP tools:", tools.map((tool) => tool.function.name));

    const ollamaService = new OllamaService(baseUrl);
    try {
      const isHealthy = await ollamaService.healthCheck();
      if (!isHealthy) {
        throw new Error(
          "Ollama is not running. Please start Ollama and ensure it's accessible at the configured URL.",
        );
      }

      const conversation: OllamaMessage[] = messages.map((message) => ({
        role: message.role,
        content: message.content,
      }));
      const hasVerifiedMcpResult = conversation.some(
        (message) =>
          message.role === "user" &&
          message.content.includes("Verified result from the Devo MCP tool"),
      );
      const mcpInstructions = tools.length > 0
        ? "MCP execution instructions: Use an available tool when the user asks you to perform an operation it supports. When a request requires multiple operations, invoke the necessary tools in sequence and use verified results from earlier calls as inputs to later calls. If a required tool is not available, say that you did not execute that operation. Never claim or imply that an operation succeeded unless the corresponding tool call returned a successful result. Tool results are authoritative. If a tool call fails, report that failure; do not describe the requested operation as completed."
        : hasVerifiedMcpResult
          ? "MCP execution instructions: A verified MCP tool result is included in the latest user message. Treat it as authoritative and do not claim operations beyond those it confirms."
          : "MCP execution instructions: No MCP tools were available for this turn. You may answer general questions, but do not claim to have created, updated, commented on, closed, sent, or otherwise changed any external resource. State clearly that no external operation was executed.";
      conversation.unshift({ role: "system", content: mcpInstructions });
      const allowedFunctionNames = new Set(tools.map((tool) => tool.function.name));
      const latestUserMessage = [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
      const requestedWriteOperations = getRequestedWriteOperations(latestUserMessage);
      const requiredWriteToolNames = getMatchingWriteToolNames(
        latestUserMessage,
        tools,
        requestedWriteOperations,
      );
      const completedToolNames = new Set<string>();
      let availableTools = [...tools];
      const maxToolRounds = 5;
      const startedAt = Date.now();
      let response: OllamaResponse | undefined;

      // A deterministic route (for example day.get) may already have
      // satisfied one part of a compound request. When exactly one matching
      // write tool remains, do not ask the model to decide whether to call it.
      // Use Ollama's schema-constrained output to obtain its arguments, then
      // dispatch the MCP operation here.
      if (hasVerifiedMcpResult && requiredWriteToolNames.length === 1) {
        const functionName = requiredWriteToolNames[0];
        const requiredTool = tools.find((tool) => tool.function.name === functionName);
        if (!requiredTool) {
          throw new Error(`Required follow-on MCP tool "${functionName}" is not available`);
        }

        console.log(
          "[handleOllamaRequest] Preparing required follow-on MCP tool arguments",
          { functionName },
        );
        const argumentResponse = await ollamaService.chat({
          model,
          messages: [
            {
              role: "system",
              content:
                `Prepare the arguments for the required next operation using the user's request and verified intermediate tool results. The operation "${functionName}" is required to complete the request. Return only a JSON object matching the supplied schema. Do not decide whether to perform the operation, do not answer the user, and do not invent external results. Use verified intermediate values for any requested fields.`,
            },
            { role: "user", content: latestUserMessage },
          ],
          format: requiredTool.function.parameters,
          stream: false,
          options: { temperature: 0 },
        });

        let parsedArguments: unknown;
        try {
          parsedArguments = JSON.parse(argumentResponse.message.content ?? "");
        } catch {
          throw new Error(
            `Model did not return valid JSON arguments for required MCP tool "${functionName}"`,
          );
        }
        if (
          typeof parsedArguments !== "object" ||
          parsedArguments === null ||
          Array.isArray(parsedArguments)
        ) {
          throw new Error(
            `Model returned invalid arguments for required MCP tool "${functionName}"`,
          );
        }

        const argumentsValue = parsedArguments as Record<string, unknown>;
        const resultText = await mcpService.callModelTool(
          functionName,
          argumentsValue,
          [...allowedFunctionNames],
        );
        completedToolNames.add(functionName);
        allowedFunctionNames.delete(functionName);
        availableTools = availableTools.filter(
          (tool) => tool.function.name !== functionName,
        );

        conversation.push({
          role: "assistant",
          content: "",
          tool_calls: [{
            function: { name: functionName, arguments: argumentsValue },
          }],
        });
        conversation.push({
          role: "tool",
          tool_name: functionName,
          content: resultText,
        });
        conversation.unshift({
          role: "system",
          content:
            `Execution record: the required operation "${functionName}" has now run and returned successfully. Its tool result is authoritative. Do not claim a different or additional external operation has completed unless its own tool call returns successfully. Summarize the completed request using the verified tool results.`,
        });

        console.log(
          "[handleOllamaRequest] Required follow-on MCP tool completed",
          { functionName },
        );
      }

      for (let round = 0; round <= maxToolRounds; round += 1) {
        const request: OllamaRequest = {
          model,
          messages: conversation,
          ...(availableTools.length > 0 && round < maxToolRounds ? { tools: availableTools } : {}),
          stream: false,
          options: { temperature: 0.7, top_p: 0.9 },
        };

        response = await ollamaService.chat(request);
        const toolCalls = response.message.tool_calls ?? [];

        if (toolCalls.length === 0) {
          const missingWriteTools = requiredWriteToolNames.filter(
            (functionName) => !completedToolNames.has(functionName),
          );
          const writeRequestUnverified = requestedWriteOperations.length > 0 &&
            (requiredWriteToolNames.length === 0 || missingWriteTools.length > 0);

          if (writeRequestUnverified) {
            if (!writeToolRetryUsed && tools.length > 0 && round < maxToolRounds) {
              writeToolRetryUsed = true;
              console.warn(
                "[handleOllamaRequest] Explicit write request returned without a matching tool call; retrying once",
                {
                  requestedWriteOperations,
                  requiredWriteToolNames,
                  completedToolNames: [...completedToolNames],
                },
              );
              conversation.unshift({
                role: "system",
                content:
                  "Execution guard: Your previous response did not invoke the requested write tool, so the requested action has not been confirmed. Do not repeat or rely on any claimed issue number, URL, or success message from conversation history. Invoke the matching write tool now. A tool being present in the catalog is not evidence that it ran. If no matching tool applies, state that the action was not executed.",
              });
              continue;
            }

            console.error(
              "[handleOllamaRequest] Refusing an unverified write response",
              {
                requestedWriteOperations,
                requiredWriteToolNames,
                completedToolNames: [...completedToolNames],
              },
            );
            return {
              content: UNVERIFIED_WRITE_RESPONSE,
              provider: "ollama",
              model: response.model,
              timestamp: new Date(response.created_at),
              responseTime: Date.now() - startedAt,
            };
          }

          return {
            content: response.message.content ?? "",
            provider: "ollama",
            model: response.model,
            timestamp: new Date(response.created_at),
            responseTime: Date.now() - startedAt,
          };
        }

        if (round === maxToolRounds) {
          throw new Error(`Model exceeded the maximum of ${maxToolRounds} MCP tool rounds`);
        }

        // Preserve the assistant's native tool_calls message in the history,
        // then append one tool result message for each execution.
        conversation.push({
          role: "assistant",
          content: response.message.content ?? "",
          tool_calls: toolCalls,
        });

        for (const toolCall of toolCalls) {
          const functionName = toolCall.function?.name;
          const args = toolCall.function?.arguments;

          if (!functionName || !args || typeof args !== "object" || Array.isArray(args)) {
            throw new Error("Model returned an invalid MCP tool call");
          }

          // A failed invocation aborts synthesis. Passing an error string back
          // to the model can still produce a fabricated success claim.
          if (!allowedFunctionNames.has(functionName)) {
            throw new Error(`Tool "${functionName}" is not available for this request or has already executed`);
          }
          const resultText = await mcpService.callModelTool(
            functionName,
            args,
            [...allowedFunctionNames],
          );
          completedToolNames.add(functionName);
          allowedFunctionNames.delete(functionName);
          availableTools = availableTools.filter(
            (tool) => tool.function.name !== functionName,
          );

          conversation.push({
            role: "tool",
            tool_name: functionName,
            content: resultText,
          });
        }
      }

      throw new Error("Ollama tool-calling loop ended unexpectedly");
    } catch (error) {
      console.error("[handleOllamaRequest] Request failed:", error);
      throw error;
    }
  }

  private async handleOpenAIRequest(
    model: string,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    apiKey?: string,
  ): Promise<ChatResponse> {
    if (!apiKey) {
      throw new Error("OpenAI API key is required");
    }

    // TODO: Implement actual OpenAI API call
    // For now, return a mock response
    const startTime = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const endTime = Date.now();

    return {
      content: `Mock OpenAI response using ${model}. This is a placeholder until you implement the actual OpenAI API integration.`,
      provider: "openai",
      model,
      timestamp: new Date(),
      responseTime: endTime - startTime,
    };
  }

  private async handleAnthropicRequest(
    model: string,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    apiKey?: string,
  ): Promise<ChatResponse> {
    if (!apiKey) {
      throw new Error("Anthropic API key is required");
    }

    // TODO: Implement actual Anthropic API call
    const startTime = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const endTime = Date.now();

    return {
      content: `Mock Anthropic response using ${model}. This is a placeholder until you implement the actual Anthropic API integration.`,
      provider: "anthropic",
      model,
      timestamp: new Date(),
      responseTime: endTime - startTime,
    };
  }

  private async handleGoogleRequest(
    model: string,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    apiKey?: string,
  ): Promise<ChatResponse> {
    if (!apiKey) {
      throw new Error("Google API key is required");
    }

    // TODO: Implement actual Google API call
    await new Promise((resolve) => setTimeout(resolve, 1000));

    return {
      content: `Mock Google response using ${model}. This is a placeholder until you implement the actual Google API integration.`,
      provider: "google",
      model,
      timestamp: new Date(),
    };
  }

  private async handleOpenRouterRequest(
    model: string,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    apiKey?: string,
  ): Promise<ChatResponse> {
    if (!apiKey) {
      throw new Error("OpenRouter API key is required");
    }

    const openRouterService = this.getOpenRouterService(apiKey);
    const response = await openRouterService.chat({
      model,
      messages: messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
    });

    return {
      content: response.content,
      provider: "openrouter",
      model: response.model,
      timestamp: new Date(response.created_at * 1000),
    };
  }

  private async handleTogetherRequest(
    model: string,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    apiKey?: string,
  ): Promise<ChatResponse> {
    if (!apiKey) {
      throw new Error("TogetherAI API key is required");
    }

    const togetherService = this.getTogetherService(apiKey);
    const response = await togetherService.chat({
      model,
      messages: messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
    });

    return {
      content: response.content,
      provider: "together",
      model: response.model,
      timestamp: new Date(response.created_at * 1000),
    };
  }

  private async handleGroqRequest(
    model: string,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    apiKey?: string,
  ): Promise<ChatResponse> {
    if (!apiKey) {
      throw new Error("Groq API key is required");
    }

    const groqService = this.getGroqService(apiKey);
    const response = await groqService.chat({
      model,
      messages: messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
    });

    return {
      content: response.content,
      provider: "groq",
      model: response.model,
      timestamp: new Date(response.created_at * 1000),
    };
  }

  private async handleMistralRequest(
    model: string,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    apiKey?: string,
  ): Promise<ChatResponse> {
    if (!apiKey) {
      throw new Error("Mistral API key is required");
    }

    const mistralService = this.getMistralService(apiKey);
    const response = await mistralService.chat({
      model,
      messages: messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
    });

    return {
      content: response.content,
      provider: "mistral",
      model: response.model,
      timestamp: new Date(response.created_at * 1000),
    };
  }

  private async handleOvenRouterRequest(
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    baseUrl?: string,
  ): Promise<ChatResponse> {
    const ovenRouterService = new OvenRouterService(baseUrl);

    const startTime = Date.now();
    const response = await ovenRouterService.chat({
      messages: messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
    });
    const endTime = Date.now();

    return {
      content: response.content,
      provider: "ovenrouter",
      model: response.model,
      timestamp: new Date(response.created_at * 1000),
      responseTime: endTime - startTime,
    };
  }

  async checkProviderHealth(
    provider: string,
    baseUrl?: string,
  ): Promise<boolean> {
    switch (provider) {
      case "ollama": {
        const ollamaService = baseUrl
          ? new OllamaService(baseUrl)
          : this.ollamaService;
        return await ollamaService.healthCheck();
      }
      case "ovenrouter":
        return await new OvenRouterService(baseUrl).healthCheck();
      case "openai":
      case "anthropic":
      case "openrouter":
      case "together":
      case "groq":
      case "mistral":
      case "google":
        // Basic health check for cloud providers - just check if API key is provided
        return true;
      default:
        return false;
    }
  }
}
