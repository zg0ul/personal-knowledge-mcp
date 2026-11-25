import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { Knowledge } from '../../../packages/search/index.ts';
import type { NoteProposer } from '../../../packages/note-proposals/github.ts';
import { OWNER_CLIENT_ID, ToolRuntime, WindowLimit } from '../../../packages/operations/runtime.ts';
import {
  OAuthResource,
  AuthorizationRejected,
  AuthorizationUnavailable,
} from '../../../packages/auth/resource.ts';
import { createServer } from './server.ts';

// Fits a 256 KiB note plus JSON escaping and envelope overhead (also used by stdio).
export const MAX_BODY_BYTES = 320 * 1024;
const MAX_HEADER_BYTES = 8 * 1024;
const READINESS_CACHE_MS = 1000;

type AuthorizationErrorCode = AuthorizationRejected['code'];

export interface HttpServerOptions {
  oauth: OAuthResource;
  port?: number;
  proposer?: NoteProposer;
  runtime?: ToolRuntime;
  limit?: WindowLimit;
  /** Bind address. Loopback unless a container or reverse proxy needs it wider. */
  listenHost?: string;
}

function rejectRequest(response: ServerResponse, status: number): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ error: status === 401 ? 'Unauthorized' : 'Request rejected' }));
}

function rejectAuthorization(
  response: ServerResponse,
  oauth: OAuthResource,
  error?: AuthorizationErrorCode,
): void {
  const metadata = `Bearer resource_metadata="${oauth.metadataUrl}", scope="${oauth.readScope}"`;
  response.setHeader('WWW-Authenticate', metadata + (error ? `, error="${error}"` : ''));
  rejectRequest(response, error === 'insufficient_scope' ? 403 : 401);
}

function reportUnexpectedFailure(response: ServerResponse): void {
  if (response.headersSent) response.end();
  else rejectRequest(response, 500);
}

function isAllowedHost(host: string, publicUrl: URL): boolean {
  return /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host) || host === publicUrl.host;
}

function isAllowedOrigin(header: string, host: string, publicUrl: URL): boolean {
  try {
    const origin = new URL(header);
    const local =
      origin.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(origin.hostname) &&
      origin.host === host;
    return origin.origin === header && (local || origin.origin === publicUrl.origin);
  } catch {
    return false;
  }
}

function serveResourceMetadata(
  request: IncomingMessage,
  response: ServerResponse,
  oauth: OAuthResource,
): boolean {
  const isMetadata =
    request.url === oauth.metadataPath || request.url === '/.well-known/oauth-protected-resource';
  if (!isMetadata) return false;

  // Discovery is public and contains no owner identity, tokens or note data.
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    response.end();
  } else if (request.method === 'GET' || request.method === 'HEAD') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(oauth.metadata));
  } else {
    response.setHeader('Allow', 'GET, HEAD, OPTIONS');
    response.writeHead(405);
    response.end();
  }
  return true;
}

export async function startHttp(knowledge: Knowledge, options: HttpServerOptions) {
  const { oauth } = options;
  const runtime = options.runtime ?? new ToolRuntime(OWNER_CLIENT_ID);
  const budget = options.limit ?? new WindowLimit();

  const mcp = createMcpHandler(
    () => createServer(knowledge, { runtime, proposer: options.proposer }),
    {
      maxRequestBodySize: MAX_BODY_BYTES,
      maxSubscriptions: 4,
    },
  );
  const handler = toNodeHandler(mcp, { maxRequestBodySize: MAX_BODY_BYTES });
  const publicUrl = new URL(oauth.config.resource);
  let lastReadinessCheck = 0;
  let readiness = 503;

  function readinessStatus(): number {
    if (!runtime.healthy) return 503;
    if (Date.now() - lastReadinessCheck < READINESS_CACHE_MS) return readiness;
    try {
      knowledge.reconcile();
      readiness = 200;
    } catch {
      readiness = 503;
    }
    lastReadinessCheck = Date.now();
    return readiness;
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const health = request.url === '/health/live' || request.url === '/health/ready';
    let actor = runtime.clientId;
    // Set only to a fixed reason code when a token is refused; it is logged, the token never is.
    let rejection: string | undefined;
    response.once('finish', () => {
      runtime.audit.record({
        kind: 'http',
        action: rejection ? 'auth_rejected' : health ? 'health' : 'request',
        clientId: actor,
        status: response.statusCode < 400 ? 'success' : 'rejected',
        reason: rejection,
      });
    });
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    const host = request.headers.host ?? '';
    if (!isAllowedHost(host, publicUrl)) return rejectRequest(response, 403);
    if (serveResourceMetadata(request, response, oauth)) return;
    if (request.headers.origin && !isAllowedOrigin(request.headers.origin, host, publicUrl)) {
      return rejectRequest(response, 403);
    }

    if (request.method === 'GET' && health) {
      const status = request.url === '/health/ready' ? readinessStatus() : 200;
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ status: status === 200 ? 'ok' : 'unavailable' }));
      return;
    }
    if (!runtime.healthy) return rejectRequest(response, 503);

    const authorizationHeaders = request.rawHeaders.filter(
      (_, index) => index % 2 === 0 && request.rawHeaders[index].toLowerCase() === 'authorization',
    );
    if (authorizationHeaders.length > 1) {
      rejection = 'malformed';
      return rejectAuthorization(response, oauth, 'invalid_token');
    }

    const bearer = /^Bearer ([^\s,]+)$/i.exec(request.headers.authorization ?? '');
    if (!bearer) {
      rejection = request.headers.authorization ? 'malformed' : 'missing_token';
      return rejectAuthorization(
        response,
        oauth,
        request.headers.authorization ? 'invalid_token' : undefined,
      );
    }
    try {
      actor = await oauth.authorize(bearer[1]);
    } catch (error) {
      if (error instanceof AuthorizationUnavailable) {
        response.setHeader('Retry-After', '30');
        return rejectRequest(response, 503);
      }
      const rejected =
        error instanceof AuthorizationRejected ? error : new AuthorizationRejected('malformed');
      rejection = rejected.reason;
      return rejectAuthorization(response, oauth, rejected.code);
    }
    if (response.destroyed || response.writableEnded) return;
    if (!runtime.healthy) return rejectRequest(response, 503);

    const admission = budget.take();
    if (!admission.allowed) {
      if (admission.notice) {
        runtime.audit.record({
          kind: 'http',
          action: 'request',
          clientId: runtime.clientId,
          status: 'limited',
        });
      }
      response.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': String(admission.retryAfter),
        'Cache-Control': 'no-store',
      });
      response.end('{"error":"Request temporarily limited"}');
      return;
    }

    if (request.url !== '/mcp') return rejectRequest(response, 404);
    await runtime.withClient(actor, () => handler(request, response));
  }

  const server = createHttpServer({ maxHeaderSize: MAX_HEADER_BYTES }, (request, response) => {
    void handleRequest(request, response).catch(() => reportUnexpectedFailure(response));
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxConnections = 32;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 3000, options.listenHost ?? '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : (options.port ?? 3000),
    async close() {
      await mcp.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
