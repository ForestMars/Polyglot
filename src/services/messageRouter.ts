// src/services/messageRouter.ts
import { mcpService } from './mcpService';

interface MessageRoute {
  useMCP: boolean;
  toolName?: string;
  serverName?: string;
  arguments?: Record<string, unknown>;
}

export class MessageRouter {
  async routeMessage(message: string): Promise<MessageRoute> {
    const lowerMessage = message.toLowerCase();

    // GitHub repository issue counts and listings have a deterministic native
    // tool. Do not ask the language model to choose among similarly named
    // Grafana search tools for a GitHub request.
    const asksForGitHubIssueListOrCount =
      /\bgithub\b/.test(lowerMessage) &&
      /\bissues?\b/.test(lowerMessage) &&
      /\b(count|number|list|show|find|search|how many|what are|display)\b/.test(lowerMessage);

    if (asksForGitHubIssueListOrCount) {
      const state = /\bclosed\b/.test(lowerMessage)
        ? 'closed'
        : /\ball\b/.test(lowerMessage)
          ? 'all'
          : 'open';

      return {
        useMCP: true,
        toolName: 'github.search_issues',
        serverName: 'devo-toolserver',
        arguments: { query: '', state },
      };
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

  async handleMessage(message: string): Promise<string | null> {
    const route = await this.routeMessage(message);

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
      // Let ChatInterface continue through its normal model path when the MCP
      // server is unavailable; a failed tool request must not abort messaging.
      console.error('[MessageRouter] MCP route failed; falling back to model:', error);
      return null;
    }
  }
}

export const messageRouter = new MessageRouter();
