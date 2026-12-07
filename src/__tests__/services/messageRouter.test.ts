import { beforeEach, describe, expect, it, vi } from 'vitest';

const { callTool } = vi.hoisted(() => ({
  callTool: vi.fn(),
}));

vi.mock('@/services/mcpService', () => ({
  mcpService: { callTool },
}));

import { MessageRouter } from '@/services/messageRouter';

describe('MessageRouter', () => {
  const router = new MessageRouter();

  beforeEach(() => {
    callTool.mockReset();
  });

  it('routes date questions to day.get on the Devo toolserver with the client timezone', async () => {
    callTool.mockResolvedValue('Today is Monday');

    const result = await router.handleMessage('What day is it?');

    expect(result).toBe('Today is Monday');
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith(
      'day.get',
      'devo-toolserver',
      { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' },
    );
  });

  it('leaves ordinary messages on the model path', async () => {
    const result = await router.handleMessage('Explain eventual coherence');

    expect(result).toBeNull();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('falls back to the model path when the MCP toolserver is unavailable', async () => {
    const error = new Error('toolserver unavailable');
    callTool.mockRejectedValue(error);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await router.handleMessage('What day is it?');

    expect(result).toBeNull();
    expect(consoleError).toHaveBeenCalledWith(
      '[MessageRouter] MCP route failed; falling back to model:',
      error,
    );
    consoleError.mockRestore();
  });
});
