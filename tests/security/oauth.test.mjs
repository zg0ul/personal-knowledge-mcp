import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';

const pair = await generateKeyPair('RS256');
const wrongPair = await generateKeyPair('RS256');
const keys = createLocalJWKSet({
  keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'fixture', alg: 'RS256', use: 'sig' }],
});
const config = {
  resource: 'https://knowledge.example/mcp',
  issuer: 'https://login.example',
  jwksUri: 'https://login.example/.well-known/jwks.json',
  ownerSubject: 'fixture-owner',
};
async function resource(input = config) {
  const { OAuthResource } = await import('../../packages/auth/resource.ts');
  return new OAuthResource(input, keys);
}
async function token(changes = {}, options = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: config.issuer,
    aud: config.resource,
    sub: config.ownerSubject,
    iat: now - 10,
    exp: now + 300,
    jti: randomUUID(),
    client_id: 'fixture-client',
    scope: 'openid knowledge:read',
    ...changes,
  })
    .setProtectedHeader({
      alg: options.alg ?? 'RS256',
      kid: 'fixture',
      typ: options.typ ?? 'at+jwt',
    })
    .sign(options.key ?? pair.privateKey);
}

test('OAuth resource discovers the exact HTTPS resource and binds private audit actors to signed clients', async () => {
  const auth = await resource();
  assert.deepEqual(auth.metadata, {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: ['knowledge:read'],
    bearer_methods_supported: ['header'],
  });
  assert.equal(auth.metadataPath, '/.well-known/oauth-protected-resource/mcp');
  assert.equal(
    auth.metadataUrl,
    'https://knowledge.example/.well-known/oauth-protected-resource/mcp',
  );
  const actor = await auth.authorize(await token());
  assert.match(actor, /^oauth:[a-f0-9]{64}$/);
  assert.equal(await auth.authorize(await token()), actor);
  assert.equal(await auth.authorize(await token({ aud: [config.resource] })), actor);
  // Pocket ID adds itself as an audience when an identity scope (openid, email) is granted.
  const identityAudience = {
    aud: [config.resource, config.issuer],
    scope: 'openid email knowledge:read',
  };
  assert.equal(await auth.authorize(await token(identityAudience)), actor);
  assert.equal(await auth.authorize(await token({ aud: [config.issuer, config.resource] })), actor);
  assert.notEqual(await auth.authorize(await token({ client_id: 'second-client' })), actor);
  // Pocket ID sometimes issues a one-hour token with exp - iat = 3601 (separate clock reads).
  const now = Math.floor(Date.now() / 1000);
  assert.equal(await auth.authorize(await token({ iat: now, exp: now + 3601 })), actor);
  assert.ok(!actor.includes(config.ownerSubject) && !actor.includes('fixture-client'));
  const shared = {
    ...config,
    issuer: 'https://knowledge.example',
    jwksUri: 'https://knowledge.example/keys',
  };
  const sameHost = await resource(shared);
  assert.match(
    await sameHost.authorize(await token({ iss: shared.issuer })),
    /^oauth:[a-f0-9]{64}$/,
  );
});

test('OAuth rejects untrusted, wrong-owner, ID, machine, stale and underscoped access tokens', async (t) => {
  const auth = await resource();
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    ['wrong issuer', { iss: 'https://other.example' }],
    ['wrong audience', { aud: 'https://other.example/mcp' }],
    ['additional resource audience', { aud: [config.resource, 'https://other.example/mcp'] }],
    ['issuer-only audience', { aud: config.issuer }],
    ['issuer and client audience', { aud: [config.issuer, 'fixture-client'] }],
    ['duplicated resource audience', { aud: [config.resource, config.resource] }],
    [
      'resource, issuer and other audience',
      { aud: [config.resource, config.issuer, 'https://other.example/mcp'] },
    ],
    ['wrong owner', { sub: 'someone-else' }],
    ['expired', { exp: now - 30 }],
    ['future issuance', { iat: now + 120 }],
    ['future not-before', { nbf: now + 120 }],
    ['overlong lifetime', { exp: now + 7200 }],
    ['lifetime just past tolerance', { iat: now, exp: now + 3606 }],
    ['old issuance', { iat: now - 7200 }],
    ['missing expiry', { exp: undefined }],
    ['missing client', { client_id: undefined }],
    ['missing token identifier', { jti: undefined }],
    ['machine subject', { client_id: config.ownerSubject }],
    ['wrong signature', {}, { key: wrongPair.privateKey }],
    ['ID token type', {}, { typ: 'JWT' }],
    ['symmetric algorithm', {}, { alg: 'HS256', key: new Uint8Array(32).fill(7) }],
    ['missing scope', { scope: undefined }],
    ['malformed scope', { scope: 'knowledge:read\nprivate' }],
    ['insufficient scope', { scope: 'openid unrelated' }, {}, 'insufficient_scope'],
  ];
  for (const [name, claims, options, code = 'invalid_token'] of cases)
    await t.test(name, async () => {
      await assert.rejects(
        auth.authorize(await token(claims, options)),
        (error) => error.code === code && error.message === 'Access token rejected',
      );
    });
  await assert.rejects(auth.authorize('not-a-jwt'), (error) => error.code === 'invalid_token');
  await assert.rejects(auth.authorize('x'.repeat(8193)), (error) => error.code === 'invalid_token');
});

test('OAuth configuration is explicit HTTPS and single-owner', async () => {
  for (const input of [
    { ...config, resource: 'http://knowledge.example/mcp' },
    { ...config, resource: 'https://knowledge.example:8443/mcp' },
    { ...config, resource: 'https://knowledge.example/other' },
    { ...config, resource: 'https://knowledge.example/mcp?token=secret' },
    { ...config, issuer: 'https://user:secret@login.example' },
    { ...config, jwksUri: 'http://login.example/keys' },
    { ...config, ownerSubject: '' },
    { ...config, unknown: true },
  ])
    await assert.rejects(resource(input), /Invalid OAuth configuration/);
});

test('OAuth configuration JSON failures name fields but never echo the input', async () => {
  const { parseOAuthConfig } = await import('../../packages/auth/resource.ts');
  assert.deepEqual(parseOAuthConfig(JSON.stringify(config)), config);
  assert.throws(() => parseOAuthConfig('{PRIVATE_JSON_CANARY'), { message: 'not valid JSON' });
  const invalid = { ...config, resource: 'http://PRIVATE_VALUE.example/mcp', ownerSubject: '' };
  assert.throws(() => parseOAuthConfig(JSON.stringify(invalid)), {
    message: 'invalid: resource, ownerSubject',
  });
  const unknown = { ...config, PRIVATE_KEY_NAME: true };
  assert.throws(() => parseOAuthConfig(JSON.stringify(unknown)), {
    message: 'invalid: unknown field',
  });
});

test('unavailable verification keys fail closed without exposing provider errors or asking for new login', async () => {
  const { OAuthResource, AuthorizationUnavailable } =
    await import('../../packages/auth/resource.ts');
  const auth = new OAuthResource(config, async () => {
    throw new Error('PRIVATE_PROVIDER_FAILURE');
  });
  await assert.rejects(
    auth.authorize(await token()),
    (error) =>
      error.constructor === AuthorizationUnavailable &&
      error.message === 'Authorization temporarily unavailable',
  );
  const fixed = new OAuthResource(config, keys);
  assert.throws(() => {
    fixed.config.ownerSubject = 'someone-else';
  }, TypeError);
});
