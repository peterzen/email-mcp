/**
 * SMTP service — pure business logic for email send operations.
 *
 * No MCP dependency — fully unit-testable.
 */

import { randomUUID } from 'node:crypto';
// Deep import: MailComposer is documented in nodemailer's docs but is not in
// the package's exports map. The lib/mail-composer path has been stable for
// ~10 years. The smoke test in smtp.service.test.ts imports this module so a
// future nodemailer upgrade that breaks the path is caught in CI.
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type Mail from 'nodemailer/lib/mailer/index.js';

import type { IConnectionManager } from '../connections/types.js';
import { mcpLog } from '../logging.js';
import type RateLimiter from '../safety/rate-limiter.js';
import type { SendResult } from '../types/index.js';
import type ImapService from './imap.service.js';

export default class SmtpService {
  constructor(
    private connections: IConnectionManager,
    private rateLimiter: RateLimiter,
    private imapService: ImapService,
  ) {}

  // -------------------------------------------------------------------------
  // Send email
  // -------------------------------------------------------------------------

  async sendEmail(
    accountName: string,
    options: {
      to: string[];
      subject: string;
      body: string;
      cc?: string[];
      bcc?: string[];
      html?: boolean;
    },
  ): Promise<SendResult> {
    this.checkRateLimit(accountName);

    const account = this.connections.getAccount(accountName);

    return this.sendAndFile(accountName, {
      from: account.fullName ? `"${account.fullName}" <${account.email}>` : account.email,
      to: options.to.join(', '),
      cc: options.cc?.join(', '),
      bcc: options.bcc?.join(', '),
      subject: options.subject,
      ...(options.html ? { html: options.body } : { text: options.body }),
    });
  }

  // -------------------------------------------------------------------------
  // Reply
  // -------------------------------------------------------------------------

  async replyToEmail(
    accountName: string,
    options: {
      emailId: string;
      mailbox?: string;
      body: string;
      replyAll?: boolean;
      html?: boolean;
    },
  ): Promise<SendResult> {
    this.checkRateLimit(accountName);

    const account = this.connections.getAccount(accountName);
    const original = await this.imapService.getEmail(accountName, options.emailId, options.mailbox);

    // Build recipient list
    const to = [original.from.address];
    const cc: string[] = [];

    if (options.replyAll) {
      // Add all original To recipients except ourselves
      original.to
        .filter((addr) => addr.address !== account.email)
        .forEach((addr) => {
          to.push(addr.address);
        });
      // Add CC recipients except ourselves
      (original.cc ?? [])
        .filter((addr) => addr.address !== account.email)
        .forEach((addr) => {
          cc.push(addr.address);
        });
    }

    // Build threading headers
    const references = [...(original.references ?? []), original.messageId].filter(Boolean);

    const subject = original.subject.startsWith('Re:')
      ? original.subject
      : `Re: ${original.subject}`;

    return this.sendAndFile(accountName, {
      from: account.fullName ? `"${account.fullName}" <${account.email}>` : account.email,
      to: to.join(', '),
      cc: cc.length > 0 ? cc.join(', ') : undefined,
      subject,
      inReplyTo: original.messageId,
      references: references.join(' '),
      ...(options.html ? { html: options.body } : { text: options.body }),
    });
  }

  // -------------------------------------------------------------------------
  // Forward
  // -------------------------------------------------------------------------

  async forwardEmail(
    accountName: string,
    options: {
      emailId: string;
      mailbox?: string;
      to: string[];
      body?: string;
      cc?: string[];
    },
  ): Promise<SendResult> {
    this.checkRateLimit(accountName);

    const account = this.connections.getAccount(accountName);
    const original = await this.imapService.getEmail(accountName, options.emailId, options.mailbox);

    const subject = original.subject.startsWith('Fwd:')
      ? original.subject
      : `Fwd: ${original.subject}`;

    // Build forwarded message body
    const forwardHeader = [
      '',
      '---------- Forwarded message ----------',
      `From: ${original.from.name ? `${original.from.name} <${original.from.address}>` : original.from.address}`,
      `Date: ${original.date}`,
      `Subject: ${original.subject}`,
      `To: ${original.to.map((a) => a.address).join(', ')}`,
      '',
    ].join('\n');

    const originalBody = original.bodyText ?? original.bodyHtml ?? '';
    const fullBody = (options.body ?? '') + forwardHeader + originalBody;

    return this.sendAndFile(accountName, {
      from: account.fullName ? `"${account.fullName}" <${account.email}>` : account.email,
      to: options.to.join(', '),
      cc: options.cc?.join(', '),
      subject,
      text: fullBody,
    });
  }

  // -------------------------------------------------------------------------
  // Rate limit check
  // -------------------------------------------------------------------------

  private checkRateLimit(accountName: string): void {
    if (!this.rateLimiter.tryConsume(accountName)) {
      throw new Error(
        `Rate limit exceeded for account "${accountName}". ` +
          `Please wait before sending more emails.`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Send draft
  // -------------------------------------------------------------------------

  async sendDraft(accountName: string, draftId: number, mailbox?: string): Promise<SendResult> {
    this.checkRateLimit(accountName);

    // Fetch the draft via IMAP
    const { email: draft, mailbox: draftsPath } = await this.imapService.fetchDraft(
      accountName,
      draftId,
      mailbox,
    );

    const account = this.connections.getAccount(accountName);

    const to = draft.to.map((a) => a.address).join(', ');
    const cc = draft.cc?.map((a) => a.address).join(', ');

    const result = await this.sendAndFile(accountName, {
      from: account.fullName ? `"${account.fullName}" <${account.email}>` : account.email,
      to,
      cc,
      subject: draft.subject,
      inReplyTo: draft.inReplyTo,
      references: draft.references?.join(' '),
      ...(draft.bodyHtml ? { html: draft.bodyHtml } : { text: draft.bodyText ?? '' }),
    });

    // Delete the draft after successful send
    await this.imapService.deleteDraft(accountName, draftId, draftsPath);

    return result;
  }

  // -------------------------------------------------------------------------
  // Send + file in Sent folder (shared by sendEmail / replyToEmail /
  // forwardEmail / sendDraft)
  // -------------------------------------------------------------------------

  /**
   * Serialize the message once with MailComposer, transmit it via SMTP, then
   * APPEND a copy to the sender's Sent folder (resolved by ImapService via the
   * IMAP SPECIAL-USE extension).
   *
   * Why pin Message-ID and Date here: nodemailer re-serializes the message
   * inside `transport.sendMail`, generating these headers itself if not
   * supplied. Pinning them up-front guarantees the bytes we APPEND to Sent
   * have the same Message-ID as the bytes that were transmitted, so reply
   * threading works.
   *
   * Failure semantics: if the IMAP APPEND fails AFTER a successful SMTP send,
   * we MUST NOT throw — the recipient already has the message and a thrown
   * error would mislead the caller into retrying (causing duplicate delivery).
   * Instead we log and surface the problem via `SendResult.warning`.
   */
  private async sendAndFile(accountName: string, mailOptions: Mail.Options): Promise<SendResult> {
    const account = this.connections.getAccount(accountName);
    const domain = account.email.split('@')[1] ?? 'localhost';
    const messageId = mailOptions.messageId ?? `<${randomUUID()}@${domain}>`;

    const pinned: Mail.Options = {
      ...mailOptions,
      messageId,
      date: mailOptions.date ?? new Date(),
    };

    // Serialize once for the IMAP append. MimeNode.build() has a Promise
    // overload, so no manual callback wrapping needed.
    const raw: Buffer = await new MailComposer(pinned).compile().build();

    const transport = await this.connections.getSmtpTransport(accountName);
    const result = await transport.sendMail(pinned);

    const warning = await this.appendToSentSafely(accountName, raw);

    return {
      messageId: result.messageId ?? messageId,
      status: 'sent',
      warning,
    };
  }

  /**
   * APPEND to Sent without throwing — see failure semantics on `sendAndFile`.
   * Returns a warning string when the append fails, `undefined` on success.
   */
  private async appendToSentSafely(accountName: string, raw: Buffer): Promise<string | undefined> {
    try {
      await this.imapService.appendToSent(accountName, raw);
      return undefined;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const warning = `Sent successfully but failed to file copy in Sent folder: ${reason}`;
      await mcpLog('warning', 'smtp', warning);
      return warning;
    }
  }
}
