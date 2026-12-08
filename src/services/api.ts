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
      const allowedFunctionNames = tools.map((tool) => tool.function.name);
      const maxToolRounds = 5;
      const startedAt = Date.now();
      let response: OllamaResponse | undefined;

      for (let round = 0; round <= maxToolRounds; round += 1) {
        const request: OllamaRequest = {
          model,
          messages: conversation,
          ...(tools.length > 0 && round < maxToolRounds ? { tools } : {}),
          stream: false,
          options: { temperature: 0.7, top_p: 0.9 },
        };

        response = await ollamaService.chat(request);
        const toolCalls = response.message.tool_calls ?? [];

        if (toolCalls.length === 0) {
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
          const resultText = await mcpService.callModelTool(
            functionName,
            args,
            allowedFunctionNames,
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
