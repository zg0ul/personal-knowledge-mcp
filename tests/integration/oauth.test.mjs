import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { OAuthResource } from '../../packages/auth/resource.ts';
import { Knowledge } from '../../packages/search/index.ts';
import { createOwnerAuth } from '../helpers/oauth.mjs';
import { Audit, ToolRuntime } from '../../packages/operations/runtime.ts';
import { startHttp } from '../../apps/mcp-server/src/http.ts';

const { config, auth: ownerAuth, signToken: token } = await createOwnerAuth();
function wire(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}
function client() {
  return new Client(
    { name: 'test-client', version: '1' },
    { versionNegotiation: { mode: 'auto' } },
  );
}

test('OAuth HTTP discovers auth, enforces hosts/scopes, isolates apps and retrieves current server notes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-oauth-http-'));
  const vault = join(root, 'vault');
  cpSync(fileURLToPath(new URL('../../example-vault', import.meta.url)), vault, {
    recursive: true,
  });
  const knowledge = new Knowledge(vault),
    logs = [];
  const runtime = new ToolRuntime('test-instance', new Audit((event) => logs.push(event)));
  const auth = ownerAuth,
    aToken = await token('private-client-a'),
    bToken = await token('private-client-b');
  const http = await startHttp(knowledge, { oauth: auth, port: 0, runtime });
  const url = new URL(`http://127.0.0.1:${http.port}/mcp`),
    a = client(),
    b = client();
  try {
    for (const path of [auth.metadataPath, '/.well-known/oauth-protected-resource']) {
      const meta = await wire(new URL(path, url), { Host: 'knowledge.example' });
      assert.equal(meta.status, 200);
      assert.deepEqual(JSON.parse(meta.body), auth.metadata);
      assert.ok(!meta.body.includes(config.ownerSubject));
    }
    const absent = await wire(url);
    assert.equal(absent.status, 401);
    const browserMetadata = await wire(new URL(auth.metadataPath, url), {
      Origin: 'https://client.example',
    });
    assert.equal(browserMetadata.status, 200);
    assert.equal(browserMetadata.headers['access-control-allow-origin'], '*');
    assert.ok(
      absent.headers['www-authenticate'].includes('resource_metadata="' + auth.metadataUrl + '"'),
    );
    const invalid = await wire(url, { Authorization: 'Bearer PRIVATE_INVALID_TOKEN' });
    assert.equal(invalid.status, 401);
    assert.ok(invalid.headers['www-authenticate'].includes('invalid_token'));
    const limitedScope = await wire(url, {
      Authorization: 'Bearer ' + (await token('private-client-a', { scope: 'unrelated' })),
    });
    assert.equal(limitedScope.status, 403);
    assert.ok(limitedScope.headers['www-authenticate'].includes('insufficient_scope'));
    assert.equal(
      (await wire(url, { Host: 'evil.example', Authorization: 'Bearer ' + aToken })).status,
      403,
    );
    assert.equal(
      (await wire(url, { Origin: 'https://evil.example', Authorization: 'Bearer ' + aToken }))
        .status,
      403,
    );
    assert.equal(
      (await wire(new URL(auth.metadataPath, url), { Origin: 'https://knowledge.example' })).status,
      200,
    );
    await Promise.all([
      a.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: 'Bearer ' + aToken } },
        }),
      ),
      b.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: 'Bearer ' + bToken } },
        }),
      ),
    ]);
    assert.deepEqual((await a.listTools()).tools.map((tool) => tool.name).sort(), [
      'get_profile_context',
      'get_related_notes',
      'read_note',
      'search_notes',
    ]);
    const reads = await Promise.all(
      [a, b].map((c) => c.callTool({ name: 'read_note', arguments: { id: 'synthetic-profile' } })),
    );
    const before = JSON.parse(reads[0].content[0].text);
    assert.ok(before.content.includes('Sam Example'));
    const path = join(vault, 'Career/Profile.md');
    writeFileSync(
      path,
      readFileSync(path, 'utf8') + '\nUpdated preference: simple product screens.\n',
    );
    const after = JSON.parse(
      (await b.callTool({ name: 'read_note', arguments: { id: 'synthetic-profile' } })).content[0]
        .text,
    );
    assert.ok(after.content.includes('Updated preference: simple product screens.'));
    assert.notEqual(after.revision, before.revision);
    const context = JSON.parse(
      (await a.callTool({ name: 'get_profile_context', arguments: { topic: 'simple' } })).content[0]
        .text,
    );
    assert.ok(
      context.sources.some(
        (source) =>
          source.revision === after.revision &&
          source.excerpt.includes('Updated preference: simple product screens.'),
      ),
    );
    const actorA = await auth.authorize(aToken),
      actorB = await auth.authorize(bToken);
    for (const actor of [actorA, actorB])
      assert.ok(
        logs.some(
          (event) =>
            event.kind === 'tool' && event.action === 'read_note' && event.clientId === actor,
        ),
      );
    const serialized = JSON.stringify(logs);
    for (const value of [
      aToken,
      bToken,
      config.ownerSubject,
      'private-client-a',
      'private-client-b',
      'Sam Example',
      'Updated preference',
      'PRIVATE_INVALID_TOKEN',
    ])
      assert.ok(!serialized.includes(value));
  } finally {
    await Promise.allSettled([a.close(), b.close()]);
    await http.close();
    knowledge.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('OAuth clients share tool budgets', async () => {
  const root = fileURLToPath(new URL('../../example-vault', import.meta.url));
  const k = new Knowledge(root),
    auth = ownerAuth;
  const runtime = new ToolRuntime('test-instance', new Audit(() => {}), { limit: 1 });
  const http = await startHttp(k, { oauth: auth, port: 0, runtime }),
    url = new URL(`http://127.0.0.1:${http.port}/mcp`);
  const a = client(),
    b = client();
  try {
    for (const [c, id] of [
      [a, 'one'],
      [b, 'two'],
    ])
      await c.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: 'Bearer ' + (await token(id)) } },
        }),
      );
    assert.equal(
      (await a.callTool({ name: 'search_notes', arguments: { query: 'fictional' } })).isError,
      undefined,
    );
    assert.equal(
      (await b.callTool({ name: 'search_notes', arguments: { query: 'fictional' } })).isError,
      true,
    );
  } finally {
    await Promise.allSettled([a.close(), b.close()]);
    await http.close();
    k.close();
  }
});

test('OAuth verification-key outage is a generic service failure with no token or provider detail leak', async () => {
  const k = new Knowledge(fileURLToPath(new URL('../../example-vault', import.meta.url)));
  const auth = new OAuthResource(config, async () => {
    throw new Error('PRIVATE_PROVIDER_FAILURE');
  });
  const http = await startHttp(k, {
    oauth: auth,
    port: 0,
    runtime: new ToolRuntime('test-instance', new Audit(() => {})),
  });
  try {
    const result = await wire(new URL(`http://127.0.0.1:${http.port}/mcp`), {
      Authorization: 'Bearer ' + (await token('fixture-client')),
    });
    assert.equal(result.status, 503);
    assert.equal(result.headers['retry-after'], '30');
    assert.ok(!result.body.includes('PRIVATE_') && !result.headers['www-authenticate']);
  } finally {
    await http.close();
    k.close();
  }
});

test('a rejected token logs one line with a reason code and never the token or claim values', async () => {
  const k = new Knowledge(fileURLToPath(new URL('../../example-vault', import.meta.url)));
  const logs = [];
  const runtime = new ToolRuntime('test-instance', new Audit((event) => logs.push(event)));
  const http = await startHttp(k, { oauth: ownerAuth, port: 0, runtime });
  const url = new URL(`http://127.0.0.1:${http.port}/mcp`);
  const now = Math.floor(Date.now() / 1000);
  const stranger = await createOwnerAuth();
  const cases = [
    ['wrong_owner', await token('c', { claims: { sub: 'PRIVATE_OTHER_SUBJECT' } })],
    ['wrong_audience', await token('c', { claims: { aud: 'https://other.example/mcp' } })],
    ['bad_scope', await token('c', { scope: 'unrelated' })],
    ['expired', await token('c', { claims: { iat: now - 7200, exp: now - 3600 } })],
    ['bad_signature', await stranger.signToken('c')],
    ['malformed', 'PRIVATE_NOT_A_JWT'],
  ];
  try {
    for (const [reason, bearer] of cases) {
      logs.length = 0;
      const response = await wire(url, { Authorization: 'Bearer ' + bearer });
      assert.ok([401, 403].includes(response.status), reason);
      const lines = logs.filter((event) => event.action === 'auth_rejected');
      assert.equal(lines.length, 1, reason);
      assert.equal(lines[0].reason, reason);
      const serialized = JSON.stringify(logs);
      for (const secret of [bearer, 'PRIVATE_OTHER_SUBJECT', config.ownerSubject])
        assert.ok(!serialized.includes(secret), reason);
    }
  } finally {
    await http.close();
    k.close();
  }
});
