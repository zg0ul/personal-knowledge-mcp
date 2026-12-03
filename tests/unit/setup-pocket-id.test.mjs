import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIENTS,
  GROUP_NAME,
  PERMISSION_KEY,
  createPocketIdClient,
  findOwner,
  setupPocketId,
} from '../../scripts/setup-pocket-id.mjs';

const API_KEY = 'test-static-api-key-0123456789';
const STATIC_USER = { id: '00000000-0000-0000-0000-000000000000' };

/** In-memory stand-in for the Pocket ID admin endpoints the setup script uses. */
function createFakePocketId({ users = [] } = {}) {
  const state = { users, groups: [], apis: [], clients: new Map(), grants: new Map(), writes: [] };
  let nextId = 1;
  const newId = () => `id-${nextId++}`;
  const json = (status, body) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status });

  async function handle(method, path, body) {
    if (method === 'GET' && path === '/api/users') {
      return json(200, { data: state.users });
    }
    if (method === 'GET' && path === '/api/user-groups') {
      return json(200, { data: state.groups });
    }
    if (method === 'POST' && path === '/api/user-groups') {
      const group = { id: newId(), name: body.name, users: [] };
      state.groups.push(group);
      return json(201, group);
    }
    const groupMatch = path.match(/^\/api\/user-groups\/([^/]+)(\/users)?$/);
    if (groupMatch) {
      const group = state.groups.find((candidate) => candidate.id === groupMatch[1]);
      if (method === 'PUT') {
        group.users = body.userIds.map((id) => ({ id }));
      }
      return json(200, group);
    }
    if (method === 'GET' && path === '/api/apis') {
      return json(200, { data: state.apis });
    }
    if (method === 'POST' && path === '/api/apis') {
      const api = { id: newId(), resource: body.resource, permissions: [] };
      state.apis.push(api);
      return json(201, api);
    }
    const permissionsMatch = path.match(/^\/api\/apis\/([^/]+)\/permissions$/);
    if (permissionsMatch) {
      const api = state.apis.find((candidate) => candidate.id === permissionsMatch[1]);
      api.permissions = body.permissions.map((permission) => ({ id: newId(), ...permission }));
      return json(200, api);
    }
    const grantMatch = path.match(/^\/api\/apis\/([^/]+)\/clients\/([^/]+)$/);
    if (grantMatch) {
      state.grants.set(grantMatch[2], body);
      return json(200, body);
    }
    if (method === 'POST' && path === '/api/oidc/clients') {
      const client = { ...body, allowedUserGroups: [] };
      state.clients.set(body.id, client);
      return json(201, client);
    }
    const clientMatch = path.match(/^\/api\/oidc\/clients\/([^/]+)(\/allowed-user-groups)?$/);
    if (clientMatch) {
      const client = state.clients.get(clientMatch[1]);
      if (!client) {
        return json(404, { error: 'not found' });
      }
      if (method === 'PUT') {
        client.allowedUserGroups = body.userGroupIds.map((id) => ({ id }));
      }
      return json(200, client);
    }
    return json(500, { error: `unexpected ${method} ${path}` });
  }

  async function fetchImpl(url, init) {
    assert.equal(init.headers['X-API-Key'], API_KEY);
    const parsed = new URL(url);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    if (init.method !== 'GET') {
      state.writes.push(`${init.method} ${parsed.pathname}`);
    }
    return handle(init.method, parsed.pathname, body);
  }

  return { state, fetchImpl };
}

function run(fake, options = {}) {
  const pocketId = createPocketIdClient({
    baseUrl: 'http://issuer:1411',
    apiKey: API_KEY,
    fetchImpl: fake.fetchImpl,
  });
  return setupPocketId({
    pocketId,
    resource: 'https://knowledge.example.com/mcp',
    waitForOwner: async () => {
      throw new Error('no owner');
    },
    ...options,
  });
}

test('setup creates the group, API, permission, clients and grants, and returns the owner', async () => {
  const fake = createFakePocketId({ users: [STATIC_USER, { id: 'owner-1' }] });
  const ownerId = await run(fake);

  assert.equal(ownerId, 'owner-1');
  const group = fake.state.groups.find((candidate) => candidate.name === GROUP_NAME);
  assert.deepEqual(group.users, [{ id: 'owner-1' }]);
  const [api] = fake.state.apis;
  assert.equal(api.resource, 'https://knowledge.example.com/mcp');
  const permission = api.permissions.find((candidate) => candidate.key === PERMISSION_KEY);
  assert.ok(permission);
  for (const expected of CLIENTS) {
    const client = fake.state.clients.get(expected.id);
    assert.equal(client.isPublic, true);
    assert.equal(client.pkceEnabled, true);
    assert.equal(client.isGroupRestricted, true);
    assert.deepEqual(client.callbackURLs, expected.callbackURLs);
    assert.deepEqual(client.allowedUserGroups, [{ id: group.id }]);
    assert.deepEqual(fake.state.grants.get(expected.id), {
      userDelegatedAccess: true,
      clientAccess: false,
      userDelegatedPermissionIds: [permission.id],
      clientPermissionIds: [],
    });
  }
});

test('running setup again creates nothing new', async () => {
  const fake = createFakePocketId({ users: [STATIC_USER, { id: 'owner-1' }] });
  await run(fake);
  fake.state.writes.length = 0;
  await run(fake);

  const creations = fake.state.writes.filter((write) => write.startsWith('POST'));
  assert.deepEqual(creations, []);
  assert.equal(fake.state.groups.length, 1);
  assert.equal(fake.state.apis.length, 1);
  assert.equal(fake.state.clients.size, CLIENTS.length);
});

test('setup keeps existing API permissions and existing allowed groups', async () => {
  const fake = createFakePocketId({ users: [{ id: 'owner-1' }] });
  fake.state.apis.push({
    id: 'api-1',
    resource: 'https://knowledge.example.com/mcp',
    permissions: [{ id: 'perm-0', key: 'other:scope', name: 'Other' }],
  });
  fake.state.clients.set('claude-ai', {
    id: 'claude-ai',
    allowedUserGroups: [{ id: 'other-group' }],
  });
  await run(fake);

  const keys = fake.state.apis[0].permissions.map((permission) => permission.key);
  assert.deepEqual(keys, ['other:scope', PERMISSION_KEY]);
  const groupIds = fake.state.clients.get('claude-ai').allowedUserGroups.map((group) => group.id);
  assert.equal(groupIds.length, 2);
  assert.ok(groupIds.includes('other-group'));
});

test('setup waits until someone claims /setup', async () => {
  const fake = createFakePocketId({ users: [STATIC_USER] });
  let waits = 0;
  const ownerId = await run(fake, {
    waitForOwner: async () => {
      waits += 1;
      fake.state.users.push({ id: 'late-owner' });
    },
  });
  assert.equal(waits, 1);
  assert.equal(ownerId, 'late-owner');
});

test('owner selection refuses ambiguity and unknown subjects', async () => {
  const fake = createFakePocketId({ users: [{ id: 'a' }, { id: 'b' }] });
  const pocketId = createPocketIdClient({
    baseUrl: 'http://issuer:1411',
    apiKey: API_KEY,
    fetchImpl: fake.fetchImpl,
  });
  await assert.rejects(findOwner(pocketId), /More than one Pocket ID user/);
  assert.equal(await findOwner(pocketId, 'b'), 'b');
  await assert.rejects(findOwner(pocketId, 'missing'), /does not match/);
});

test('API errors name the request but never include the API key', async () => {
  const pocketId = createPocketIdClient({
    baseUrl: 'http://issuer:1411',
    apiKey: API_KEY,
    fetchImpl: async () => new Response('forbidden', { status: 403 }),
  });
  await assert.rejects(pocketId.post('/api/apis', {}), (error) => {
    assert.match(error.message, /POST \/api\/apis failed with 403/);
    assert.ok(!error.message.includes(API_KEY));
    return true;
  });
});
