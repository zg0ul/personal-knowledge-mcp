import { randomUUID } from 'node:crypto';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { OAuthResource } from '../../packages/auth/resource.ts';

export const oauthConfig = {
  resource: 'https://knowledge.example/mcp',
  issuer: 'https://login.example',
  jwksUri: 'https://login.example/keys',
  ownerSubject: 'private-owner-subject',
};

/** An OAuthResource verifying against a local key set, plus a signer for matching tokens. */
export async function createOwnerAuth(config = oauthConfig) {
  const pair = await generateKeyPair('ES256');
  const keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'fixture', alg: 'ES256' }],
  });
  async function signToken(clientId, { scope = 'knowledge:read', claims = {} } = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: config.issuer,
      aud: config.resource,
      sub: config.ownerSubject,
      client_id: clientId,
      jti: randomUUID(),
      scope,
      iat: now,
      exp: now + 300,
      ...claims,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'fixture' })
      .sign(pair.privateKey);
  }
  return { config, auth: new OAuthResource(config, keys), signToken };
}
