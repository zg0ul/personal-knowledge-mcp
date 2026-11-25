import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { OAuthResource } from '../../../packages/auth/resource.ts';
import { Audit, OWNER_CLIENT_ID, ToolRuntime } from '../../../packages/operations/runtime.ts';
import { NoteProposer } from '../../../packages/note-proposals/github.ts';
import { Knowledge } from '../../../packages/search/index.ts';
import { ConfigError, PLACEHOLDER_OWNER_SUBJECT, loadConfig, type ServerConfig } from './config.ts';
import { createServer } from './server.ts';
import { MAX_BODY_BYTES, startHttp } from './http.ts';

interface Services {
  knowledge: Knowledge;
  runtime: ToolRuntime;
  proposer?: NoteProposer;
}

function startStdio({ knowledge, runtime, proposer }: Services): () => Promise<void> {
  const handle = serveStdio(() => createServer(knowledge, { runtime, proposer }), {
    transport: new StdioServerTransport(process.stdin, process.stdout, {
      maxBufferSize: MAX_BODY_BYTES,
    }),
  });
  process.stdin.once('end', () => void shutdown());
  return () => handle.close();
}

async function startHttpTransport(
  services: Services,
  settings: NonNullable<ServerConfig['http']>,
): Promise<() => Promise<void>> {
  if (settings.oauth.ownerSubject === PLACEHOLDER_OWNER_SUBJECT) {
    process.stderr.write(
      'OWNER_SUBJECT is not set: every sign-in will be rejected until you set it to your Pocket ID user ID\n',
    );
  }
  const http = await startHttp(services.knowledge, {
    oauth: new OAuthResource(settings.oauth),
    port: settings.port,
    listenHost: settings.host,
    runtime: services.runtime,
    proposer: services.proposer,
  });
  process.stderr.write(`MCP listening on ${settings.host}:${http.port}\n`);
  return () => http.close();
}

let knowledge: Knowledge | undefined;
let closeTransport: (() => Promise<void>) | undefined;
let stopping = false;

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await closeTransport?.();
    knowledge?.close();
    process.exit(0);
  } catch {
    process.stderr.write('Shutdown incomplete.\n');
    process.exit(1);
  }
}

try {
  const config = loadConfig(process.env);
  knowledge = new Knowledge(config.vaultRoot);
  knowledge.watch();
  const runtime = new ToolRuntime(OWNER_CLIENT_ID, new Audit());
  const proposer = config.proposer ? new NoteProposer(config.proposer) : undefined;
  const services = { knowledge, runtime, proposer };
  closeTransport = config.http
    ? await startHttpTransport(services, config.http)
    : startStdio(services);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void shutdown());
} catch (error) {
  knowledge?.close();
  const reason =
    error instanceof ConfigError
      ? error.message
      : 'check local configuration and port availability';
  process.stderr.write(`MCP startup failed: ${reason}\n`);
  process.exitCode = 1;
}
