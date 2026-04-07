import type { IConnectionManager } from '../connections/types.js';
import type RateLimiter from '../safety/rate-limiter.js';
import type ImapService from './imap.service.js';
import SmtpService from './smtp.service.js';

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function createMockTransport() {
  return {
    sendMail: vi.fn().mockResolvedValue({ messageId: '<test@example.com>' }),
  };
}

function createMockConnectionManager(mockTransport: ReturnType<typeof createMockTransport>) {
  return {
    getAccount: vi.fn().mockReturnValue({
      name: 'test',
      email: 'test@example.com',
      fullName: 'Test User',
      username: 'test@example.com',
      imap: { host: 'imap.example.com', port: 993, tls: true, starttls: false, verifySsl: true },
      smtp: { host: 'smtp.example.com', port: 465, tls: true, starttls: false, verifySsl: true },
    }),
    getAccountNames: vi.fn().mockReturnValue(['test']),
    getImapClient: vi.fn(),
    getSmtpTransport: vi.fn().mockResolvedValue(mockTransport),
    closeAll: vi.fn(),
  } satisfies IConnectionManager;
}

function createMockRateLimiter(allowed = true) {
  return {
    tryConsume: vi.fn().mockReturnValue(allowed),
    remaining: vi.fn().mockReturnValue(allowed ? 9 : 0),
  } as unknown as RateLimiter;
}

function createMockImapService(overrides: Partial<ImapService> = {}) {
  return {
    appendToSent: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as ImapService;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SmtpService', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let connections: ReturnType<typeof createMockConnectionManager>;
  let rateLimiter: RateLimiter;
  let service: SmtpService;

  beforeEach(() => {
    transport = createMockTransport();
    connections = createMockConnectionManager(transport);
    rateLimiter = createMockRateLimiter(true);
    service = new SmtpService(connections, rateLimiter, createMockImapService());
  });

  describe('sendEmail', () => {
    it('sends email via SMTP transport', async () => {
      const result = await service.sendEmail('test', {
        to: ['recipient@example.com'],
        subject: 'Hello',
        body: 'World',
      });

      expect(result).toEqual({
        messageId: '<test@example.com>',
        status: 'sent',
      });
      expect(transport.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: '"Test User" <test@example.com>',
          to: 'recipient@example.com',
          subject: 'Hello',
          text: 'World',
        }),
      );
    });

    it('throws when rate limited', async () => {
      rateLimiter = createMockRateLimiter(false);
      service = new SmtpService(connections, rateLimiter, createMockImapService());

      await expect(
        service.sendEmail('test', {
          to: ['recipient@example.com'],
          subject: 'Hello',
          body: 'World',
        }),
      ).rejects.toThrow('Rate limit exceeded');

      expect(transport.sendMail).not.toHaveBeenCalled();
    });

    it('includes CC and BCC when provided', async () => {
      await service.sendEmail('test', {
        to: ['a@example.com'],
        subject: 'Test',
        body: 'Body',
        cc: ['cc1@example.com', 'cc2@example.com'],
        bcc: ['bcc@example.com'],
      });

      expect(transport.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          cc: 'cc1@example.com, cc2@example.com',
          bcc: 'bcc@example.com',
        }),
      );
    });

    it('sends as HTML when html=true', async () => {
      await service.sendEmail('test', {
        to: ['a@example.com'],
        subject: 'HTML Test',
        body: '<h1>Hello</h1>',
        html: true,
      });

      const call = transport.sendMail.mock.calls[0][0];
      expect(call.html).toBe('<h1>Hello</h1>');
      expect(call.text).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Sent-folder filing (Mailu/Dovecot do not auto-file submission traffic)
  // -------------------------------------------------------------------------

  describe('Sent folder filing', () => {
    it('appends a copy of the message to the Sent folder after a successful send', async () => {
      const appendToSent = vi.fn().mockResolvedValue(undefined);
      service = new SmtpService(
        connections,
        rateLimiter,
        createMockImapService({ appendToSent } as Partial<ImapService>),
      );

      const result = await service.sendEmail('test', {
        to: ['recipient@example.com'],
        subject: 'Hello',
        body: 'World',
      });

      expect(result).toEqual({
        messageId: '<test@example.com>',
        status: 'sent',
      });
      expect(appendToSent).toHaveBeenCalledOnce();
      const [accountArg, rawArg] = appendToSent.mock.calls[0];
      expect(accountArg).toBe('test');
      expect(Buffer.isBuffer(rawArg)).toBe(true);
      // The serialized RFC822 should contain the headers and body we sent.
      const rawText = (rawArg as Buffer).toString('utf-8');
      expect(rawText).toContain('Subject: Hello');
      expect(rawText).toContain('To: recipient@example.com');
      expect(rawText).toContain('World');
    });

    it('pins Message-ID so the appended copy and the transmitted copy match', async () => {
      const appendToSent = vi.fn().mockResolvedValue(undefined);
      service = new SmtpService(
        connections,
        rateLimiter,
        createMockImapService({ appendToSent } as Partial<ImapService>),
      );

      await service.sendEmail('test', {
        to: ['recipient@example.com'],
        subject: 'Hello',
        body: 'World',
      });

      // Both the SMTP send and the IMAP append must see the same Message-ID.
      const sentOpts = transport.sendMail.mock.calls[0][0];
      expect(sentOpts.messageId).toMatch(/^<.+@example\.com>$/);

      const rawText = (appendToSent.mock.calls[0][1] as Buffer).toString('utf-8');
      expect(rawText).toContain(`Message-ID: ${sentOpts.messageId}`);
    });

    it('returns status=sent with a warning when the IMAP append fails', async () => {
      const appendToSent = vi.fn().mockRejectedValue(new Error('mailbox locked'));
      service = new SmtpService(
        connections,
        rateLimiter,
        createMockImapService({ appendToSent } as Partial<ImapService>),
      );

      const result = await service.sendEmail('test', {
        to: ['recipient@example.com'],
        subject: 'Hello',
        body: 'World',
      });

      // SMTP delivery already happened — must NOT throw, must surface the
      // problem via the warning field so the caller can show it to the user
      // without thinking the send itself failed.
      expect(transport.sendMail).toHaveBeenCalledOnce();
      expect(result.status).toBe('sent');
      expect(result.messageId).toBe('<test@example.com>');
      expect(result.warning).toContain('mailbox locked');
      expect(result.warning).toContain('Sent folder');
    });
  });
});

// ---------------------------------------------------------------------------
// Deep-import smoke test
// ---------------------------------------------------------------------------
// MailComposer is loaded via a deep import (`nodemailer/lib/mail-composer/...`)
// because it is not in nodemailer's exports map. If a future nodemailer upgrade
// restructures that path, this test fails at import time so we catch it in CI
// rather than at runtime in production.
describe('MailComposer deep import', () => {
  it('can be imported from nodemailer/lib/mail-composer/index.js', async () => {
    const mod = await import('nodemailer/lib/mail-composer/index.js');
    const MailComposer = mod.default;
    expect(typeof MailComposer).toBe('function');
    const composer = new MailComposer({ from: 'a@x', to: 'b@x', subject: 's', text: 't' });
    const buf = await composer.compile().build();
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.toString('utf-8')).toContain('Subject: s');
  });
});
