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
import { runRAGPipeline } from "@/services/rag/ragPipeline";

const FORCE_ENABLE_RAG = false;
const RAG_DISTANCE_THRESHOLD = 0.3;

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
          const data = await response.json();
          const modelNames = data.models?.map((m: any) => m.name) || [];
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
    if (!input.trim() || !selectedProvider || !selectedModel) return;

    const currentIsPrivate = isPrivate; // Capture the state before potential early exit

    // === MCP integration ===
    // MessageRouter directs date/time questions to the native day.get tool
    // discovered from the configured Devo Streamable HTTP toolserver.
    // Other messages continue through the configured AI provider.

    console.log(
      "🔍 About to call messageRouter.handleMessage() with:",
      input.trim(),
    );

    const mcpResult = await messageRouter.handleMessage(input.trim());
    console.log("🔍 messageRouter returned:", mcpResult);
    if (mcpResult) {
      // Ensure we have an active conversation (if NOT private)
      if (!currentIsPrivate) {
        if (!conversationState.currentConversation) {
          if (conversationState.createConversation) {
            await conversationState.createConversation(
              selectedProvider,
              selectedModel,
            );
          }
        }
      }
      // First add the user message
      const userMessage: Message = {
        id: `msg_${Date.now()}`,
        role: "user",
        content: input.trim(),
        timestamp: new Date(),
        provider: selectedProvider,
        isPrivate: currentIsPrivate,
      };

      setMessages((prev) => [...prev, userMessage]);

      if (!currentIsPrivate && conversationState.addMessage) {
        await conversationState.addMessage(userMessage);
      }

      // MCP tool successfully handled the request and returned a direct answer
      // (e.g., day-server returned "Friday, November 22, 2024")
      // Display this result immediately without involving any AI processing
      const mcpAssistantMessage: Message = {
        id: `msg_${Date.now() + 1}`,
        role: "assistant",
        content: mcpResult,
        timestamp: new Date(),
        provider: "MCP",
      };

      setMessages((prev) => [...prev, mcpAssistantMessage]);

      // Persist the MCP response to conversation history for future reference
      if (conversationState.addMessage) {
        await conversationState.addMessage(mcpAssistantMessage);
      }
      return; // Exit early - MCP provided the answer, no need for AI processing
    }
    // === End MCP integration ===

    const userMessage: Message = {