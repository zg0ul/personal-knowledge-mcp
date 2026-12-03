import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const composeUrl = new URL('../../compose.yaml', import.meta.url);
const overlayUrl = new URL('../../compose.traefik.yaml', import.meta.url);

test('Coolify can append management labels to both OAuth services', () => {
  const compose = parse(readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8'));
  for (const service of [compose.services.issuer, compose.services.knowledge]) {
    assert.ok(Array.isArray(service.labels));
    assert.ok(service.labels.every((label) => typeof label === 'string' && label.includes('=')));
  }
});

const domain = '${DOMAIN:-}';

test('OAuth configures authentication without a host bind mount', () => {
  const compose = parse(readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8'));
  const { knowledge } = compose.services;
  assert.ok(knowledge.volumes.every((volume) => volume.startsWith('notes:')));
  assert.deepEqual(JSON.parse(knowledge.environment.MCP_OAUTH_CONFIG_JSON), {
    resource: `https://${domain}/mcp`,
    issuer: `https://${domain}`,
    jwksUri: `https://${domain}/.well-known/jwks.json`,
    ownerSubject: '${OWNER_SUBJECT:-pending-owner-enrollment}',
  });
  assert.equal(knowledge.environment.MCP_HOST, '0.0.0.0');
  assert.equal(knowledge.environment.NOTES_REPO_URL, '${NOTES_REPO_URL:-}');
  assert.equal(knowledge.environment.NOTES_WRITE_TOKEN, '${NOTES_WRITE_TOKEN:-}');
});

test('OAuth relies on OAuth and rate limits both routers without an IP allowlist', () => {
  const { services } = parse(readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8'));
  const toMap = (labels) =>
    new Map(
      labels.map((label) => {
        const separator = label.indexOf('=');
        return [label.slice(0, separator), label.slice(separator + 1)];
      }),
    );
  const issuer = toMap(services.issuer.labels);
  const knowledge = toMap(services.knowledge.labels);
  const router = 'traefik.http.routers.knowledge-';
  const middleware = 'traefik.http.middlewares.knowledge-';
  const allLabels = [...services.issuer.labels, ...services.knowledge.labels].join('\n');

  assert.ok(!/ipallowlist|ipwhitelist|ClientIP|owner|jwks\.rule|claude/i.test(allLabels));
  assert.equal(issuer.get(router + 'login.middlewares'), 'knowledge-login-limit');
  assert.equal(knowledge.get(router + 'mcp.middlewares'), 'knowledge-mcp-limit');
  assert.ok(issuer.has(middleware + 'login-limit.ratelimit.average'));
  assert.ok(knowledge.has(middleware + 'mcp-limit.ratelimit.average'));
  assert.ok(issuer.has(router + 'login.rule'));
  assert.equal(issuer.get(router + 'login.service'), 'knowledge-login');
  assert.ok(
    Number(knowledge.get(router + 'mcp.priority')) > Number(issuer.get(router + 'login.priority')),
  );
  assert.equal(issuer.get(router + 'http.entrypoints'), 'http');
  assert.equal(issuer.get(router + 'http.middlewares'), 'knowledge-to-https');
  assert.equal(issuer.get(middleware + 'to-https.redirectscheme.scheme'), 'https');
  for (const name of ['login', 'mcp']) {
    const labels = name === 'login' ? issuer : knowledge;
    assert.equal(labels.get(router + name + '.entrypoints'), 'https');
  }

  const mcpRule = knowledge.get(router + 'mcp.rule');
  const mcpPaths = [...mcpRule.matchAll(/Path\(`([^`]+)`\)/g)].map((match) => match[1]);
  assert.deepEqual(mcpPaths.sort(), [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/mcp',
  ]);
  assert.ok(!mcpRule.includes('PathPrefix'));
  assert.equal(knowledge.get(router + 'mcp.service'), 'knowledge-mcp');
});

test('Notes sync sidecar is pinned, hardened, unlabelled and keeps the token out of arguments', () => {
  const { services, volumes } = parse(
    readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8'),
  );
  const { notes, knowledge } = services;
  assert.match(notes.image, /^alpine\/git:v[\d.]+@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(notes.cap_drop, ['ALL']);
  assert.equal(notes.read_only, true);
  assert.ok(notes.security_opt.includes('no-new-privileges:true'));
  assert.equal(notes.labels, undefined);
  assert.equal(notes.networks, undefined);
  assert.deepEqual(notes.volumes, ['notes:/vault']);
  const healthcheck = notes.healthcheck.test.join('\n');
  assert.ok(healthcheck.includes('git -C /vault rev-parse --verify --quiet HEAD'));
  assert.ok(healthcheck.includes('[ -z "$$NOTES_REPO_URL" ]'));
  assert.ok('notes' in volumes);

  const script = [...notes.entrypoint, ...notes.command].join('\n');
  assert.ok(!/https?:\/\/[^\s/]*@/.test(script));
  assert.ok(!/x-access-token:/.test(script));
  assert.ok(
    script.includes(
      `helper='!f() { echo username=x-access-token; echo "password=$$NOTES_READ_TOKEN"; }; f'`,
    ),
  );
  assert.match(script, /fetch --quiet --depth 1 "\$\$NOTES_REPO_URL"/);
  assert.match(script, /find \/vault -mindepth 1 -delete/);
  assert.match(script, /notes: NOTES_REPO_URL\/NOTES_READ_TOKEN not set; serving an empty vault/);
  assert.match(script, /notes sync failed \(exit \$\$\?\); keeping the last good checkout/);
  assert.equal(notes.environment.NOTES_REPO_URL, '${NOTES_REPO_URL:-}');
  assert.equal(notes.environment.NOTES_READ_TOKEN, '${NOTES_READ_TOKEN:-}');

  assert.deepEqual(knowledge.volumes, ['notes:/vault:ro']);
  assert.equal(knowledge.environment.VAULT_ROOT, '/vault');
  assert.equal(knowledge.depends_on, undefined);
});

test('compose.yaml has no hardcoded hostname and builds without runtime variables', () => {
  const source = readFileSync(composeUrl, 'utf8');
  const { services } = parse(source);
  // No `:?` anywhere: Coolify interpolates the file at build time without runtime variables.
  assert.ok(!/\$\{[A-Z_]+:\?/.test(source));
  assert.equal(services.issuer.environment.APP_URL, `https://${domain}`);
  const labels = [...services.issuer.labels, ...services.knowledge.labels];
  const hostRules = labels.filter((label) => label.includes('Host('));
  assert.equal(hostRules.length, 3);
  for (const rule of hostRules) {
    assert.ok(rule.includes('Host(`' + domain + '`)'));
  }
  const withoutDomain = source.replaceAll(domain, '');
  assert.ok(!/https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(withoutDomain));
});

test('Traefik overlay is pinned, hardened, keeps the dashboard off and matches the compose labels', () => {
  const { services, networks } = parse(readFileSync(overlayUrl, 'utf8'));
  const { traefik } = services;
  const proxy = services['socket-proxy'];
  assert.match(traefik.image, /^traefik:v3\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  assert.match(proxy.image, /^tecnativa\/docker-socket-proxy:v[\d.]+@sha256:[0-9a-f]{64}$/);
  assert.ok(traefik.security_opt.includes('no-new-privileges:true'));
  assert.equal(traefik.read_only, true);
  assert.deepEqual(traefik.cap_drop, ['ALL']);
  assert.deepEqual(traefik.cap_add, ['NET_BIND_SERVICE']);
  assert.ok(!(traefik.volumes ?? []).some((volume) => volume.includes('docker.sock')));
  assert.deepEqual(proxy.volumes, ['/var/run/docker.sock:/var/run/docker.sock:ro']);
  assert.equal(proxy.ports, undefined);
  assert.deepEqual(proxy.networks, ['socket']);
  assert.deepEqual(traefik.networks, ['edge', 'socket']);
  assert.equal(networks.socket.internal, true);
  assert.equal(networks.edge.external, false);
  assert.equal(proxy.environment.CONTAINERS, '1');
  const enabled = Object.keys(proxy.environment).filter((name) => proxy.environment[name] !== '0');
  assert.deepEqual(enabled, ['CONTAINERS']);
  const flags = traefik.command.join('\n');
  assert.ok(flags.includes('--providers.docker.endpoint=tcp://socket-proxy:2375'));
  assert.ok(!/api|dashboard/i.test(flags));
  assert.ok(flags.includes('--providers.docker.exposedbydefault=false'));
  assert.ok(flags.includes('--entrypoints.http.address=:80'));
  assert.ok(flags.includes('--entrypoints.https.address=:443'));
  assert.ok(flags.includes('--certificatesresolvers.letsencrypt.acme.'));
  assert.ok(flags.includes('${ACME_EMAIL:?'));
  assert.ok(traefik.ports.every((port) => !port.includes('8080')));

  const { services: base } = parse(readFileSync(composeUrl, 'utf8'));
  const labels = [...base.issuer.labels, ...base.knowledge.labels].join('\n');
  assert.match(labels, /\.entrypoints=http\b/);
  assert.match(labels, /\.entrypoints=https\b/);
  assert.ok(labels.includes('certresolver=${CERT_RESOLVER:-letsencrypt}'));
});

test('Dockerfile does not ship the example vault or the removed workspace file', () => {
  const dockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
  assert.ok(!/^COPY .*example-vault/m.test(dockerfile));
  assert.ok(!dockerfile.includes('pnpm-workspace.yaml'));
});

test('only Pocket ID and the setup service receive the static admin key', () => {
  const { services, networks } = parse(readFileSync(composeUrl, 'utf8'));
  const { issuer, setup, knowledge, notes } = services;
  assert.equal(issuer.environment.STATIC_API_KEY, '${STATIC_API_KEY:-}');
  assert.equal(setup.environment.STATIC_API_KEY, '${STATIC_API_KEY:-}');
  for (const service of [knowledge, notes]) {
    assert.ok(!JSON.stringify(service).includes('STATIC_API_KEY'));
  }
  // setup talks to Pocket ID over a private network with no internet access and is never routed.
  assert.deepEqual(setup.networks, ['admin']);
  assert.equal(networks.admin.internal, true);
  assert.ok(issuer.networks.includes('admin'));
  assert.ok(!(knowledge.networks ?? []).includes('admin'));
  assert.equal(setup.labels, undefined);
  assert.equal(setup.ports, undefined);
  assert.equal(setup.read_only, true);
  assert.deepEqual(setup.cap_drop, ['ALL']);
  assert.ok(setup.security_opt.includes('no-new-privileges:true'));
  assert.equal(setup.image, knowledge.image);
});
