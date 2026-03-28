import type { IConnectionManager } from '../connections/types.js';
import ImapService from './imap.service.js';

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function createMockImapClient() {
  const releaseFn = vi.fn();
  return {
    usable: true,
    capabilities: new Map([
      ['ESEARCH', true],
      ['PARTIAL', true],
    ]),
    getMailboxLock: vi.fn().mockResolvedValue({ release: releaseFn }),
    list: vi.fn().mockResolvedValue([]),
    status: vi.fn().mockResolvedValue({ messages: 5, unseen: 2 }),
    fetch: vi.fn().mockReturnValue((async function* fetchMock() {})()),
    search: vi.fn().mockResolvedValue([]),
    messageMove: vi.fn().mockResolvedValue(true),
    messageDelete: vi.fn().mockResolvedValue(true),
    messageFlagsAdd: vi.fn().mockResolvedValue(true),
    messageFlagsRemove: vi.fn().mockResolvedValue(true),
    _releaseFn: releaseFn,
  };
}

function createMockConnectionManager(mockClient: ReturnType<typeof createMockImapClient>) {
  return {
    getAccount: vi.fn().mockReturnValue({
      name: 'test',
      email: 'test@example.com',
      username: 'test@example.com',
      imap: { host: 'imap.example.com', port: 993, tls: true, starttls: false, verifySsl: true },
      smtp: { host: 'smtp.example.com', port: 465, tls: true, starttls: false, verifySsl: true },
    }),
    getAccountNames: vi.fn().mockReturnValue(['test']),
    getImapClient: vi.fn().mockResolvedValue(mockClient),
    getSmtpTransport: vi.fn(),
    closeAll: vi.fn(),
  } satisfies IConnectionManager;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ImapService', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let connections: ReturnType<typeof createMockConnectionManager>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    connections = createMockConnectionManager(client);
    service = new ImapService(connections);
  });

  // -----------------------------------------------------------------------
  // listMailboxes
  // -----------------------------------------------------------------------

  describe('listMailboxes', () => {
    it('returns mailbox list with message counts', async () => {
      client.list.mockResolvedValue([
        { name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox' },
        { name: 'Sent', path: 'Sent', specialUse: '\\Sent' },
      ]);
      client.status.mockResolvedValue({ messages: 10, unseen: 3 });

      const result = await service.listMailboxes('test');

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        name: 'INBOX',
        path: 'INBOX',
        specialUse: '\\Inbox',
        totalMessages: 10,
        unseenMessages: 3,
      });
      expect(result[1]).toEqual({
        name: 'Sent',
        path: 'Sent',
        specialUse: '\\Sent',
        totalMessages: 10,
        unseenMessages: 3,
      });
      expect(client.status).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // moveEmail
  // -----------------------------------------------------------------------

  describe('moveEmail', () => {
    it('moves email between mailboxes', async () => {
      // assertRealMailbox calls client.list() internally
      client.list.mockResolvedValue([{ name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox' }]);

      await service.moveEmail('test', '42', 'INBOX', 'Archive');

      expect(client.getMailboxLock).toHaveBeenCalledWith('INBOX');
      expect(client.messageMove).toHaveBeenCalledWith('42', 'Archive', { uid: true });
      expect(client._releaseFn).toHaveBeenCalled();
    });

    it('calls sanitizeMailboxName on inputs', async () => {
      client.list.mockResolvedValue([]);

      // Passing valid names — sanitize should pass them through without error
      await service.moveEmail('test', '1', 'INBOX', 'Sent');

      expect(client.messageMove).toHaveBeenCalledWith('1', 'Sent', { uid: true });
    });
  });

  // -----------------------------------------------------------------------
  // deleteEmail
  // -----------------------------------------------------------------------

  describe('deleteEmail', () => {
    it('permanently deletes when permanent=true', async () => {
      await service.deleteEmail('test', '99', 'INBOX', true);

      expect(client.messageDelete).toHaveBeenCalledWith('99', { uid: true });
      expect(client.messageMove).not.toHaveBeenCalled();
      expect(client._releaseFn).toHaveBeenCalled();
    });

    it('moves to trash when permanent=false', async () => {
      // assertRealMailbox + trash detection both call client.list()
      client.list.mockResolvedValue([
        { name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox' },
        { name: 'Trash', path: 'Trash', specialUse: '\\Trash' },
      ]);

      await service.deleteEmail('test', '99', 'INBOX', false);

      expect(client.messageDelete).not.toHaveBeenCalled();
      expect(client.messageMove).toHaveBeenCalledWith('99', 'Trash', { uid: true });
      expect(client._releaseFn).toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // setFlags
  // -----------------------------------------------------------------------

  describe('setFlags', () => {
    it('adds Seen flag for read action', async () => {
      await service.setFlags('test', '10', 'INBOX', 'read');

      expect(client.messageFlagsAdd).toHaveBeenCalledWith('10', ['\\Seen'], { uid: true });
      expect(client.messageFlagsRemove).not.toHaveBeenCalled();
    });

    it('removes Seen flag for unread action', async () => {
      await service.setFlags('test', '10', 'INBOX', 'unread');

      expect(client.messageFlagsRemove).toHaveBeenCalledWith('10', ['\\Seen'], { uid: true });
      expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    });

    it('adds Flagged flag for flag action', async () => {
      await service.setFlags('test', '10', 'INBOX', 'flag');

      expect(client.messageFlagsAdd).toHaveBeenCalledWith('10', ['\\Flagged'], { uid: true });
    });
  });
});

// ---------------------------------------------------------------------------
// countMessages
// ---------------------------------------------------------------------------

describe('ImapService.countMessages', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    const connections = createMockConnectionManager(client);
    service = new ImapService(connections);
  });

  it('returns count from ESEARCH result', async () => {
    client.search.mockResolvedValue({ count: 42 });
    const result = await service.countMessages('test', 'INBOX', { seen: false });
    expect(result).toBe(42);
  });

  it('passes returnOptions: ["COUNT"] to client.search', async () => {
    client.search.mockResolvedValue({ count: 7 });
    await service.countMessages('test', 'INBOX', { seen: true });
    expect(client.search).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ returnOptions: ['COUNT'] }),
    );
  });

  it('returns 0 when search returns falsy', async () => {
    client.search.mockResolvedValue(false);
    const result = await service.countMessages('test', 'INBOX', {});
    expect(result).toBe(0);
  });

  it('releases the mailbox lock', async () => {
    client.search.mockResolvedValue({ count: 1 });
    await service.countMessages('test', 'INBOX', {});
    expect(client._releaseFn).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// searchPaged
// ---------------------------------------------------------------------------

describe('ImapService.searchPaged', () => {
  let client: ReturnType<typeof createMockImapClient>;
  let service: ImapService;

  beforeEach(() => {
    client = createMockImapClient();
    const connections = createMockConnectionManager(client);
    service = new ImapService(connections);
  });

  it('page 1: requests COUNT + PARTIAL in one call', async () => {
    client.search.mockResolvedValue({
      count: 200,
      partial: { range: '1:100', messages: '1001,1003:1010' },
    });
    const result = await service.searchPaged('test', 'INBOX', {}, 1, 100);
    expect(client.search).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        returnOptions: ['COUNT', { partial: '1:100' }],
      }),
    );
    expect(result).toEqual({
      total: 200,
      page: 1,
      pageSize: 100,
      uids: '1001,1003:1010',
      hasMore: true,
    });
  });

  it('page 2: requests PARTIAL only, hasMore false when no uids returned', async () => {
    client.search.mockResolvedValue({
      partial: { range: '101:200', messages: '' }, // empty = no more results
    });
    const result = await service.searchPaged('test', 'INBOX', {}, 2, 100);
    expect(client.search).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        returnOptions: [{ partial: '101:200' }],
      }),
    );
    expect(result).toEqual({
      total: undefined,
      page: 2,
      pageSize: 100,
      uids: '',
      hasMore: false,
    });
  });

  it('page 2: hasMore false when server returns fewer messages than pageSize (total unknown)', async () => {
    // Only 2 messages returned for a pageSize-100 request → this is the last page
    client.search.mockResolvedValue({
      partial: { range: '101:200', messages: '2001,2002' },
    });
    const result = await service.searchPaged('test', 'INBOX', {}, 2, 100);
    expect(result.hasMore).toBe(false);
    expect(result.uids).toBe('2001,2002');
  });

  it('page 2: hasMore true when server returns exactly pageSize messages (total unknown)', async () => {
    // Exactly 100 messages returned → assume there may be more
    const uids = Array.from({ length: 100 }, (_, i) => 2001 + i).join(',');
    client.search.mockResolvedValue({
      partial: { range: '101:200', messages: uids },
    });
    const result = await service.searchPaged('test', 'INBOX', {}, 2, 100);
    expect(result.hasMore).toBe(true);
    expect(result.uids).toBe(uids);
  });

  it('hasMore is false when end >= total', async () => {
    client.search.mockResolvedValue({
      count: 50,
      partial: { range: '1:100', messages: '1001:1050' },
    });
    const result = await service.searchPaged('test', 'INBOX', {}, 1, 100);
    expect(result.hasMore).toBe(false); // 100 >= 50
  });

  it('releases the mailbox lock', async () => {
    client.search.mockResolvedValue({ count: 0, partial: { range: '1:100', messages: '' } });
    await service.searchPaged('test', 'INBOX', {}, 1, 100);
    expect(client._releaseFn).toHaveBeenCalled();
  });
});
