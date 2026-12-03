import { accessSync, constants, lstatSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseOAuthConfig, type OAuthConfig } from '../../../packages/auth/resource.ts';
import {
  isValidBranchName,
  repoFromGithubUrl,
  type NoteProposerOptions,
} from '../../../packages/note-proposals/github.ts';

/** The owner subject Compose uses until the owner has enrolled in the identity provider. */
export const PLACEHOLDER_OWNER_SUBJECT = 'pending-owner-enrollment';

export interface HttpSettings {
  host: string;
  port: number;
  oauth: OAuthConfig;
}

export interface ServerConfig {
  vaultRoot: string;
  transport: 'stdio' | 'http';
  /** Present exactly when the transport is http. */
  http?: HttpSettings;
  proposer?: NoteProposerOptions;
}

/** Every message is fixed text naming the setting. It never contains an environment value. */
export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** An empty variable counts as unset, because Compose passes empty strings for unset values. */
function read(env: Env, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

function readVaultRoot(env: Env): string {
  const fallback = fileURLToPath(new URL('../../../example-vault', import.meta.url));
  const root = read(env, 'VAULT_ROOT') ?? fallback;
  try {
    const stat = lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error();
    accessSync(root, constants.R_OK);
  } catch {
    throw new ConfigError('VAULT_ROOT is not a readable directory');
  }
  return root;
}

function readTransport(env: Env): 'stdio' | 'http' {
  const transport = read(env, 'MCP_TRANSPORT') ?? 'stdio';
  if (transport !== 'stdio' && transport !== 'http') {
    throw new ConfigError('MCP_TRANSPORT must be stdio or http');
  }
  return transport;
}

function readOAuthConfig(env: Env): OAuthConfig {
  const json = read(env, 'MCP_OAUTH_CONFIG_JSON');
  if (!json) throw new ConfigError('MCP_TRANSPORT=http requires MCP_OAUTH_CONFIG_JSON');
  // compose.yaml builds the URLs from DOMAIN; an unset DOMAIN leaves an empty hostname.
  if (json.includes('https:///')) throw new ConfigError('DOMAIN is not set');
  try {
    return parseOAuthConfig(json);
  } catch (error) {
    // parseOAuthConfig messages are fixed text or schema field names.
    throw new ConfigError('MCP_OAUTH_CONFIG_JSON is ' + (error as Error).message);
  }
}

function readHttpSettings(env: Env): HttpSettings {
  const oauth = readOAuthConfig(env);
  const host = read(env, 'MCP_HOST') ?? '127.0.0.1';
  if (isIP(host) === 0) throw new ConfigError('MCP_HOST must be an IP address');
  const port = Number(read(env, 'MCP_PORT') ?? '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError('MCP_PORT must be an integer from 1 to 65535');
  }
  return { host, port, oauth };
}

function readProposer(env: Env): NoteProposerOptions | undefined {
  const token = read(env, 'NOTES_WRITE_TOKEN');
  if (!token) return undefined;
  const repo = repoFromGithubUrl(read(env, 'NOTES_REPO_URL') ?? '');
  if (!repo) throw new ConfigError('NOTES_REPO_URL is not a GitHub HTTPS URL');
  const branch = read(env, 'NOTES_BRANCH') ?? 'main';
  if (!isValidBranchName(branch)) throw new ConfigError('NOTES_BRANCH is not a valid branch name');
  return { repo, token, branch };
}

export function loadConfig(env: Env): ServerConfig {
  const transport = readTransport(env);
  if (transport === 'stdio' && read(env, 'MCP_OAUTH_CONFIG_JSON')) {
    throw new ConfigError('MCP_OAUTH_CONFIG_JSON is only used with MCP_TRANSPORT=http');
  }
  const vaultRoot = readVaultRoot(env);
  const http = transport === 'http' ? readHttpSettings(env) : undefined;
  return { vaultRoot, transport, http, proposer: readProposer(env) };
}
