// src/services/api.ts
import {
  OllamaService,
  type OllamaRequest,
  type OllamaResponse,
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
  /**
   * Set false when the current request already contains the result of a
   * deterministically routed MCP call. In that case the full tool catalog
   * only bloats the model prompt and is not needed for synthesis.
   */
  includeMcpSystemPrompt?: boolean;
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
    let { provider, model, messages, baseUrl } = request;

    // Include the MCP catalog only when the model may need to select a tool.
    // Deterministically routed calls already have their tool result in the
    // request and should not pay the prompt-evaluation cost of all tool schemas.
    try {
      const hasSystem = messages.some((m) => m.role === "system");
      if (request.includeMcpSystemPrompt !== false && !hasSystem) {
        // Wait briefly for MCP service initialization if it's still in progress.
        try {
          await Promise.race([
            (mcpService as any).ready,
            new Promise((resolve) => setTimeout(resolve, 1500)),
          ]);
        } catch {}

        const sys = mcpService.getCachedSystemPrompt
          ? mcpService.getCachedSystemPrompt()
          : "";
        if (sys && sys.length > 0) {
          messages = [{ role: "system", content: sys }, ...messages];
        }
      }
    } catch (err) {
      // Fail-safe: don't block message sending if mcpService isn't available or errors
      console.warn("⚠️ Failed to prepend MCP system prompt:", err);
    }

    // @TODO Move configuration into declarative yaml. 
    try {
      switch (provider) {
        case "ollama":
          return await this.handleOllamaRequest(model, messages, baseUrl);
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
  ): Promise<ChatResponse> {
    console.log("[handleOllamaRequest] Starting request with model:", model);
    console.log("[handleOllamaRequest] Base URL:", baseUrl || "default");

    // Always create a new instance with the provided base URL or use the default
    const ollamaService = new OllamaService(baseUrl);

    try {
      console.log("[handleOllamaRequest] Checking Ollama health...");
      const isHealthy = await ollamaService.healthCheck();
      console.log("[handleOllamaRequest] Health check result:", isHealthy);

      if (!isHealthy) {
        throw new Error(
          "Ollama is not running. Please start Ollama and ensure it's accessible at the configured URL.",
        );
      }

      const ollamaRequest: OllamaRequest = {
        model,
        messages: messages.map((msg) => ({
          role: msg.role,
          content: msg.content,
        })),
        stream: false,
        options: {
          temperature: 0.7,
          top_p: 0.9,
        },
      };

      console.log(
        "[handleOllamaRequest] Sending request to Ollama:",
        JSON.stringify(ollamaRequest, null, 2),
      );

      const startTime = Date.now();
      const response = await ollamaService.chat(ollamaRequest);
      const endTime = Date.now();

      console.log(
        `[handleOllamaRequest] Received response in ${endTime - startTime}ms`,
      );
      console.log(
        "[handleOllamaRequest] Response:",
        JSON.stringify(response, null, 2),
      );

      // Check for tool calls via mcpService
      const toolResult = await mcpService.detectAndExecuteTool(
        response.message.content,
      );

      return {
        content: toolResult.originalContent,
        provider: "ollama",
        model: response.model,
        timestamp: new Date(response.created_at),
        responseTime: endTime - startTime,
      };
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
      case "ollama":
        const ollamaService = baseUrl
          ? new OllamaService(baseUrl)
          : this.ollamaService;
        return await ollamaService.healthCheck();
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
