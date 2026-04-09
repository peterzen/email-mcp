/**
 * HTTP subcommand — Run email-mcp as an HTTP server with Streamable HTTP transport.
 *
 * Supports both GET (SSE) and POST (JSON-RPC) on /mcp, which is required for
 * claude.ai remote MCP connections. Each initialize handshake creates a new
 * session; subsequent requests are routed by the Mcp-Session-Id header.
 *
 * Usage:
 *   email-mcp http [port]          # default port 8000, host 0.0.0.0
 *
 * Environment overrides:
 *   MCP_PORT   — listening port
 *   MCP_HOST   — listening host
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createServer as http_createServer } from 'node:http';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { loadConfig } from '../config/loader.js';
import ConnectionManager from '../connections/manager.js';
import { bindServer, markInitialized, mcpLog } from '../logging.js';
import registerAllPrompts from '../prompts/register.js';
import registerAllResources from '../resources/register.js';
import RateLimiter from '../safety/rate-limiter.js';
import createServer from '../server.js';
import CalendarService from '../services/calendar.service.js';
import HooksService from '../services/hooks.service.js';
import ImapService from '../services/imap.service.js';
import LocalCalendarService from '../services/local-calendar.service.js';
import OAuthService from '../services/oauth.service.js';
import RemindersService from '../services/reminders.service.js';
import SchedulerService from '../services/scheduler.service.js';
import SmtpService from '../services/smtp.service.js';
import TemplateService from '../services/template.service.js';
import WatcherService from '../services/watcher.service.js';
import registerAllTools from '../tools/register.js';

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  schedulerInterval?: ReturnType<typeof setInterval>;
  cleanup: () => Promise<void>;
}

export default async function runHttpServer(portArg?: string): Promise<void> {
  const port = parseInt(portArg ?? process.env.MCP_PORT ?? '8000', 10);
  const host = process.env.MCP_HOST ?? '0.0.0.0';

  // Shared config loaded once; each session gets its own service instances so
  // that IMAP/SMTP connections are isolated per client session.
  const config = await loadConfig();

  const sessions = new Map<string, SessionEntry>();

  async function createSession(transport: StreamableHTTPServerTransport): Promise<() => Promise<void>> {
    const oauthService = new OAuthService();
    const connections = new ConnectionManager(config.accounts, oauthService);
    const rateLimiter = new RateLimiter(config.settings.rateLimit);
    const imapService = new ImapService(connections);
    const smtpService = new SmtpService(connections, rateLimiter, imapService);
    const templateService = new TemplateService();
    const calendarService = new CalendarService();
    const localCalendarService = new LocalCalendarService();
    const remindersService = new RemindersService();
    const schedulerService = new SchedulerService(smtpService, imapService);
    const watcherService = new WatcherService(config.settings.watcher, config.accounts);
    const hooksService = new HooksService(config.settings.hooks, imapService);

    const server = createServer();
    bindServer(server);

    registerAllTools(
      server,
      connections,
      imapService,
      smtpService,
      config,
      templateService,
      calendarService,
      localCalendarService,
      remindersService,
      schedulerService,
      watcherService,
      hooksService,
    );
    registerAllResources(server, connections, imapService, templateService, schedulerService);
    registerAllPrompts(server);

    let schedulerInterval: ReturnType<typeof setInterval> | undefined;

    const lowLevelServer = server.server;
    lowLevelServer.oninitialized = () => {
      markInitialized();

      // eslint-disable-next-line no-void
      void (async () => {
        try {
          const clientCaps = lowLevelServer.getClientCapabilities?.() ?? {};
          hooksService.start(lowLevelServer, { sampling: clientCaps.sampling != null });

          await watcherService.start();
          await mcpLog('info', 'server', 'Email MCP HTTP session started');

          try {
            const result = await schedulerService.checkAndSend();
            if (result.sent > 0) {
              await mcpLog('info', 'scheduler', `Sent ${result.sent} overdue email(s) on startup`);
            }
          } catch {
            // Non-fatal
          }

          schedulerInterval = setInterval(async () => {
            try {
              await schedulerService.checkAndSend();
            } catch {
              // Silent
            }
          }, 60_000);

          if (transport.sessionId) {
            const entry = sessions.get(transport.sessionId);
            if (entry) entry.schedulerInterval = schedulerInterval;
          }
        } catch (err) {
          process.stderr.write(
            `[email-mcp] post-init error: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      })();
    };

    const cleanup = async () => {
      if (schedulerInterval) clearInterval(schedulerInterval);
      hooksService.stop();
      await watcherService.stop();
      await connections.closeAll();
      await server.close();
    };

    // eslint-disable-next-line no-param-reassign
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) {
        const entry = sessions.get(sid);
        if (entry) {
          // eslint-disable-next-line no-void
          void entry.cleanup();
          sessions.delete(sid);
          process.stderr.write(`[email-mcp] Session closed: ${sid}\n`);
        }
      }
    };

    await server.connect(transport);

    return cleanup;
  }

  async function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  const httpServer = http_createServer(async (req, res) => {
    const url = req.url ?? '';
    if (!url.startsWith('/mcp')) {
      res.writeHead(404).end();
      return;
    }

    try {
      // Pre-parse body for POST requests
      let parsedBody: unknown;
      if (req.method === 'POST') {
        const raw = (await readBody(req)).toString();
        if (raw) {
          try {
            parsedBody = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' }).end(
              JSON.stringify({
                jsonrpc: '2.0',
                error: { code: -32700, message: 'Parse error' },
                id: null,
              }),
            );
            return;
          }
        }
      }

      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      if (sessionId) {
        // Route to existing session
        const entry = sessions.get(sessionId);
        if (!entry) {
          res.writeHead(404, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32001, message: 'Session not found' },
              id: null,
            }),
          );
          return;
        }
        await entry.transport.handleRequest(req, res, parsedBody);
      } else if (req.method === 'POST' && isInitializeRequest(parsedBody)) {
        // New session
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            process.stderr.write(`[email-mcp] New session: ${sid}\n`);
            sessions.set(sid, { transport, cleanup: transportCleanup });
          },
        });
        // cleanup is set by createSession after services are wired up
        let transportCleanup: () => Promise<void> = async () => {};
        transportCleanup = await createSession(transport);
        await transport.handleRequest(req, res, parsedBody);
      } else if (req.method === 'GET') {
        // GET without session ID: client probing before it has a session
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Missing Mcp-Session-Id header' },
            id: null,
          }),
        );
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Bad request' },
            id: null,
          }),
        );
      }
    } catch (err) {
      process.stderr.write(
        `[email-mcp] Request error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      if (!res.headersSent) {
        res.writeHead(500).end();
      }
    }
  });

  const shutdown = async () => {
    process.stderr.write('[email-mcp] Shutting down HTTP server...\n');
    await Promise.all(Array.from(sessions.values()).map(async (entry) => entry.cleanup()));
    sessions.clear();
    httpServer.close();
  };

  process.on('SIGINT', () => {
    // eslint-disable-next-line no-void
    void shutdown();
  });
  process.on('SIGTERM', () => {
    // eslint-disable-next-line no-void
    void shutdown();
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.listen(port, host, () => {
      process.stderr.write(`[email-mcp] HTTP server listening on ${host}:${port}/mcp\n`);
      resolve();
    });
    httpServer.on('error', reject);
  });

  // Keep process alive
  await new Promise<void>(() => {
    /* runs until SIGINT/SIGTERM */
  });
}
