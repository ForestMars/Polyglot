// src/services/messageRouter.ts
import { mcpService } from './mcpService';

interface MessageRoute {
  useMCP: boolean;
  toolName?: string;
  serverName?: string;
}

export class MessageRouter {
  async routeMessage(message: string): Promise<MessageRoute> {
    const lowerMessage = message.toLowerCase();

    // Date/time questions use the native day tool exposed by Devo's toolserver.
    if (
      lowerMessage.includes('what day') ||
      lowerMessage.includes('what time') ||
      lowerMessage.includes('current date') ||
      lowerMessage.includes('today')
    ) {
      return {
        useMCP: true,
        toolName: 'day.get',
        serverName: 'devo-toolserver',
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
      // The Devo day.get tool requires the calling client's IANA timezone.
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      return await mcpService.callTool(
        route.toolName,
        route.serverName,
        { timezone },
      );
    } catch (error) {
      // Let ChatInterface continue through its normal model path when MCP is
      // unavailable; a missing tool server must not abort message submission.
      console.error('[MessageRouter] MCP route failed; falling back to model:', error);
      return null;
    }
  }
}

export const messageRouter = new MessageRouter();
