import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Knowledge } from '../../packages/search/index.ts';
import { createOwnerAuth } from '../helpers/oauth.mjs';
import { startHttp } from '../../apps/mcp-server/src/http.ts';
const { auth, signToken } = await createOwnerAuth();
const root = fileURLToPath(new URL('../../example-vault/', import.meta.url));
const entry = fileURLToPath(new URL('../../apps/mcp-server/src/main.ts', import.meta.url));
async function exercise(client) {
  const list = await client.listTools();
  assert.deepEqual(list.tools.map((t) => t.name).sort(), [
    'get_profile_context',
    'get_related_notes',
    'read_note',
    'search_notes',
  ]);
  const search = await client.callTool({
    name: 'search_notes',
    arguments: { query: 'fictional', limit: 5 },
  });
  const parsed = JSON.parse(search.content[0].text);
  assert.ok(parsed.length >= 2);
  const read = await client.callTool({ name: 'read_note', arguments: { id: 'synthetic-profile' } });
  assert.ok(JSON.parse(read.content[0].text).content.includes('Sam Example'));
  const related = await client.callTool({
    name: 'get_related_notes',
    arguments: { id: 'synthetic-profile', depth: 2 },
  });
  assert.ok(JSON.parse(related.content[0].text).notes.some((n) => n.id === 'synthetic-project'));
  const profile = await client.callTool({ name: 'get_profile_context', arguments: {} });
  const sources = JSON.parse(profile.content[0].text).sources;
  assert.ok(
    sources.some((s) => s.id === 'synthetic-project' && s.excerpt.includes('personal project')),
  );
  assert.ok(
    sources.some(
      (s) => s.id === 'synthetic-experience' && s.excerpt.includes('Fictional employment'),
    ),
  );
  assert.ok(sources.every((s) => s.verification === 'unverified' && s.revision.length === 64));
  const denied = await client.callTool({
    name: 'read_note',
    arguments: { id: '../../etc/passwd' },
  });
  assert.equal(denied.isError, true);
  assert.equal(denied.content[0].text, 'Note unavailable');
  const invalid = await client.callTool({
    name: 'search_notes',
    arguments: { query: 'x', limit: 999 },
  });
  assert.equal(invalid.isError, true);
}
for (const mode of ['auto', 'legacy']) {
  test(`SDK ${mode} stdio client discovers and calls four read-only tools`, async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: {
        ...process.env,
        VAULT_ROOT: root,
        MCP_TRANSPORT: 'stdio',
        MCP_OAUTH_CONFIG_JSON: '',
      },
      stderr: 'pipe',
    });
    let errors = '';
    transport.stderr?.on('data', (chunk) => (errors += chunk));
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      { versionNegotiation: { mode } },
    );
    try {
      await client.connect(transport);
      await exercise(client);
      const events = errors
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.ok(events.length > 0);
      assert.ok(events.every((e) => e.kind === 'tool'));
      assert.ok(!errors.includes('Sam Example'));
      assert.ok(!errors.includes('fictional'));
    } finally {
      await client.close();
    }
  });
  test(`SDK ${mode} loopback HTTP enforces OAuth, hosts, origins and body limits`, async () => {
    const k = new Knowledge(root);
    const token = await signToken('test-client');
    const http = await startHttp(k, { oauth: auth, port: 0 });
    const url = new URL(`http://127.0.0.1:${http.port}/mcp`);
    const client = new Client(
      { name: 'test-http-client', version: '1.0.0' },
      { versionNegotiation: { mode } },
    );
    try {
      assert.equal((await fetch(url)).status, 401);
      assert.equal((await fetch(url, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
      assert.equal(
        (
          await fetch(url, {
            headers: { Authorization: 'Bearer ' + token, Origin: 'https://evil.example' },
          })
        ).status,
        403,
      );
      const badHost = await new Promise((resolve, reject) => {
        const req = request(
          url,
          { headers: { Authorization: 'Bearer ' + token, Host: 'evil.example' } },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(badHost, 403);
      assert.equal((await fetch(new URL('/health/ready', url))).status, 200);
      assert.equal(
        (
          await fetch(url, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: 'x'.repeat(330 * 1024),
          })
        ).status,
        413,
      );
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: 'Bearer ' + token } },
        }),
      );
      await exercise(client);
    } finally {
      await client.close();
      await http.close();
      k.close();
    }
  });
}

test('HTTP budget counts authenticated requests only and logs no inputs', async () => {
  const { Audit, ToolRuntime, WindowLimit } = await import('../../packages/operations/runtime.ts');
  const logs = [];
  const runtime = new ToolRuntime('budget-test', new Audit((event) => logs.push(event)));
  const token = await signToken('test-client');
  const k = new Knowledge(root);
  const http = await startHttp(k, {
    oauth: auth,
    port: 0,
    runtime,
    limit: new WindowLimit(2, 60000),
  });
  const url = `http://127.0.0.1:${http.port}`;
  const authenticated = { headers: { Authorization: 'Bearer ' + token } };
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal(
        (await fetch(url + '/mcp', { headers: { Authorization: 'Bearer PRIVATE_TOKEN' } })).status,
        401,
      );
      assert.equal((await fetch(url + '/mcp')).status, 401);
      assert.equal((await fetch(url + '/health/ready')).status, 200);
      assert.equal((await fetch(url + '/health/live')).status, 200);
    }
    assert.equal((await fetch(url + '/other', authenticated)).status, 404);
    assert.equal((await fetch(url + '/other', authenticated)).status, 404);
    const denied = await fetch(url + '/other?query=PRIVATE_QUERY', authenticated);
    assert.equal(denied.status, 429);
    assert.ok(Number(denied.headers.get('Retry-After')) > 0);
    assert.equal((await fetch(url + '/health/ready')).status, 200);
    assert.equal(logs.filter((e) => e.status === 'limited').length, 1);
    assert.ok(!JSON.stringify(logs).includes('PRIVATE_'));
  } finally {
    await http.close();
    k.close();
  }
});

test('anonymous traffic does not consume the authenticated request budget', async () => {
  const { WindowLimit } = await import('../../packages/operations/runtime.ts');
  const token = await signToken('test-client');
  const k = new Knowledge(root);
  const http = await startHttp(k, {
    oauth: auth,
    port: 0,
    limit: new WindowLimit(2, 60000),
  });
  const url = `http://127.0.0.1:${http.port}`;
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      assert.equal((await fetch(url + '/mcp')).status, 401);
    }
    const owner = await fetch(url + '/other', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(owner.status, 404);
  } finally {
    await http.close();
    k.close();
  }
});
