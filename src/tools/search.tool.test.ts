import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import registerSearchTools from './search.tool.js';

describe('registerSearchTools', () => {
  let registeredTools: Record<string, unknown>;
  let mockServer: McpServer;
  let mockImapService: {
    countMessages: ReturnType<typeof vi.fn>;
    searchPaged: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    registeredTools = {};
    mockServer = {
      tool: vi.fn(
        (
          name: string,
          _desc: unknown,
          _schema: unknown,
          _annotations: unknown,
          handler: unknown,
        ) => {
          registeredTools[name] = handler;
        },
      ),
    } as unknown as McpServer;
    mockImapService = {
      countMessages: vi.fn(),
      searchPaged: vi.fn(),
    };
  });

  it('registers email_count tool', () => {
    registerSearchTools(mockServer, mockImapService as never);
    expect(registeredTools.email_count).toBeDefined();
  });

  it('registers email_search_paged tool', () => {
    registerSearchTools(mockServer, mockImapService as never);
    expect(registeredTools.email_search_paged).toBeDefined();
  });

  it('email_count calls countMessages and returns count', async () => {
    mockImapService.countMessages.mockResolvedValue(42);
    registerSearchTools(mockServer, mockImapService as never);
    const handler = registeredTools.email_count as (
      args: Record<string, unknown>,
    ) => Promise<unknown>;
    const result = (await handler({ account: 'test', folder: 'INBOX' })) as {
      content: { text: string }[];
    };
    expect(mockImapService.countMessages).toHaveBeenCalledWith('test', 'INBOX', {});
    expect(JSON.parse(result.content[0].text)).toEqual({ count: 42 });
  });

  it('email_search_paged calls searchPaged and returns paged result', async () => {
    mockImapService.searchPaged.mockResolvedValue({
      total: 200,
      page: 1,
      pageSize: 100,
      uids: '1001:1100',
      hasMore: true,
    });
    registerSearchTools(mockServer, mockImapService as never);
    const handler = registeredTools.email_search_paged as (
      args: Record<string, unknown>,
    ) => Promise<unknown>;
    const result = (await handler({
      account: 'test',
      folder: 'INBOX',
      page: 1,
      page_size: 100,
    })) as {
      content: { text: string }[];
    };
    expect(mockImapService.searchPaged).toHaveBeenCalledWith('test', 'INBOX', {}, 1, 100);
    const body = JSON.parse(result.content[0].text);
    expect(body.total).toBe(200);
    expect(body.uids).toBe('1001:1100');
    expect(body.has_more).toBe(true);
  });
});
