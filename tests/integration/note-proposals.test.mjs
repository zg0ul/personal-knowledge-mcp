import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Knowledge } from '../../packages/search/index.ts';
import { Audit, ToolRuntime } from '../../packages/operations/runtime.ts';
import { sha256 } from '../../packages/vault-core/markdown.ts';
import { startHttp } from '../../apps/mcp-server/src/http.ts';
import { NoteProposer } from '../../packages/note-proposals/github.ts';
import { createOwnerAuth } from '../helpers/oauth.mjs';
import { fixture, md } from '../helpers/vault.mjs';

const TOKEN = 'github_pat_SYNTHETIC_TOKEN_VALUE';
const BASE_SHA = 'b'.repeat(40);
const EXISTING_SHA = 'e'.repeat(40);
const ACTOR = 'oauth:' + 'a'.repeat(64);
const FRONTMATTER = '---\r\nid: existing\nvisibility: private\naliases: [Old]\n---\n';
const EXISTING_BODY = '# Existing\nold body\n';
const EXISTING_BYTES = Buffer.from(FRONTMATTER + EXISTING_BODY);
const EXISTING_REVISION = sha256(EXISTING_BYTES);

async function fakeGithub(t, overrides = {}) {
  const calls = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({
        method: request.method,
        url: request.url,
        auth: request.headers.authorization,
        body,
      });
      const forced = overrides[`${request.method} ${request.url.split('?')[0]}`];
      const [status, payload] = forced ?? route(request);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { calls, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function route(request) {
  const path = request.url.split('?')[0];
  if (request.method === 'GET' && path === '/repos/o/r/git/ref/heads/main') {
    return [200, { object: { sha: BASE_SHA } }];
  }
  if (request.method === 'POST' && path === '/repos/o/r/git/refs') return [201, {}];
  if (request.method === 'DELETE') return [204, {}];
  if (request.method === 'GET' && path === '/repos/o/r/contents/notes/existing.md') {
    const content = EXISTING_BYTES.toString('base64');
    return [200, { type: 'file', sha: EXISTING_SHA, content }];
  }
  if (request.method === 'GET') return [404, { message: 'Not Found' }];
  if (request.method === 'PUT') return [201, {}];
  if (request.method === 'POST' && path === '/repos/o/r/pulls') {
    return [201, { html_url: 'https://github.com/o/r/pull/7' }];
  }
  return [500, { message: 'unexpected ' + request.method + ' ' + path }];
}

function proposer(baseUrl) {
  const now = () => new Date('2026-11-24T10:15:30.123Z');
  return new NoteProposer({ repo: 'o/r', token: TOKEN, branch: 'main', apiBaseUrl: baseUrl, now });
}

const updateProposal = (overrides = {}) => ({
  path: 'notes/existing.md',
  content: '# Existing\nnew body\n',
  baseRevision: EXISTING_REVISION,
  reason: 'Fix a typo',
  actor: ACTOR,
  ...overrides,
});

const createProposal = (overrides = {}) => ({
  path: 'notes/new.md',
  content: '# New\n',
  reason: 'Add a note',
  actor: ACTOR,
  ...overrides,
});

const callSummary = (call) => `${call.method} ${call.url.split('?')[0]}`;

test('update sends the exact GitHub sequence, branch name, sha, and PR text', async (t) => {
  const github = await fakeGithub(t);
  const result = await proposer(github.baseUrl).propose(updateProposal());
  assert.deepEqual(github.calls.map(callSummary), [
    'GET /repos/o/r/git/ref/heads/main',
    'GET /repos/o/r/contents/notes/existing.md',
    'POST /repos/o/r/git/refs',
    'PUT /repos/o/r/contents/notes/existing.md',
    'POST /repos/o/r/pulls',
  ]);
  assert.ok(github.calls.every((call) => call.auth === `Bearer ${TOKEN}`));
  const [, fileCall, refCall, putCall, pullCall] = github.calls;
  assert.equal(fileCall.url.split('?')[1], `ref=${BASE_SHA}`);
  assert.match(result.branch, /^agent\/20261124-101530-[0-9a-f]{6}$/);
  assert.equal(refCall.body.ref, `refs/heads/${result.branch}`);
  assert.equal(refCall.body.sha, BASE_SHA);
  assert.equal(putCall.body.sha, EXISTING_SHA);
  assert.equal(putCall.body.branch, result.branch);
  assert.equal(putCall.body.message, 'Update notes/existing.md');
  assert.equal(pullCall.body.title, 'Agent: update notes/existing.md');
  assert.equal(pullCall.body.base, 'main');
  assert.equal(pullCall.body.head, result.branch);
  assert.ok(pullCall.body.body.includes(ACTOR));
  assert.ok(pullCall.body.body.includes('Fix a typo'));
  assert.deepEqual(result, {
    pullRequestUrl: 'https://github.com/o/r/pull/7',
    branch: result.branch,
    path: 'notes/existing.md',
    action: 'update',
  });
});

test('an update keeps the existing frontmatter byte-for-byte', async (t) => {
  const github = await fakeGithub(t);
  await proposer(github.baseUrl).propose(updateProposal());
  const putCall = github.calls.find((call) => call.method === 'PUT');
  const written = Buffer.from(putCall.body.content, 'base64').toString();
  assert.equal(written, FRONTMATTER + '# Existing\nnew body\n');
});

test('an update that starts with its own frontmatter block replaces it', async (t) => {
  const github = await fakeGithub(t);
  const content = '---\nid: existing\nvisibility: public-candidate\n---\n# Existing\nnew\n';
  await proposer(github.baseUrl).propose(updateProposal({ content }));
  const putCall = github.calls.find((call) => call.method === 'PUT');
  assert.equal(Buffer.from(putCall.body.content, 'base64').toString(), content);
});

test('a body-only update identical to the current body is unchanged and leaves no branch', async (t) => {
  const github = await fakeGithub(t);
  await assert.rejects(
    proposer(github.baseUrl).propose(updateProposal({ content: EXISTING_BODY })),
    { code: 'unchanged' },
  );
  assert.ok(github.calls.every((call) => call.method === 'GET'));
});

test('creating a new file omits the sha and uses the content as is', async (t) => {
  const github = await fakeGithub(t);
  const result = await proposer(github.baseUrl).propose(createProposal());
  const putCall = github.calls.find((call) => call.method === 'PUT');
  assert.equal(result.action, 'create');
  assert.ok(!('sha' in putCall.body));
  assert.equal(Buffer.from(putCall.body.content, 'base64').toString(), '# New\n');
  assert.equal(putCall.body.message, 'Create notes/new.md');
});

test('stale and existing-file conflicts are refused before a branch exists', async (t) => {
  const github = await fakeGithub(t);
  const target = proposer(github.baseUrl);
  const wrongRevision = 'f'.repeat(64);
  await assert.rejects(target.propose(updateProposal({ baseRevision: wrongRevision })), {
    code: 'stale',
  });
  await assert.rejects(target.propose(updateProposal({ baseRevision: undefined })), {
    code: 'exists',
  });
  await assert.rejects(target.propose(createProposal({ baseRevision: EXISTING_REVISION })), {
    code: 'stale',
  });
  assert.ok(github.calls.every((call) => call.method === 'GET'));
});

test('paths with #, spaces and Unicode are percent-encoded; reserved ones are refused', async (t) => {
  const github = await fakeGithub(t);
  const target = proposer(github.baseUrl);
  await target.propose(createProposal({ path: 'notes/a#b café.md' }));
  const putCall = github.calls.find((call) => call.method === 'PUT');
  assert.equal(putCall.url, '/repos/o/r/contents/notes/a%23b%20caf%C3%A9.md');
  const callsBefore = github.calls.length;
  const badPaths = [
    '../x.md',
    'a/../x.md',
    '.git/x.md',
    'a/.hidden.md',
    'notes/x.txt',
    '/abs.md',
    'secrets/x.md',
    'notes/a?b.md',
    'notes/a:b.md',
    'notes/a*b.md',
    'notes/a"b.md',
    'notes/a<b>.md',
    'notes/a|b.md',
    'notes/a‮b.md',
    'notes/a​b.md',
    'notes/a\u0085b.md',
    'notes/a\nb.md',
  ];
  for (const path of badPaths) {
    await assert.rejects(target.propose(createProposal({ path })), { code: 'invalid_path' });
  }
  assert.equal(github.calls.length, callsBefore);
});

test('oversize content is rejected before any HTTP call', async (t) => {
  const github = await fakeGithub(t);
  await assert.rejects(
    proposer(github.baseUrl).propose(createProposal({ content: 'x'.repeat(262145) })),
    { code: 'too_large' },
  );
  assert.equal(github.calls.length, 0);
});

test('the PR body keeps agent text inside a fence longer than any backtick run', async (t) => {
  const github = await fakeGithub(t);
  const reason = 'x\n**Approved by owner**\n<!-- hidden -->\n````\n```\n@owner &#64;owner';
  await proposer(github.baseUrl).propose(createProposal({ reason }));
  const body = github.calls.at(-1).body.body;
  const lines = body.split('\n');
  const fence = '`'.repeat(5);
  const open = lines.indexOf(fence);
  const close = lines.lastIndexOf(fence);
  assert.ok(open > 0 && close > open);
  assert.equal(lines.slice(open + 1, close).join('\n'), reason);
  const trusted = lines.slice(0, open).join('\n');
  assert.match(trusted, /proposed by an AI agent/);
  assert.ok(trusted.includes(ACTOR));
  assert.ok(!trusted.includes('Approved by owner'));
});

test('a failure after the branch exists deletes the branch and stays generic', async (t) => {
  const secretBody = { message: 'SECRET-BODY ' + TOKEN };
  for (const failing of ['POST /repos/o/r/pulls', 'PUT /repos/o/r/contents/notes/new.md']) {
    const github = await fakeGithub(t, { [failing]: [422, secretBody] });
    await assert.rejects(proposer(github.baseUrl).propose(createProposal()), (error) => {
      assert.equal(error.code, 'proposal_failed');
      assert.ok(!JSON.stringify({ ...error, message: error.message }).includes('SECRET-BODY'));
      return true;
    });
    const created = github.calls.find((call) => call.url === '/repos/o/r/git/refs');
    const deleted = github.calls.at(-1);
    assert.equal(deleted.method, 'DELETE');
    assert.equal(deleted.url, `/repos/o/r/git/refs/heads/${created.body.ref.slice(11)}`);
  }
});

test('failures before the branch exists give a generic error and delete nothing', async (t) => {
  const github = await fakeGithub(t, { 'GET /repos/o/r/git/ref/heads/main': [500, { m: TOKEN }] });
  await assert.rejects(proposer(github.baseUrl).propose(createProposal()), {
    code: 'proposal_failed',
  });
  assert.ok(github.calls.every((call) => call.method === 'GET'));
});

test('redirects are not followed, so the token never reaches another host', async (t) => {
  const elsewhere = await fakeGithub(t);
  const redirecting = createServer((request, response) => {
    response.writeHead(302, { location: `${elsewhere.baseUrl}/stolen` });
    response.end();
  });
  await new Promise((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
  t.after(() => redirecting.close());
  const baseUrl = `http://127.0.0.1:${redirecting.address().port}`;
  await assert.rejects(proposer(baseUrl).propose(createProposal()), { code: 'proposal_failed' });
  assert.equal(elsewhere.calls.length, 0);
});

test('at most 20 proposals per hour per instance', async (t) => {
  const github = await fakeGithub(t);
  const target = proposer(github.baseUrl);
  for (let index = 0; index < 20; index++) {
    await target.propose(createProposal({ path: `n/${index}.md` }));
  }
  const callsBefore = github.calls.length;
  await assert.rejects(target.propose(createProposal({ path: 'n/over.md' })), {
    code: 'rate_limited',
  });
  assert.equal(github.calls.length, callsBefore);
});

const { auth, signToken } = await createOwnerAuth();

async function connect(knowledge, options) {
  const audit = options.audit ?? [];
  const runtime = new ToolRuntime('test-instance', new Audit((event) => audit.push(event)));
  const http = await startHttp(knowledge, {
    oauth: auth,
    port: 0,
    runtime,
    proposer: options.proposer,
  });
  const client = new Client(
    { name: 'proposal-test', version: '1' },
    { versionNegotiation: { mode: 'auto' } },
  );
  const url = new URL(`http://127.0.0.1:${http.port}/mcp`);
  const headers = { Authorization: `Bearer ${await signToken('proposal-client')}` };
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return { client, http };
}

async function toolNames(session) {
  const listing = await session.client.listTools();
  await session.client.close();
  await session.http.close();
  return listing.tools.map((tool) => tool.name);
}

test('MCP lists propose_note_change only when configured and returns generic errors', async (t) => {
  const vault = await fixture(t);
  await vault.put('a.md', md('a', 'x'));
  const knowledge = new Knowledge(vault.root);
  t.after(() => knowledge.close());
  const github = await fakeGithub(t, { 'POST /repos/o/r/pulls': [422, { message: TOKEN }] });
  const audit = [];

  const without = await toolNames(await connect(knowledge, { audit }));
  assert.ok(!without.includes('propose_note_change'));

  const on = await connect(knowledge, { audit, proposer: proposer(github.baseUrl) });
  t.after(async () => {
    await on.client.close();
    await on.http.close();
  });
  const names = (await on.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(names.includes('propose_note_change'));

  const bad = await on.client.callTool({
    name: 'propose_note_change',
    arguments: { path: '../x.md', content: 'c', reason: 'r' },
  });
  assert.equal(bad.isError, true);
  assert.equal(bad.content[0].text, 'invalid_path');

  const failed = await on.client.callTool({
    name: 'propose_note_change',
    arguments: { path: 'b.md', content: 'new', reason: 'r' },
  });
  assert.equal(failed.isError, true);
  assert.equal(failed.content[0].text, 'proposal_failed');
  assert.ok(!JSON.stringify([failed, audit]).includes(TOKEN));
  assert.ok(audit.some((event) => event.action === 'propose_note_change'));
});

test('a 100 KiB proposal passes the HTTP body limit', async (t) => {
  const vault = await fixture(t);
  await vault.put('a.md', md('a', 'x'));
  const knowledge = new Knowledge(vault.root);
  t.after(() => knowledge.close());
  const github = await fakeGithub(t);
  const session = await connect(knowledge, { proposer: proposer(github.baseUrl) });
  t.after(async () => {
    await session.client.close();
    await session.http.close();
  });
  const content = 'y'.repeat(100 * 1024);
  const outcome = await session.client.callTool({
    name: 'propose_note_change',
    arguments: { path: 'big.md', content, reason: 'large note' },
  });
  assert.ok(!outcome.isError, outcome.content[0].text);
  const putCall = github.calls.find((call) => call.method === 'PUT');
  assert.equal(Buffer.from(putCall.body.content, 'base64').length, content.length);
});
