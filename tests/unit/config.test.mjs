import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig } from '../../apps/mcp-server/src/config.ts';
import { oauthConfig } from '../helpers/oauth.mjs';

const vaultRoot = fileURLToPath(new URL('../../example-vault', import.meta.url));
const httpEnv = {
  VAULT_ROOT: vaultRoot,
  MCP_TRANSPORT: 'http',
  MCP_OAUTH_CONFIG_JSON: JSON.stringify(oauthConfig),
};

function assertConfigError(env, message) {
  assert.throws(
    () => loadConfig({ VAULT_ROOT: vaultRoot, ...env }),
    (error) => error instanceof ConfigError && error.message === message,
  );
}

test('stdio is the default and needs no OAuth configuration', () => {
  const config = loadConfig({ VAULT_ROOT: vaultRoot, MCP_OAUTH_CONFIG_JSON: '' });
  assert.equal(config.transport, 'stdio');
  assert.equal(config.http, undefined);
  assert.equal(config.proposer, undefined);
});

test('http requires OAuth configuration and defaults to loopback port 3000', () => {
  assertConfigError({ MCP_TRANSPORT: 'http' }, 'MCP_TRANSPORT=http requires MCP_OAUTH_CONFIG_JSON');
  assertConfigError(
    {
      MCP_TRANSPORT: 'http',
      MCP_OAUTH_CONFIG_JSON:
        '{"resource":"https:///mcp","issuer":"https://","jwksUri":"https:///.well-known/jwks.json","ownerSubject":"x"}',
    },
    'DOMAIN is not set',
  );
  const config = loadConfig(httpEnv);
  assert.deepEqual(config.http, { host: '127.0.0.1', port: 3000, oauth: oauthConfig });
  assert.equal(loadConfig({ ...httpEnv, MCP_HOST: '0.0.0.0' }).http.host, '0.0.0.0');
});

test('configuration failures are fixed messages that never echo values', () => {
  assertConfigError({ MCP_TRANSPORT: 'PRIVATE_VALUE' }, 'MCP_TRANSPORT must be stdio or http');
  assertConfigError(
    { MCP_OAUTH_CONFIG_JSON: JSON.stringify(oauthConfig) },
    'MCP_OAUTH_CONFIG_JSON is only used with MCP_TRANSPORT=http',
  );
  assertConfigError(
    { ...httpEnv, MCP_OAUTH_CONFIG_JSON: '{PRIVATE_VALUE' },
    'MCP_OAUTH_CONFIG_JSON is not valid JSON',
  );
  assertConfigError(
    { ...httpEnv, MCP_OAUTH_CONFIG_JSON: JSON.stringify({ ...oauthConfig, issuer: 'PRIVATE' }) },
    'MCP_OAUTH_CONFIG_JSON is invalid: issuer',
  );
  assertConfigError({ VAULT_ROOT: '/PRIVATE/missing' }, 'VAULT_ROOT is not a readable directory');
  assertConfigError({ ...httpEnv, MCP_HOST: 'PRIVATE.example' }, 'MCP_HOST must be an IP address');
  assertConfigError(
    { ...httpEnv, MCP_PORT: '99999' },
    'MCP_PORT must be an integer from 1 to 65535',
  );
});

test('a write token enables proposals for the repository in NOTES_REPO_URL', () => {
  const env = { VAULT_ROOT: vaultRoot, NOTES_WRITE_TOKEN: 't' };
  const url = 'https://github.com/o/r.git';
  assert.equal(
    loadConfig({ ...env, NOTES_WRITE_TOKEN: '', NOTES_REPO_URL: url }).proposer,
    undefined,
  );
  assert.deepEqual(loadConfig({ ...env, NOTES_REPO_URL: url }).proposer, {
    repo: 'o/r',
    token: 't',
    branch: 'main',
  });
  const plain = loadConfig({
    ...env,
    NOTES_REPO_URL: 'https://github.com/o/r',
    NOTES_BRANCH: 'dev',
  });
  assert.deepEqual(plain.proposer, { repo: 'o/r', token: 't', branch: 'dev' });
});

test('proposal configuration rejects anything but a plain GitHub HTTPS repository URL', () => {
  const message = 'NOTES_REPO_URL is not a GitHub HTTPS URL';
  for (const url of [
    undefined,
    'http://github.com/o/r.git',
    'https://github.com/o',
    'https://github.com/o/r/extra',
    'https://github.com/o/r/',
    'https://github.com/o/..',
    'https://user:pw@github.com/o/r.git',
    'https://github.com:444/o/r.git',
    'https://github.com/o/r.git?x=1',
    'https://github.com.evil.example/o/r.git',
    'git@github.com:o/r.git',
  ]) {
    assertConfigError({ NOTES_WRITE_TOKEN: 't', NOTES_REPO_URL: url }, message);
  }
  assertConfigError(
    { NOTES_WRITE_TOKEN: 't', NOTES_REPO_URL: 'https://github.com/o/r', NOTES_BRANCH: 'a..b' },
    'NOTES_BRANCH is not a valid branch name',
  );
});
