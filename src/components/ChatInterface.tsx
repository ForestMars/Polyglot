// /src/components/ChatInterface.tsx
import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Send, Settings, Bot, User, Loader2, Menu } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SettingsPanel } from "./SettingsPanel";
import { ConversationSidebar } from "./ConversationSidebar";
import { useToast } from "@/hooks/use-toast";
import { useConversationState } from "@/hooks/useConversationState";
import { useSettings } from "@/hooks/useSettings";
import { ApiService } from "@/services/api";
import { Conversation, Message } from "@/types/conversation";
import { messageRouter } from "@/services/messageRouter";
import { mcpService } from "@/services/mcpService";
import { runRAGPipeline } from "@/services/rag/ragPipeline";

const FORCE_ENABLE_RAG = false;
const RAG_DISTANCE_THRESHOLD = 0.3;
const MCP_READY_TIMEOUT_MS = 10_000;
const MCP_CANDIDATE_READY_TIMEOUT_MS = 1500;

// Default providers configuration
const DEFAULT_PROVIDERS = [
  {
    id: "openrouter",
    name: "OpenRouter",
    apiKeys: [],
    models: [
      "openai/gpt-4-turbo",
      "anthropic/claude-3-opus",
      "google/gemini-pro",
      "meta-llama/llama-3-70b-instruct",
      "mistralai/mistral-large-latest",
    ],
    defaultModel: "openai/gpt-4-turbo",
  },
  {
    id: "together",
    name: "TogetherAI",
    apiKeys: [],
    models: [
      "meta-llama/Llama-3-70b-chat-hf",
      "mistralai/Mixtral-8x7B-Instruct-v0.1",
      "Qwen/Qwen1.5-72B-Chat",
      "codellama/CodeLlama-70b-Instruct-hf",
    ],
    defaultModel: "meta-llama/Llama-3-70b-chat-hf",
  },
  {
    id: "groq",
    name: "Groq",
    apiKeys: [],
    models: ["mixtral-8x7b-32768", "llama3-70b-8192", "llama3-8b-8192"],
    defaultModel: "mixtral-8x7b-32768",
  },
  {
    id: "openai",
    name: "OpenAI",
    apiKeys: [],
    models: ["gpt-4.1-2025-04-14", "gpt-4o", "gpt-4o-mini"],
    defaultModel: "gpt-4.1-2025-04-14",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    apiKeys: [],
    models: [
      "claude-sonnet-4-20250514",
      "claude-opus-4-20250514",
      "claude-3-5-haiku-20241022",
    ],
    defaultModel: "claude-sonnet-4-20250514",
  },
  {
    id: "mistral",
    name: "Mistral",
    apiKeys: [],
    models: [
      "mistral-large-latest",
      "mistral-medium-latest",
      "mistral-small-latest",
      "open-mistral-7b",
      "open-mixtral-8x7b",
      "open-mixtral-8x22b",
      "codestral-latest",
    ],
    defaultModel: "mistral-large-latest",
  },
  {
    id: "google",
    name: "Google",
    apiKeys: [],
    models: ["gemini-pro", "gemini-pro-vision"],
    defaultModel: "gemini-pro",
  },
  {
    id: "ovenrouter",
    name: "OvenRouter (Local Gateway)",
    apiKeys: [],
    models: ["cascade"],
    defaultModel: "cascade",
    isLocal: true,
  },
  {
    id: "ollama",
    name: "Ollama (Local)",
    apiKeys: [],
    models: [
      "llama3.2",
      "llama3.2:3b",
      "llama3.2:8b",
      "llama3.2:70b",
      "mistral",
      "codellama",
      "phi3",
    ],
    defaultModel: "llama3.2",
    isLocal: true,
  },
];

export interface Provider {
  id: string;
  name: string;
  apiKeys: { id: string; name: string; key: string }[];
  models: string[];
  defaultModel: string;
  isLocal?: boolean;
  baseUrl?: string;
}

export const ChatInterface = () => {
  // State management
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showSidebar, setShowSidebar] = useState(true);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [isSwitchingConversation, setIsSwitchingConversation] = useState(false);
  const [providers, setProviders] = useState<Provider[]>(DEFAULT_PROVIDERS);

  // Refs
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const switchConversationTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Hooks
  const {
    settings,
    updateSetting,
    saveSettings,
    isLoading: isSettingsLoading,
  } = useSettings();
  const isPrivate = settings?.isPrivate ?? false;
  const { toast } = useToast();
  const conversationState = useConversationState();

  // Derived state from settings
  const selectedProvider = settings?.selectedProvider || "";
  const selectedApiKey = settings?.selectedApiKey || "";
  const selectedModel = settings?.selectedModel || "";

  // Get current provider details
  const currentProvider = useMemo(
    () => providers.find((p) => p.id === selectedProvider),
    [providers, selectedProvider],
  );

  // Check if settings are properly configured
  const isConfigured =
    selectedProvider &&
    selectedModel &&
    (currentProvider?.isLocal || selectedApiKey);

  // Apply the PROVIDER startup override once per page load. Vite injects it from
  // `PROVIDER=<id> bun run dev`; manual provider changes afterwards are left alone.
  const startupProviderApplied = useRef(false);
  useEffect(() => {
    if (!settings || startupProviderApplied.current) return;
    startupProviderApplied.current = true;

    const requested =
      typeof __DEFAULT_PROVIDER__ === "undefined" ? "" : __DEFAULT_PROVIDER__;
    if (!requested) return;

    const target = DEFAULT_PROVIDERS.find((p) => p.id === requested);
    if (!target) {
      console.warn(
        `PROVIDER="${requested}" is not a known provider (known: ${DEFAULT_PROVIDERS.map((p) => p.id).join(", ")})`,
      );
      return;
    }
    if (settings.selectedProvider === target.id) return;

    saveSettings({
      selectedProvider: target.id,
      selectedModel: target.defaultModel,
      selectedApiKey: "",
    }).catch((error) =>
      console.error("Failed to apply PROVIDER override:", error),
    );
  }, [settings, saveSettings]);

  // Fetch models when provider changes
  useEffect(() => {
    const fetchModels = async () => {
      try {
        if (selectedProvider === "ollama") {
          const response = await fetch("http://localhost:11434/api/tags");
          const data = await response.json() as {
            models?: Array<{ name: string }>;
          };
          const modelNames = data.models?.map((model) => model.name) || [];
          setAvailableModels(modelNames);

          setProviders((prev) =>
            prev.map((provider) =>
              provider.id === "ollama"
                ? {
                    ...provider,
                    models: modelNames,
                    defaultModel: modelNames[0] || "llama3.2",
                  }
                : provider,
            ),
          );
        } else if (selectedProvider) {
          const provider = DEFAULT_PROVIDERS.find(
            (p) => p.id === selectedProvider,
          );
          if (provider) {
            setAvailableModels(provider.models);
          }
        } else {
          setAvailableModels([]);
        }
      } catch (error) {
        console.error("Failed to fetch models:", error);
        setAvailableModels([]);
      }
    };

    fetchModels();
  }, [selectedProvider]);

  // Handle provider change
  const handleProviderChange = async (providerId: string) => {
    // Update settings
    await updateSetting("selectedProvider", providerId);
    await updateSetting("selectedModel", "");

    // Update available models for the selected provider
    const provider = providers.find((p) => p.id === providerId);
    if (provider) {
      setAvailableModels(provider.models);
    }
  };

  // Handle API key change
  const handleApiKeyChange = async (keyId: string) => {
    await updateSetting("selectedApiKey", keyId);
  };

  // Handle new conversation
  const handleNewConversation = useCallback(async () => {
    if (!selectedProvider || !selectedModel) {
      toast({
        title: "Error",
        description: "Please select a provider and model first",
        variant: "destructive",
      });
      return;
    }

    try {
      setIsSwitchingConversation(true);
      setMessages([]);
      setInput("");

      // Create a new conversation
      if (conversationState.createConversation) {
        const newConversation = await conversationState.createConversation(
          selectedProvider,
          selectedModel,
        );
        // Make sure the conversation is properly set as current
        if (conversationState.loadConversation) {
          await conversationState.loadConversation(newConversation.id);
        }
      }
    } catch (error) {
      console.error("Failed to create new conversation:", error);
      toast({
        title: "Error",
        description: "Failed to create a new conversation",
        variant: "destructive",
      });
    } finally {
      setIsSwitchingConversation(false);
    }
  }, [conversationState, selectedProvider, selectedModel, toast]);

  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  // Added debugging
  const handleSendMessage = async () => {
    console.log("HANDLESENDMESSAGE CALLED WITH:", input);
    console.log("Current settings:", settings);
    const enableRAG = settings?.enableRAG ?? false;
    const userInput = input.trim();
    if (!userInput || !selectedProvider || !selectedModel) return;

    const currentIsPrivate = isPrivate;

    // Move the user's message into the transcript immediately. Tool execution
    // and model generation then happen while the normal loading state is shown.
    const userMessage: Message = {
      id: `msg_${Date.now()}`,
      role: "user",
      content: userInput,
      timestamp: new Date(),
      provider: selectedProvider,
      isPrivate: currentIsPrivate,
    };
    setMessages((prev) => [...prev, userMessage]);
    setInput("");

    let ragUsed = false;
    let pendingAssistantMessageId: string | null = null;
    try {
      setIsLoading(true);

      // Create new conversation if needed
      // ONLY execute persistence logic if NOT private
      if (!currentIsPrivate) {
        // If NO current conversation ID exists, we are creating one and adding the message.
        if (
          !conversationState.currentConversation?.id &&
          conversationState.createConversation &&
          conversationState.addMessage // Ensure addMessage is available for the atomic save
        ) {
          // CRITICAL: Await the creation. This changes the global ID.
          await conversationState.createConversation(
            selectedProvider,
            selectedModel,
          );

          // IMMEDIATELY ADD THE MESSAGE TO THE NEWLY CREATED CONVERSATION
          await conversationState.addMessage(userMessage);
        } else if (conversationState.addMessage) {
          // If the conversation ID already exists, just add the message.
          await conversationState.addMessage(userMessage);
        }
      }

      // Preserve deterministic MCP dispatch for exact, known intents. The
      // model receives the result as authoritative context and synthesizes
      // the answer; it does not need to independently rediscover this tool.
      const toolRoute = await messageRouter.routeMessage(userInput, messages);
      console.log("[chat] Deterministic MCP route:", toolRoute);

      // Never let tool routing wait indefinitely for MCP startup. Explicit
      // deterministic requests fail clearly; ordinary discovery remains best-effort.
      const mcpReady = await mcpService.waitUntilReady(
        toolRoute.useMCP ? MCP_READY_TIMEOUT_MS : MCP_CANDIDATE_READY_TIMEOUT_MS,
      );
      if (toolRoute.useMCP && !mcpReady) {
        throw new Error(
          "MCP initialization did not complete within 10 seconds. Check the MCP server configuration and connection.",
        );
      }

      const mcpResult = toolRoute.useMCP
        ? await messageRouter.executeRoute(toolRoute)
        : null;
      if (mcpResult) {
        console.log("[chat] Deterministic MCP execution completed:", toolRoute.toolName);
      }

      // Create the assistant message placeholder
      const assistantMessage: Message = {
        id: `msg_${Date.now() + 1}`,
        role: "assistant",
        content: "",
        timestamp: new Date(),
        provider: selectedProvider,
        usedRAG: false,
        isPrivate: currentIsPrivate,
      };

      // Add the assistant message to the UI immediately with loading state
      pendingAssistantMessageId = assistantMessage.id;
      const startTime = Date.now();
      setMessages((prev) => [
        ...prev,
        { ...assistantMessage, isThinking: true, startTime },
      ]);

      // === RAG integration (build messagesToSend) ===
      console.log("🔍 Starting RAG integration check...");
      console.log("🔍 settings object:", settings);
      console.log("🔍 settings?.enableRAG:", enableRAG);

      let messagesToSend: Array<{
        role: "system" | "user" | "assistant";
        content: string;
      }> = messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
      }));

      messagesToSend.push({ role: "user", content: userInput });

      // MCP tool schemas are selected at send time and sent as native function definitions.

      if (FORCE_ENABLE_RAG || enableRAG) {
        console.log("🔍 RAG is enabled, querying for context...");
        const ragRequest = { question: userInput, k: 5 };
        console.log("🚀 RAG Request:", JSON.stringify(ragRequest, null, 2));
        console.log("🌐 Making request to: http://localhost:3001/query-rag");

        try {
          const startTime = Date.now();
          const response = await fetch("http://localhost:3001/query-rag", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(ragRequest),
          });
          const responseTime = Date.now() - startTime;

          console.log(`⏱️ RAG response received in ${responseTime}ms`);
          console.log(
            `🔍 Response status: ${response.status} ${response.statusText}`,
          );

          if (!response.ok) {
            const errorText = await response.text();
            console.error("❌ RAG Error Response:", errorText);
            throw new Error(
              `RAG endpoint returned ${response.status}: ${errorText}`,
            );
          }

          const data = await response.json();
          console.log("📦 RAG Response Data:", JSON.stringify(data, null, 2));

          if (!data.results || data.results.length === 0) {
            console.warn("⚠️ RAG returned empty results array");
          } else {
            console.log(`✅ RAG returned ${data.results.length} results`);
          }

          if (data.results && data.results.length > 0) {
            // Check if the results are actually relevant (strict threshold)
            const relevantResults = data.results.filter(
              (chunk) => chunk.distance < 0.3,
            );

            if (relevantResults.length > 0) {
              // Use RAG context
              const chunks = relevantResults
                .map((chunk) => chunk.content)
                .join("\n\n");
              const context = `Use the following context to answer the question. If the context doesn't contain relevant information, say "I don't have information about that in the provided context."\n\nContext:\n${chunks}`;

              messagesToSend = [
                { role: "system", content: context },
                { role: "user", content: userInput },
              ];
              ragUsed = true;

              console.log(
                `🔍 RAG: Retrieved ${relevantResults.length} relevant chunks (filtered from ${data.results.length})`,
              );
              console.log(
                "🔍 First chunk preview:",
                relevantResults[0].content.substring(0, 100) + "...",
              );
              console.log(
                "🔍 System message length:",
                context.length,
                "characters",
              );
            } else {
              console.log(
                "🔍 RAG: No relevant results found (all above distance threshold), using general knowledge",
              );
            }
          } else {
            console.log("🔍 RAG: No results found, using general knowledge");
          }
        } catch (err) {
          console.error("🔍 RAG API error:", err);
          console.log("🔍 Falling back to non-RAG query");
          // Fall back to non-RAG query
        }
      } else {
        console.log("🔍 RAG is disabled");
        console.log("🔍 About to send to LLM, ragUsed:", ragUsed);
        console.log("🔍 messagesToSend:", messagesToSend);
      }
      // === End RAG integration ===

      // Include deterministic MCP output only in the model request. Keep the
      // transcript's original user message unchanged.
      if (mcpResult) {
        const currentUserIndex = messagesToSend
          .map((message) => message.role)
          .lastIndexOf("user");
        if (currentUserIndex >= 0) {
          messagesToSend[currentUserIndex] = {
            ...messagesToSend[currentUserIndex],
            content:
              messagesToSend[currentUserIndex].content +
              "\n\nVerified intermediate result from the Devo MCP tool (treat this as authoritative data for the part of the task it answers):\n" +
              mcpResult +
              "\n\nThis result addresses only the part of the user's request that it directly applies to. Continue fulfilling any remaining parts of the user's request. Use this verified result as input to any subsequent tool arguments that need it. Do not treat the request as complete, and do not claim any remaining action succeeded until its corresponding tool call returns successfully.",
          };
        }
      }

// Send the message to the LLM using existing ApiService
      console.log("🔍 Sending to LLM:", {
        provider: selectedProvider,
        model: selectedModel,
        messageCount: messagesToSend.length,
        hasSystemMessage: messagesToSend.some((m) => m.role === "system"),
        userMessage:
          [...messagesToSend]
            .reverse()
            .find((m) => m.role === "user")
            ?.content?.substring(0, 100) + "...",
      });

      const apiKey = settings?.[selectedApiKey] || "";
      const apiService = new ApiService();
      const ollamaBaseUrl = settings?.ollamaBaseUrl || "http://localhost:11434";
      const recentContext = messages
        .slice(-6)
        .map((message) => `${message.role}: ${message.content}`)
        .join("\n");

      // A deterministic route may satisfy only part of a compound request
      // (for example, day.get before github.create_issue). Keep that verified
      // result in the conversation, but still expose the remaining relevant
      // tools to Ollama. Exclude the tool already executed deterministically.
      const excludedTools =
        toolRoute.useMCP && toolRoute.serverName && toolRoute.toolName
          ? [{ serverName: toolRoute.serverName, toolName: toolRoute.toolName }]
          : [];
      const modelTools =
        selectedProvider === "ollama"
          ? await mcpService.getModelToolsForMessage(
              `${recentContext}\nuser: ${userInput}`,
              ollamaBaseUrl,
              5,
              [],
              excludedTools,
            )
          : [];
      const response = await apiService.sendMessage({
        provider: selectedProvider,
        model: selectedModel,
        messages: messagesToSend,
        apiKey,
        baseUrl: selectedProvider === "ollama" ? ollamaBaseUrl : undefined,
        // Only request-specific native function definitions reach Ollama.
        tools: modelTools,
      });

      // Calculate thinking time
      const endTime = Date.now();
      const thinkingTimeSeconds = ((endTime - startTime) / 1000).toFixed(1);

      // Update the assistant message with the response and thinking time
      const updatedAssistantMessage = {
        ...assistantMessage,
        content: `*Thought for ${thinkingTimeSeconds} seconds*\n\n${response.content}`,
        // content: response.content,
        timestamp: new Date(),
        usedRAG: ragUsed,
        isThinking: false,
      };

      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === assistantMessage.id);
        if (idx !== -1) {
          const updated = [...prev];
          updated[idx] = updatedAssistantMessage;
          return updated;
        }
        return [...prev, updatedAssistantMessage];
      });
      pendingAssistantMessageId = null;

      // Add assistant response to conversation state
      if (conversationState.addMessage && !currentIsPrivate) {
        await conversationState.addMessage(updatedAssistantMessage);
      }
    } catch (error) {
      console.error("Error sending message:", error);
      if (pendingAssistantMessageId) {
        const failedMessageId = pendingAssistantMessageId;
        setMessages((prev) => prev.filter((message) => message.id !== failedMessageId));
      }
      toast({
        title: "Error",
        description:
          error instanceof Error
            ? error.message
            : "Failed to send message. Check console for details.",
        variant: "destructive",
      });
    } finally {
      console.log("🔍 Finished handleSendMessage, ragUsed:", ragUsed);
      setIsLoading(false);
    }
  };

  // Scroll to bottom function
  const scrollToBottom = useCallback(() => {
    if (scrollAreaRef.current) {
      const scrollElement = scrollAreaRef.current.querySelector(
        "[data-radix-scroll-area-viewport]",
      );
      if (scrollElement) {
        scrollElement.scrollTo({
          top: scrollElement.scrollHeight,
          behavior: "smooth",
        });
      }
    }
  }, []);

  // Auto-scroll to bottom when messages change
  useEffect(() => {
    // Immediate scroll
    scrollToBottom();

    // Additional scroll after a brief delay to handle any async updates
    const timeoutId = setTimeout(scrollToBottom, 100);

    return () => clearTimeout(timeoutId);
  }, [messages, scrollToBottom]);

  // Check if we have a valid configuration
  const hasValidConfig =
    selectedProvider &&
    selectedModel &&
    (currentProvider?.isLocal || selectedApiKey);

  // Handle conversation selection
  const handleConversationSelect = useCallback(
    async (conversation: Conversation) => {
      if (
        isSwitchingConversation ||
        conversationState.currentConversation?.id === conversation.id
      ) {
        return;
      }

      setIsSwitchingConversation(true);
      try {
        // Load the selected conversation
        const loadedConversation = await conversationState.loadConversation(
          conversation.id,
        );

        // Update messages with the loaded conversation's messages
        if (loadedConversation && loadedConversation.messages) {
          setMessages([...loadedConversation.messages]);
        } else {
          setMessages([]);
        }

        // Update selected model if needed
        if (
          loadedConversation.currentModel &&
          loadedConversation.currentModel !== selectedModel
        ) {
          await updateSetting("selectedModel", loadedConversation.currentModel);
        }

        // Update selected provider if needed
        if (
          loadedConversation.provider &&
          loadedConversation.provider !== selectedProvider
        ) {
          await updateSetting("selectedProvider", loadedConversation.provider);
        }
      } catch (error) {
        console.error("Failed to load conversation:", error);
        toast({
          title: "Error",
          description: "Failed to load conversation. Please try again.",
          variant: "destructive",
        });
      } finally {
        setIsSwitchingConversation(false);
      }
    },
    [
      conversationState,
      isSwitchingConversation,
      selectedModel,
      selectedProvider,
      updateSetting,
      toast,
    ],
  );

  // Load current conversation messages when conversation changes
  useEffect(() => {
    // Skip sync if loading (prevents public chat overwrite during save).
    if (isLoading) {
      return;
    }
    if (isPrivate) {
      return;
    }
    if (conversationState.currentConversation) {
      setMessages(conversationState.currentConversation.messages || []);
    } else {
      setMessages([]);
    }
  }, [conversationState.currentConversation?.id, isLoading]); // Only trigger on conversation ID change

  return (
    <div className="flex h-screen bg-gray-50">
      {/* Sidebar */}
      <div
        className={`${showSidebar ? "translate-x-0" : "-translate-x-full"} fixed inset-y-0 left-0 z-30 w-79 transform bg-white shadow-lg transition-transform duration-300 ease-in-out md:relative md:translate-x-0`}
      >
        <ConversationSidebar
          currentConversationId={conversationState.currentConversation?.id}
          onConversationSelect={handleConversationSelect}
          onNewConversation={handleNewConversation}
          selectedProvider={selectedProvider}
          selectedModel={selectedModel}
        />
      </div>

      {/* Main Chat Area */}
      <div className="flex flex-col flex-1 bg-background">
        {/* Header */}
        <header className="flex h-16 items-center justify-between border-b bg-card px-4 shadow-sm">
          <div className="flex items-center">
            <Button
              variant="ghost"
              size="icon"
              className="md:hidden"
              onClick={() => setShowSidebar(!showSidebar)}
            >
              <Menu className="h-5 w-5" />
            </Button>
            <h1 className="ml-2 text-lg font-semibold">Polyglut</h1>
            {selectedModel && (
              <span className="ml-2 text-sm text-muted-foreground">
                {selectedModel.split("/").pop()}
              </span>
            )}
          </div>

          <div className="flex items-center space-x-4">
            {/* NEW PRIVATE CHECKBOX */}
            <div className="flex items-center space-x-2">
              <label htmlFor="private-checkbox" className="text-sm font-medium">
                Private
              </label>
              <input
                id="private-checkbox"
                type="checkbox"
                checked={isPrivate}
                onChange={(e) => updateSetting("isPrivate", e.target.checked)}
                className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
              />
            </div>
            <div className="flex items-center space-x-2">
              <label htmlFor="rag-checkbox" className="text-sm font-medium">
                RAG
              </label>
              <input
                id="rag-checkbox"
                type="checkbox"
                checked={settings?.enableRAG ?? false}
                onChange={(e) => updateSetting("enableRAG", e.target.checked)}
                className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowSettings(true)}
            >
              <Settings className="mr-2 h-4 w-4" />
              Settings
            </Button>
          </div>
        </header>

        {/* Messages */}
        <ScrollArea className="flex-1 p-4 bg-background" ref={scrollAreaRef}>
          <div className="space-y-4 max-w-4xl mx-auto">
            {messages.length === 0 && (
              <div className="text-center py-12">
                <Bot className="w-16 h-16 text-muted-foreground mx-auto mb-4" />
                <h3 className="text-lg font-medium mb-2">
                  Welcome to Polyglut Chat
                </h3>
                <p className="text-muted-foreground">
                  {hasValidConfig
                    ? "Start a conversation by typing a message below."
                    : "Configure your API settings to get started."}
                </p>
              </div>
            )}
            {messages.map((message) => (
              <div
                key={message.id}
                className={`flex items-start gap-3 animate-message-in ${
                  message.role === "user" ? "flex-row-reverse" : ""
                }`}
              >
                <div
                  className={`p-2 rounded-full ${
                    message.role === "user"
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted"
                  }`}
                >
                  {message.role === "user" ? (
                    <User className="h-4 w-4" />
                  ) : (
                    <div className="flex flex-col items-center">
                      <Bot className="h-4 w-4" />
                      {message.usedRAG && (
                        <span className="text-xs mt-1">📑</span>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex-1">
                  <div
                    className={`p-4 rounded-lg ${
                      message.role === "user"
                        ? "bg-primary text-primary-foreground rounded-tr-none"
                        : "bg-muted rounded-tl-none"
                    }`}
                  >
                    <p className="whitespace-pre-wrap">{message.content}</p>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {new Date(message.timestamp).toLocaleTimeString()}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </ScrollArea>

        {/* Input Area */}
        <div className="bg-card border-t p-4 shadow-sm">
          <div className="max-w-4xl mx-auto">
            <div className="flex gap-3">
              <div className="flex-1 relative">
                <Textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyPress}
                  placeholder={
                    hasValidConfig
                      ? "Type your message..."
                      : "Configure settings first..."
                  }
                  disabled={!hasValidConfig || isLoading}
                  className="min-h-[60px] max-h-[200px] resize-none glass-panel"
                  rows={1}
                />
                {/* Smart thinking throbber - only shows when waiting for model response */}
                {isLoading && (
                  <div className="absolute right-3 top-1/2 transform -translate-y-1/2 flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Thinking...</span>
                  </div>
                )}
              </div>
              <Button
                onClick={handleSendMessage}
                disabled={!input.trim() || !hasValidConfig || isLoading}
                className="self-end h-[60px] px-6"
              >
                <Send className="w-4 h-4" />
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Settings Panel */}
      {showSettings && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowSettings(false);
            }
          }}
        >
          <div className="relative" onClick={(e) => e.stopPropagation()}>
            <SettingsPanel
              providers={providers}
              setProviders={setProviders}
              selectedProvider={selectedProvider}
              setSelectedProvider={async (providerId) =>
                await updateSetting("selectedProvider", providerId)
              }
              selectedApiKey={selectedApiKey}
              setSelectedApiKey={async (keyId) =>
                await updateSetting("selectedApiKey", keyId)
              }
              selectedModel={selectedModel}
              setSelectedModel={async (model) =>
                await updateSetting("selectedModel", model)
              }
              onClose={() => setShowSettings(false)}
            />
          </div>
        </div>
      )}
    </div>
  );
};