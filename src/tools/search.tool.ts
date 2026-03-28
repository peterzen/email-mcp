/**
 * MCP tools: email_count, email_search_paged
 *
 * Powered by IMAP ESEARCH (RFC 4731) + PARTIAL (RFC 9394).
 * Efficient for large mailboxes — no full UID list materialised.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { SearchObject } from 'imapflow';
import { z } from 'zod';

import type ImapService from '../services/imap.service.js';

const queryParams = {
  account: z.string().describe('Account name'),
  folder: z.string().default('INBOX').describe('Mailbox folder'),
  from: z.string().optional().describe('Filter by sender address or name'),
  subject: z.string().optional().describe('Filter by subject'),
  since: z.string().optional().describe('ISO date — messages on or after this date'),
  before: z.string().optional().describe('ISO date — messages before this date'),
  seen: z.boolean().optional().describe('true = read only, false = unread only'),
};

function buildQuery(params: {
  from?: string;
  subject?: string;
  since?: string;
  before?: string;
  seen?: boolean;
}): SearchObject {
  const q: SearchObject = {};
  if (params.from) q.from = params.from;
  if (params.subject) q.subject = params.subject;
  if (params.since) {
    const d = new Date(params.since);
    if (Number.isNaN(d.getTime())) throw new Error(`Invalid 'since' date: ${params.since}`);
    q.since = d;
  }
  if (params.before) {
    const d = new Date(params.before);
    if (Number.isNaN(d.getTime())) throw new Error(`Invalid 'before' date: ${params.before}`);
    q.before = d;
  }
  if (params.seen !== undefined) q.seen = params.seen;
  return q;
}

export default function registerSearchTools(server: McpServer, imapService: ImapService): void {
  server.tool(
    'email_count',
    'Count emails matching criteria without fetching them. Efficient for large mailboxes.',
    queryParams,
    { readOnlyHint: true, destructiveHint: false },
    async (params) => {
      try {
        const count = await imapService.countMessages(
          params.account,
          params.folder,
          buildQuery(params),
        );
        return { content: [{ type: 'text' as const, text: JSON.stringify({ count }) }] };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to count messages: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  server.tool(
    'email_search_paged',
    'Search emails with pagination. Returns one page of UIDs as a compact sequence-set string. ' +
      'Pass the returned `uids` directly to bulk operations (delete, move, flag). ' +
      'On page 1 the response includes `total`; subsequent pages omit it.',
    {
      ...queryParams,
      page: z.number().int().min(1).default(1).describe('Page number, 1-based'),
      page_size: z.number().int().min(1).max(500).default(100).describe('Results per page'),
    },
    { readOnlyHint: true, destructiveHint: false },
    async (params) => {
      try {
        const result = await imapService.searchPaged(
          params.account,
          params.folder,
          buildQuery(params),
          params.page,
          params.page_size,
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                total: result.total,
                page: result.page,
                page_size: result.pageSize,
                uids: result.uids,
                has_more: result.hasMore,
              }),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to search emails: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );
}
