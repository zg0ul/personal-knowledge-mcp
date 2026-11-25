import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const main = fileURLToPath(new URL('../../apps/mcp-server/src/main.ts', import.meta.url));
const vault = fileURLToPath(new URL('../../example-vault', import.meta.url));
const config = {
  resource: 'https://knowledge.example/mcp',
  issuer: 'https://login.example',
  jwksUri: 'https://login.example/keys',
  ownerSubject: 'fixture-private-owner',
};
function env(extra = {}) {
  return {
    ...process.env,
    VAULT_ROOT: vault,
    MCP_TRANSPORT: 'http',
    MCP_OAUTH_CONFIG_JSON: JSON.stringify(config),
    MCP_HOST: '',
    ...extra,
  };
}

test('startup failures print one fixed line naming the problem and never echo values', () => {
  const cases = [
    [{ MCP_OAUTH_CONFIG_JSON: '' }, 'MCP_TRANSPORT=http requires MCP_OAUTH_CONFIG_JSON'],
    [{ MCP_TRANSPORT: 'stdio' }, 'MCP_OAUTH_CONFIG_JSON is only used with MCP_TRANSPORT=http'],
    [{ MCP_OAUTH_CONFIG_JSON: '{PRIVATE_JSON_CANARY' }, 'MCP_OAUTH_CONFIG_JSON is not valid JSON'],
    [
      {
        MCP_OAUTH_CONFIG_JSON: JSON.stringify({ ...config, resource: 'http://PRIVATE_CANARY/mcp' }),
      },
      'MCP_OAUTH_CONFIG_JSON is invalid: resource',
    ],
    [{ VAULT_ROOT: '/PRIVATE_CANARY/missing' }, 'VAULT_ROOT is not a readable directory'],
    [
      { NOTES_WRITE_TOKEN: 'PRIVATE_CANARY', NOTES_REPO_URL: 'https://gitlab.example/o/r' },
      'NOTES_REPO_URL is not a GitHub HTTPS URL',
    ],
  ];
  for (const [extra, message] of cases) {
    const result = spawnSync(process.execPath, [main], {
      input: '',
      encoding: 'utf8',
      timeout: 5000,
      env: env(extra),
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, `MCP startup failed: ${message}\n`);
  }
});

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Starts the server, waits for its listening line, and returns what it has printed so far. */
async function startAndStop(extra, inspect) {
  const port = await freePort();
  const child = spawn(process.execPath, [main], {
    env: env({ MCP_PORT: String(port), ...extra }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.resume();
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('startup timed out')), 5000);
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (stderr.includes('listening on 127.0.0.1:' + port)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('exited before readiness: ' + stderr));
      });
    });
    await inspect({ base: 'http://127.0.0.1:' + port, stderr: () => stderr });
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
}

test('OAuth startup advertises auth, and a real owner subject draws no warning', async () => {
  await startAndStop({}, async ({ base, stderr }) => {
    const metadata = await fetch(base + '/.well-known/oauth-protected-resource/mcp');
    assert.equal(metadata.status, 200);
    assert.equal((await metadata.json()).resource, config.resource);
    const denied = await fetch(base + '/mcp');
    assert.equal(denied.status, 401);
    assert.ok(denied.headers.get('WWW-Authenticate').includes('resource_metadata'));
    assert.ok(!stderr().includes(config.ownerSubject));
    assert.ok(!stderr().includes('OWNER_SUBJECT is not set'));
  });
});

test('the placeholder owner subject prints an enrollment warning at startup', async () => {
  const placeholder = JSON.stringify({ ...config, ownerSubject: 'pending-owner-enrollment' });
  await startAndStop({ MCP_OAUTH_CONFIG_JSON: placeholder }, async ({ stderr }) => {
    assert.ok(
      stderr().includes(
        'OWNER_SUBJECT is not set: every sign-in will be rejected until you set it to your Pocket ID user ID\n',
      ),
    );
  });
});
