/**
 * Deterministic classification and dispatch for MCP requests with known
 * application-level routing rules.
 *
 * This module separates recognizing a request from invoking its MCP tool:
 * {@link MessageRouter.routeMessage} classifies the request and produces a
 * {@link MessageRoute}; {@link MessageRouter.executeRoute} dispatches that
 * route through the shared MCP service. Keeping these operations separate
 * makes the execution boundary explicit and allows callers to inspect or
 * decline a route before dispatch.
 *
 * Deterministic routes cover intents for which Polyglot has explicit routing
 * rules, such as date/time questions and GitHub issue queries. Requests that
 * do not match a rule remain available to the model-driven tool-selection
 * path.
 *
 * @packageDocumentation
 */

import { mcpService } from "@/services/mcpService";

/**
 * The result of classifying one user message for deterministic MCP dispatch.
 *
 * When `useMCP` is `true`, the route identifies the MCP tool and server
 * to invoke, together with the arguments derived from the request and its
 * conversation context. When `false`, no deterministic route matched and
 * the caller should continue through its normal model/tool-selection path.
 *
 * @remarks
 * A route is a description of a dispatch decision, not evidence that the tool
 * has already run. Call {@link MessageRouter.executeRoute} to perform the
 * invocation.
 */
export interface MessageRoute {
  /** Whether deterministic routing selected an MCP tool for this request. */
  useMCP: boolean;
  /** Original MCP tool name, present when `useMCP` is `true`. */
  toolName?: string;
  /** Name of the configured MCP server that owns `toolName`. */
  serverName?: string;
  /** Arguments derived by the deterministic routing rule. */
  arguments?: Record<string, unknown>;
}

/**
 * A prior conversation turn used to resolve requests that refer to earlier
 * context, such as "list them all" after discussing GitHub issues.
 */
export interface ConversationTurn {
  /** Conversation role, normally `user`, `assistant`, or `system`. */
  role: string;
  /** Text content of the conversation turn. */
  content: string;
}

/**
 * Classifies known MCP intents and dispatches their deterministic routes.
 *
 * The router owns application-level intent rules; it does not own MCP
 * connections, tool schemas, or tool execution. Those responsibilities remain
 * with the shared {@link mcpService} instance.
 *
 * @remarks
 * Routing and dispatch are deliberately separate operations:
 *
 * - {@link MessageRouter.routeMessage} inspects the current message and
 *   optional history and returns a route without making an MCP request.
 * - {@link MessageRouter.executeRoute} invokes the tool identified by a route
 *   and applies the route-specific error policy.
 *
 * If no deterministic rule matches, callers should use the ordinary model
 * path, which may select from the request-scoped native tools exposed by
 * {@link mcpService}.
 */
export class MessageRouter {
  /**
   * Classifies a message using Polyglot's deterministic MCP routing rules.
   *
   * The current rules recognize GitHub issue listing/count requests, eligible
   * referential follow-ups to GitHub issue exchanges, and date/time questions.
   * The returned arguments are prepared by those rules; the language model
   * does not need to regenerate them.
   *
   * @param message - The latest user message to classify.
   * @param history - Earlier conversation turns in chronological order. This
   *   is used to resolve context-dependent follow-ups; it defaults to an empty
   *   history.
   * @returns A deterministic MCP route when a rule matches, or
   *   `{ useMCP: false }` when the message should continue through the normal
   *   model/tool-selection path.
   *
   * @remarks
   * This method does not connect to an MCP server or execute a tool. A caller
   * that receives a matching route must explicitly pass it to
   * {@link MessageRouter.executeRoute} when it intends to dispatch the request.
   */
  async routeMessage(
    message: string,
    history: ConversationTurn[] = [],
  ): Promise<MessageRoute> {
    const lowerMessage = message.toLowerCase();

    // Exact deterministic matches produce a route for the caller to dispatch.
    // The model can then synthesize a response from the authoritative result.
    const asksForGitHubIssueListOrCount =
      /\bgithub\b/.test(lowerMessage) &&
      /\bissues?\b/.test(lowerMessage) &&
      /\b(count|number|list|show|find|search|how many|what are|display)\b/.test(lowerMessage);

    if (asksForGitHubIssueListOrCount) {
      const explicitlyOpen = /\bopen\b/.test(lowerMessage);
      const explicitlyClosed = /\bclosed\b/.test(lowerMessage);
      const requestsAllStates =
        /\ball\b/.test(lowerMessage) && !explicitlyOpen && !explicitlyClosed;
      const state = explicitlyClosed
        ? 'closed'
        : requestsAllStates
          ? 'all'
          : 'open';

      return {
        useMCP: true,
        toolName: 'github.search_issues',
        serverName: 'devo-toolserver',
        arguments: { query: '', state },
      };
    }

    // Resolve short follow-ups against the immediately preceding GitHub issue
    // exchange. "List them all" means all issues in the previously requested
    // state; "all" must not silently change an open-only request to state=all.
    const asksForReferentialIssueList =
      /\b(list|show|display|enumerate|print)\b/.test(lowerMessage) &&
      /\b(them|those|these)\b/.test(lowerMessage);

    if (asksForReferentialIssueList) {
      const lastUserIndex = history.map((turn) => turn.role).lastIndexOf("user");
      if (lastUserIndex >= 0) {
        const previousUserText = history[lastUserIndex].content.toLowerCase();
        const followingAssistantText = history
          .slice(lastUserIndex + 1)
          .filter((turn) => turn.role === "assistant")
          .map((turn) => turn.content.toLowerCase())
          .join("\n");
        const establishedGitHubIssueContext =
          /\bissues?\b/.test(previousUserText) &&
          (/\bgithub\b/.test(previousUserText) ||
            /\bgithub\b/.test(followingAssistantText));

        if (establishedGitHubIssueContext) {
          const priorStateText = previousUserText + " " + followingAssistantText;
          const state = /\bclosed\b/.test(priorStateText) ? "closed" : "open";
          return {
            useMCP: true,
            toolName: "github.search_issues",
            serverName: "devo-toolserver",
            arguments: { query: "", state },
          };
        }
      }
    }

    // Date/time questions use the native day tool exposed by Devo's toolserver.
    if (
      lowerMessage.includes('what day') ||
      lowerMessage.includes('what time') ||
      lowerMessage.includes('current date') ||
      lowerMessage.includes('today')
    ) {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      return {
        useMCP: true,
        toolName: 'day.get',
        serverName: 'devo-toolserver',
        arguments: { timezone },
      };
    }

    return { useMCP: false };
  }

  /**
   * Executes a route previously produced by {@link MessageRouter.routeMessage}.
   *
   * The method invokes the selected tool through the shared MCP service and
   * returns its textual/serialized result for the caller to supply as
   * authoritative context to the language model.
   *
   * @param route - The route to dispatch. Routes with `useMCP: false` or
   *   missing tool/server identifiers are treated as no-ops.
   * @returns The MCP tool result, or `null` when the route is a no-op or a
   *   non-GitHub route fails and the caller may fall back to the model.
   *
   * @throws Re-throws failures from `github.search_issues`. Explicit GitHub
   *   issue queries must not silently fall back to an unverified model answer.
   *
   * @remarks
   * The caller is responsible for waiting until MCP initialization has
   * completed (or applying its own bounded readiness policy) before dispatch.
   * Other tool failures are logged and return `null`, allowing the caller to
   * decide whether a model fallback is appropriate.
   */
  async executeRoute(route: MessageRoute): Promise<string | null> {
    if (!route.useMCP || !route.toolName || !route.serverName) {
      return null;
    }

    try {
      return await mcpService.callTool(
        route.toolName,
        route.serverName,
        route.arguments ?? {},
      );
    } catch (error) {
      console.error("[MessageRouter] MCP route failed:", error);

      // An explicit GitHub issue query must never degrade into a model guess.
      if (route.toolName === "github.search_issues") {
        throw error;
      }

      // Date/time questions may still be answered by the configured model if
      // the MCP tool is temporarily unavailable.
      return null;
    }
  }
}

/**
 * Shared router instance used by the chat interface.
 *
 * The instance contains no per-conversation mutable state; callers provide
 * conversation history to {@link MessageRouter.routeMessage} for each request.
 */
export const messageRouter = new MessageRouter();
