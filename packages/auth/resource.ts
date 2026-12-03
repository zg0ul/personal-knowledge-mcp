import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, errors, type JWTVerifyGetKey, type JWTPayload } from 'jose';
import { z } from 'zod';

const MAX_TOKEN_LENGTH = 8192;
const MAX_TOKEN_AGE_SECONDS = 3600;
// Issuers read the clock separately for iat and exp, so a one-hour token can span 3601 seconds.
const CLOCK_TOLERANCE_SECONDS = 5;
const READ_SCOPE = 'knowledge:read';

const httpsUrlSchema = z
  .string()
  .url()
  .max(2048)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  });

const scopeSchema = z
  .string()
  .min(1)
  .max(4096)
  // OAuth scope tokens use the printable ASCII ranges defined by RFC 6749.
  .regex(/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/);

const configSchema = z
  .object({
    resource: httpsUrlSchema.refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.pathname === '/mcp' && !url.port && url.href === value;
    }),
    issuer: httpsUrlSchema,
    jwksUri: httpsUrlSchema,
    ownerSubject: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)),
  })
  .strict();

const accessClaimsSchema = z.object({
  aud: z.union([z.string(), z.array(z.string()).min(1).max(2)]),
  sub: z.string(),
  iat: z.number(),
  exp: z.number(),
  jti: z.string().min(1).max(256),
  client_id: z.string().min(1).max(2048),
  scope: scopeSchema,
});

export type OAuthConfig = z.infer<typeof configSchema>;

/** Why a token was refused. A fixed code that is safe to log: it never carries token content. */
export type RejectionReason =
  | 'wrong_owner'
  | 'wrong_audience'
  | 'wrong_issuer'
  | 'bad_scope'
  | 'bad_lifetime'
  | 'expired'
  | 'bad_signature'
  | 'malformed';

export class AuthorizationRejected extends Error {
  readonly code: 'invalid_token' | 'insufficient_scope';
  readonly reason: RejectionReason;

  constructor(reason: RejectionReason = 'malformed') {
    super('Access token rejected');
    this.reason = reason;
    this.code = reason === 'bad_scope' ? 'insufficient_scope' : 'invalid_token';
  }
}

export class AuthorizationUnavailable extends Error {
  constructor() {
    super('Authorization temporarily unavailable');
  }
}

/**
 * Parses the JSON text of the OAuth configuration. Failures carry fixed text only: the input is
 * never echoed, and invalid fields are named by schema path, not by value.
 */
export function parseOAuthConfig(text: string): OAuthConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('not valid JSON');
  }
  const result = configSchema.safeParse(parsed);
  if (result.success) return result.data;
  const fields = result.error.issues.map((issue) =>
    issue.code === 'unrecognized_keys' ? 'unknown field' : issue.path.join('.') || 'value',
  );
  throw new Error('invalid: ' + [...new Set(fields)].join(', '));
}

/**
 * Accepts exactly [resource], or [resource, issuer] in either order. Pocket ID adds the issuer
 * when an identity scope (openid, email) is granted so the token also works at its /userinfo;
 * both audiences are owner-controlled. Any other audience still rejects the token.
 */
function isResourceAudience(audiences: string[], config: Readonly<OAuthConfig>): boolean {
  const unique = new Set(audiences);
  const hasNoDuplicates = unique.size === audiences.length;
  const includesResource = unique.has(config.resource);
  const onlyKnownAudiences = audiences.every(
    (audience) => audience === config.resource || audience === config.issuer,
  );
  return hasNoDuplicates && includesResource && onlyKnownAudiences;
}

function authorizePersonalRead(payload: JWTPayload, config: Readonly<OAuthConfig>): string {
  const parsedClaims = accessClaimsSchema.safeParse(payload);
  if (!parsedClaims.success) throw new AuthorizationRejected('malformed');
  const claims = parsedClaims.data;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const isForThisResource = isResourceAudience(audiences, config);
  const isOwner = claims.sub === config.ownerSubject;
  // Client-credentials tokens identify the client as their subject; this API requires a user.
  const isUserDelegation = claims.sub !== claims.client_id;
  const lifetime = claims.exp - claims.iat;

  if (!isForThisResource) throw new AuthorizationRejected('wrong_audience');
  if (!isOwner || !isUserDelegation) throw new AuthorizationRejected('wrong_owner');
  if (lifetime <= 0 || lifetime > MAX_TOKEN_AGE_SECONDS + CLOCK_TOLERANCE_SECONDS) {
    throw new AuthorizationRejected('bad_lifetime');
  }
  if (!claims.scope.split(' ').includes(READ_SCOPE)) throw new AuthorizationRejected('bad_scope');
  return claims.client_id;
}

function reasonForVerificationError(error: unknown): RejectionReason {
  if (error instanceof errors.JWTExpired) return 'expired';
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === 'aud') return 'wrong_audience';
    if (error.claim === 'iss') return 'wrong_issuer';
    if (error.claim === 'iat' || error.claim === 'nbf') return 'bad_lifetime';
    return 'malformed';
  }
  const isBadSignature =
    error instanceof errors.JWSSignatureVerificationFailed ||
    (error instanceof Error && 'code' in error && error.code === 'ERR_JWKS_NO_MATCHING_KEY');
  return isBadSignature ? 'bad_signature' : 'malformed';
}

/** Validates API access tokens; login, consent and token issuance belong to the issuer. */
export class OAuthResource {
  readonly config: Readonly<OAuthConfig>;
  readonly metadataPath = '/.well-known/oauth-protected-resource/mcp';
  readonly metadataUrl: string;
  readonly readScope = READ_SCOPE;
  private readonly keys: JWTVerifyGetKey;

  constructor(config: OAuthConfig, keys?: JWTVerifyGetKey) {
    try {
      this.config = Object.freeze(configSchema.parse(config));
    } catch {
      throw new Error('Invalid OAuth configuration');
    }
    this.metadataUrl = new URL(this.metadataPath, this.config.resource).href;
    const resolveKey =
      keys ??
      createRemoteJWKSet(new URL(this.config.jwksUri), {
        timeoutDuration: 5000,
        cooldownDuration: 30000,
        cacheMaxAge: 600000,
      });

    this.keys = async (header, token) => {
      try {
        return await resolveKey(header, token);
      } catch (error) {
        // An unknown key rejects the token. Provider outages should not trigger a new login.
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'ERR_JWKS_NO_MATCHING_KEY'
        ) {
          throw error;
        }
        throw new AuthorizationUnavailable();
      }
    };
  }

  get metadata() {
    return {
      resource: this.config.resource,
      authorization_servers: [this.config.issuer],
      scopes_supported: [this.readScope],
      bearer_methods_supported: ['header'],
    };
  }

  async authorize(token: string): Promise<string> {
    try {
      if (token.length > MAX_TOKEN_LENGTH) throw new AuthorizationRejected('malformed');
      const { payload } = await jwtVerify(token, this.keys, {
        issuer: this.config.issuer,
        audience: this.config.resource,
        algorithms: ['RS256', 'ES256'],
        typ: 'at+jwt',
        requiredClaims: ['sub', 'iat', 'exp', 'jti', 'client_id', 'scope'],
        maxTokenAge: MAX_TOKEN_AGE_SECONDS,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
      const clientId = authorizePersonalRead(payload, this.config);
      // Logs receive stable actors, never provider account IDs, client URLs or token identifiers.
      const identity = JSON.stringify([this.config.issuer, payload.sub, clientId]);
      return 'oauth:' + createHash('sha256').update(identity).digest('hex');
    } catch (error) {
      if (error instanceof AuthorizationRejected || error instanceof AuthorizationUnavailable) {
        throw error;
      }
      throw new AuthorizationRejected(reasonForVerificationError(error));
    }
  }
}
