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

  it('routes GitHub open-issue counts directly to the Devo GitHub tool', async () => {
    callTool.mockResolvedValue('{"total":12,"issues":[]}');

    const result = await router.handleMessage('How many open GitHub issues are there?');

    expect(result).toBe('{"total":12,"issues":[]}');
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith(
      'github.search_issues',
      'devo-toolserver',
      { query: '', state: 'open' },
    );
  });

  it('interprets "all open GitHub issues" as all issues in the open state', async () => {
    callTool.mockResolvedValue('{"total":12,"issues":[]}');

    await router.handleMessage('List all open GitHub issues');

    expect(callTool).toHaveBeenCalledWith(
      'github.search_issues',
      'devo-toolserver',
      { query: '', state: 'open' },
    );
  });

  it('uses the requested state for GitHub issue listings', async () => {
    callTool.mockResolvedValue('{"total":3,"issues":[]}');

    await router.handleMessage('List all closed GitHub issues');

    expect(callTool).toHaveBeenCalledWith(
      'github.search_issues',
      'devo-toolserver',
      { query: '', state: 'closed' },
    );
  });

  it('surfaces GitHub lookup failures instead of falling back to a model guess', async () => {
    const error = new Error('GitHub API error 401: Bad credentials');
    callTool.mockRejectedValue(error);

    await expect(
      router.handleMessage('How many open GitHub issues are there?'),
    ).rejects.toBe(error);
  });

  it('resolves "list them all" from the preceding open GitHub issue-count turn', async () => {
    callTool.mockResolvedValue('{"total":18,"issues":[{"number":1,"title":"Example"}]}');

    const history = [
      { role: 'user', content: 'How many open GitHub issues do we have?' },
      { role: 'assistant', content: 'Currently, we have 18 open issues in GitHub.' },
    ];

    const result = await router.handleMessage('Can you please list them all', history);

    expect(result).toContain('"total":18');
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith(
      'github.search_issues',
      'devo-toolserver',
      { query: '', state: 'open' },
    );
  });

  it('does not resolve a GitHub issue follow-up after the conversation has changed topics', async () => {
    const history = [
      { role: 'user', content: 'How many open GitHub issues do we have?' },
      { role: 'assistant', content: 'Currently, we have 18 open issues in GitHub.' },
      { role: 'user', content: 'What day is it?' },
      { role: 'assistant', content: 'Today is Monday.' },
    ];

    const result = await router.handleMessage('Can you please list them all', history);

    expect(result).toBeNull();
    expect(callTool).not.toHaveBeenCalled();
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
      '[MessageRouter] MCP route failed:',
      error,
    );
    consoleError.mockRestore();
  });
});
