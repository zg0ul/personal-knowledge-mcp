// One-time Pocket ID setup: creates the owner group, the MCP API and one OAuth client per AI app,
// then prints the owner's user ID for OWNER_SUBJECT. Safe to run again: it only adds what is missing.
// Runs as the `setup` service in compose.yaml, which is the only service besides Pocket ID that
// receives STATIC_API_KEY. The MCP server never sees it.

export const GROUP_NAME = 'knowledge-owners';
export const PERMISSION_KEY = 'knowledge:read';
const STATIC_API_USER_ID = '00000000-0000-0000-0000-000000000000';

/** Predefined public PKCE clients. The IDs are public; the fixed callbacks are what protects them. */
export const CLIENTS = [
  {
    id: 'claude-ai',
    name: 'Claude.ai',
    callbackURLs: ['https://claude.ai/api/mcp/auth_callback'],
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    callbackURLs: ['https://chatgpt.com/connector_platform_oauth_redirect'],
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    // Pocket ID matches loopback callbacks on any port; both host spellings occur in practice.
    callbackURLs: ['http://localhost/callback', 'http://127.0.0.1/callback'],
  },
  {
    id: 'codex',
    name: 'Codex',
    // `codex mcp add` prints a callback with an extra path segment; config.toml uses /callback.
    callbackURLs: [
      'http://127.0.0.1/callback',
      'http://127.0.0.1/callback/**',
      'http://localhost/callback',
      'http://localhost/callback/**',
    ],
  },
];

/**
 * @typedef {object} PocketIdOptions
 * @property {string} baseUrl Pocket ID origin reachable from this container, e.g. http://issuer:1411
 * @property {string} apiKey STATIC_API_KEY
 * @property {typeof fetch} [fetchImpl]
 */

/** @param {PocketIdOptions} options */
export function createPocketIdClient(options) {
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request(method, path, body) {
    const response = await fetchImpl(new URL(path, options.baseUrl), {
      method,
      headers: {
        'X-API-Key': options.apiKey,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 404 && method === 'GET') {
      return undefined;
    }
    if (!response.ok) {
      // The response body is Pocket ID's error message; it never contains the API key.
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`Pocket ID ${method} ${path} failed with ${response.status}: ${detail}`);
    }
    if (response.status === 204) {
      return undefined;
    }
    return response.json();
  }

  return {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
    put: (path, body) => request('PUT', path, body),
  };
}

const listQuery = 'pagination[limit]=100';

async function ensureGroup(pocketId) {
  const page = await pocketId.get(`/api/user-groups?search=${GROUP_NAME}&${listQuery}`);
  const existing = page.data.find((group) => group.name === GROUP_NAME);
  if (existing) {
    return existing;
  }
  return pocketId.post('/api/user-groups', { name: GROUP_NAME, friendlyName: 'Knowledge owners' });
}

async function ensureApi(pocketId, resource) {
  const page = await pocketId.get(`/api/apis?${listQuery}`);
  let api = page.data.find((candidate) => candidate.resource === resource);
  if (!api) {
    api = await pocketId.post('/api/apis', { name: 'Personal knowledge MCP', resource });
  }
  const permissions = api.permissions ?? [];
  if (!permissions.some((permission) => permission.key === PERMISSION_KEY)) {
    // This endpoint replaces the whole set, so existing permissions are sent back unchanged.
    const kept = permissions.map(({ key, name, description }) => ({ key, name, description }));
    api = await pocketId.put(`/api/apis/${api.id}/permissions`, {
      permissions: [...kept, { key: PERMISSION_KEY, name: 'Read knowledge notes' }],
    });
  }
  const permission = api.permissions.find((candidate) => candidate.key === PERMISSION_KEY);
  return { id: api.id, permissionId: permission.id };
}

async function ensureClient(pocketId, client, group, api) {
  let existing = await pocketId.get(`/api/oidc/clients/${client.id}`);
  if (!existing) {
    existing = await pocketId.post('/api/oidc/clients', {
      id: client.id,
      name: client.name,
      callbackURLs: client.callbackURLs,
      isPublic: true,
      pkceEnabled: true,
      isGroupRestricted: true,
    });
  }
  const groupIds = (existing.allowedUserGroups ?? []).map((allowed) => allowed.id);
  if (!groupIds.includes(group.id)) {
    await pocketId.put(`/api/oidc/clients/${client.id}/allowed-user-groups`, {
      userGroupIds: [...groupIds, group.id],
    });
  }
  await pocketId.put(`/api/apis/${api.id}/clients/${client.id}`, {
    userDelegatedAccess: true,
    clientAccess: false,
    userDelegatedPermissionIds: [api.permissionId],
    clientPermissionIds: [],
  });
}

/** Returns the owner's user ID, or undefined while nobody has claimed /setup yet. */
export async function findOwner(pocketId, ownerSubject) {
  const page = await pocketId.get(`/api/users?${listQuery}`);
  const people = page.data.filter((user) => user.id !== STATIC_API_USER_ID);
  if (ownerSubject) {
    if (!people.some((user) => user.id === ownerSubject)) {
      throw new Error('OWNER_SUBJECT does not match any Pocket ID user');
    }
    return ownerSubject;
  }
  if (people.length > 1) {
    throw new Error('More than one Pocket ID user exists; set OWNER_SUBJECT to choose the owner');
  }
  return people[0]?.id;
}

async function addOwnerToGroup(pocketId, group, ownerId) {
  const detail = await pocketId.get(`/api/user-groups/${group.id}`);
  const memberIds = (detail.users ?? []).map((user) => user.id);
  if (!memberIds.includes(ownerId)) {
    await pocketId.put(`/api/user-groups/${group.id}/users`, { userIds: [...memberIds, ownerId] });
  }
}

/**
 * @typedef {object} SetupOptions
 * @property {ReturnType<typeof createPocketIdClient>} pocketId
 * @property {string} resource https://DOMAIN/mcp
 * @property {string} [ownerSubject] Optional: preselects the owner when several users exist
 * @property {() => Promise<void>} waitForOwner Called while no owner exists yet
 */

/** @param {SetupOptions} options */
export async function setupPocketId(options) {
  const group = await ensureGroup(options.pocketId);
  const api = await ensureApi(options.pocketId, options.resource);
  for (const client of CLIENTS) {
    await ensureClient(options.pocketId, client, group, api);
  }
  let ownerId = await findOwner(options.pocketId, options.ownerSubject);
  while (!ownerId) {
    await options.waitForOwner();
    ownerId = await findOwner(options.pocketId, options.ownerSubject);
  }
  await addOwnerToGroup(options.pocketId, group, ownerId);
  return ownerId;
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitForPocketId(baseUrl) {
  for (;;) {
    try {
      const response = await fetch(new URL('/healthz', baseUrl));
      if (response.ok) {
        return;
      }
    } catch {
      // Pocket ID is still starting.
    }
    await sleep(2000);
  }
}

function report(domain, ownerId) {
  const lines = [
    'setup: Pocket ID is configured.',
    `setup: OWNER_SUBJECT=${ownerId}`,
    `setup: MCP server URL: https://${domain}/mcp`,
    ...CLIENTS.map((client) => `setup: ${client.name} client ID: ${client.id}`),
    'setup: Next: set OWNER_SUBJECT, remove STATIC_API_KEY, add the NOTES_* variables, redeploy.',
  ];
  console.log(lines.join('\n'));
}

// ponytail: idles instead of exiting so Coolify does not report the stack as degraded; ~30 MB RSS.
function idle() {
  setInterval(() => {}, 2 ** 30);
}

async function main() {
  const domain = process.env.DOMAIN;
  const apiKey = process.env.STATIC_API_KEY;
  const baseUrl = process.env.POCKET_ID_URL ?? 'http://issuer:1411';
  const ownerSubject = process.env.OWNER_SUBJECT;
  if (!apiKey) {
    console.log('setup: STATIC_API_KEY is not set; nothing to do.');
    return idle();
  }
  if (!domain) {
    throw new Error('DOMAIN is required');
  }
  await waitForPocketId(baseUrl);
  const pocketId = createPocketIdClient({ baseUrl, apiKey });
  let announced = false;
  const ownerId = await setupPocketId({
    pocketId,
    resource: `https://${domain}/mcp`,
    ownerSubject: ownerSubject === 'pending-owner-enrollment' ? undefined : ownerSubject,
    waitForOwner: async () => {
      if (!announced) {
        console.log(`setup: waiting for you to claim https://${domain}/setup ...`);
        announced = true;
      }
      await sleep(5000);
    },
  });
  report(domain, ownerId);
  idle();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`setup: ${error.message}`);
    process.exitCode = 1;
  });
}
