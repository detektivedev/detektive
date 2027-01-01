import { createPublicKey, createVerify, type KeyObject } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { ServerDatabase } from '../db/index.js';
import { githubInstallation, githubRepository } from '../db/schema.js';
import type { FetchLike } from './app-client.js';

export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const GITHUB_OIDC_JWKS_URL = 'https://token.actions.githubusercontent.com/.well-known/jwks';

const BASE64URL_PART_RE = /^[A-Za-z0-9_-]+$/;
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export interface GitHubOidcClaims {
  issuer: string;
  audience: string;
  subject: string;
  repositoryId: number;
  repository: string;
  repositoryOwnerId: string;
  sha: string;
  ref: string;
  eventName: string;
  expiresAt: number;
}

export interface GitHubOidcVerifierOptions {
  expectedAudience: string;
  issuer?: string;
  jwksUrl?: string;
  jwksCacheTtlMs?: number;
  minRefreshIntervalMs?: number;
  clockSkewSeconds?: number;
  fetchImpl?: FetchLike;
  nowSeconds?: () => number;
}

export interface GitHubOidcVerifier {
  readonly issuer: string;
  readonly expectedAudience: string;
  verify: (token: string) => Promise<GitHubOidcClaims>;
}

export interface ResolvedOidcTenant {
  organizationId: string;
  installationId: number;
  githubRepoId: number;
  repository: string;
}

interface RawJwk {
  kid?: unknown;
  kty?: unknown;
  use?: unknown;
  alg?: unknown;
  n?: unknown;
  e?: unknown;
}

interface RawJwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface RawJwtPayload {
  iss?: unknown;
  aud?: unknown;
  sub?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  repository_id?: unknown;
  repository?: unknown;
  repository_owner_id?: unknown;
  sha?: unknown;
  ref?: unknown;
  event_name?: unknown;
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!BASE64URL_PART_RE.test(segment)) {
    return null;
  }
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function isLikelyCompactJwt(token: string): boolean {
  const parts = token.split('.');
  return (
    parts.length === 3 && parts.every((part) => part.length > 0 && BASE64URL_PART_RE.test(part))
  );
}

/**
 * Unverified peek at the `iss` claim solely to route GitHub Actions OIDC JWTs
 * to the OIDC verifier instead of Better Auth session lookup.
 */
export function peekJwtIssuer(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  const payload = decodeBase64UrlJson(parts[1]) as RawJwtPayload | null;
  return typeof payload?.iss === 'string' ? payload.iss : null;
}

function matchesAudience(rawAud: unknown, expectedNormalized: string): string | null {
  if (!expectedNormalized) {
    return null;
  }
  if (typeof rawAud === 'string') {
    const normalized = normalizeUrl(rawAud);
    return normalized.length > 0 && normalized === expectedNormalized ? rawAud : null;
  }
  if (Array.isArray(rawAud)) {
    for (const item of rawAud) {
      if (typeof item === 'string') {
        const normalized = normalizeUrl(item);
        if (normalized.length > 0 && normalized === expectedNormalized) {
          return item;
        }
      }
    }
  }
  return null;
}

export class GitHubOidcError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'GitHubOidcError';
    this.code = code;
  }
}

export function createGitHubOidcVerifier(options: GitHubOidcVerifierOptions): GitHubOidcVerifier {
  const issuer = normalizeUrl(options.issuer ?? GITHUB_OIDC_ISSUER);
  const expectedAudience = normalizeUrl(options.expectedAudience);
  if (!issuer) {
    throw new Error('GitHub OIDC verifier requires a non-empty issuer.');
  }
  if (!expectedAudience) {
    throw new Error('GitHub OIDC verifier requires a non-empty expectedAudience.');
  }
  const jwksUrl = options.jwksUrl ?? GITHUB_OIDC_JWKS_URL;
  const jwksCacheTtlMs = options.jwksCacheTtlMs ?? 60 * 60 * 1000;
  const minRefreshIntervalMs = options.minRefreshIntervalMs ?? 60 * 1000;
  const clockSkewSeconds = options.clockSkewSeconds ?? 30;
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  let cachedKeys = new Map<string, KeyObject>();
  let lastFetchedMs = 0;
  let lastRefreshAttemptMs = 0;
  let inFlightRefresh: Promise<void> | null = null;

  async function fetchAndStoreJwks(): Promise<void> {
    const res = await fetchImpl(jwksUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'detektive-server' },
    });
    if (!res.ok) {
      throw new GitHubOidcError(
        'jwks_fetch_failed',
        `Failed to fetch GitHub Actions JWKS (${res.status}).`,
      );
    }

    const body = (await res.json()) as { keys?: RawJwk[] };
    const nextKeys = new Map<string, KeyObject>();
    for (const jwk of body.keys ?? []) {
      if (
        typeof jwk.kid === 'string' &&
        jwk.kid.length > 0 &&
        jwk.kty === 'RSA' &&
        typeof jwk.n === 'string' &&
        typeof jwk.e === 'string' &&
        (jwk.use === undefined || jwk.use === 'sig') &&
        (jwk.alg === undefined || jwk.alg === 'RS256')
      ) {
        try {
          nextKeys.set(
            jwk.kid,
            createPublicKey({
              key: {
                kty: 'RSA',
                n: jwk.n,
                e: jwk.e,
              },
              format: 'jwk',
            }),
          );
        } catch {
          // Skip malformed JWK entry rather than failing the whole keyset.
        }
      }
    }

    if (nextKeys.size === 0) {
      throw new GitHubOidcError('jwks_empty', 'GitHub Actions JWKS contained no valid RSA keys.');
    }

    cachedKeys = nextKeys;
    lastFetchedMs = Date.now();
  }

  async function refreshJwks(force: boolean): Promise<void> {
    if (inFlightRefresh) {
      await inFlightRefresh;
      return;
    }

    const nowMs = Date.now();
    if (!force && cachedKeys.size > 0 && nowMs - lastFetchedMs < jwksCacheTtlMs) {
      return;
    }
    if (lastRefreshAttemptMs > 0 && nowMs - lastRefreshAttemptMs < minRefreshIntervalMs) {
      if (cachedKeys.size > 0) {
        return;
      }
      throw new GitHubOidcError(
        'jwks_fetch_failed',
        'GitHub Actions JWKS refresh is temporarily in cooldown after a recent failure.',
      );
    }

    lastRefreshAttemptMs = nowMs;
    inFlightRefresh = fetchAndStoreJwks().finally(() => {
      inFlightRefresh = null;
    });
    await inFlightRefresh;
  }

  async function getSigningKey(kid: string): Promise<KeyObject> {
    await refreshJwks(false);
    const cached = cachedKeys.get(kid);
    if (cached) {
      return cached;
    }
    // Key rotation: retry once with a forced refresh (subject to cooldown).
    await refreshJwks(true);
    const refreshed = cachedKeys.get(kid);
    if (!refreshed) {
      throw new GitHubOidcError('unknown_kid', 'Unknown GitHub OIDC signing key.');
    }
    return refreshed;
  }

  return {
    issuer,
    expectedAudience,
    verify: async (token: string): Promise<GitHubOidcClaims> => {
      const parts = token.split('.');
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        throw new GitHubOidcError('malformed_jwt', 'Malformed OIDC JWT.');
      }
      const [headerSeg, payloadSeg, sigSeg] = parts;

      const header = decodeBase64UrlJson(headerSeg) as RawJwtHeader | null;
      if (header?.alg !== 'RS256') {
        throw new GitHubOidcError('unsupported_alg', 'GitHub OIDC JWT must use RS256.');
      }
      if (typeof header.kid !== 'string' || header.kid.length === 0 || header.kid.length > 128) {
        throw new GitHubOidcError('missing_kid', 'GitHub OIDC JWT header has an invalid kid.');
      }

      if (!BASE64URL_PART_RE.test(sigSeg)) {
        throw new GitHubOidcError('invalid_signature', 'Malformed JWT signature.');
      }

      const publicKey = await getSigningKey(header.kid);
      const verifier = createVerify('RSA-SHA256');
      verifier.update(`${headerSeg}.${payloadSeg}`);
      verifier.end();
      const signatureValid = verifier.verify(publicKey, Buffer.from(sigSeg, 'base64url'));
      if (!signatureValid) {
        throw new GitHubOidcError('invalid_signature', 'Invalid GitHub OIDC JWT signature.');
      }

      const payload = decodeBase64UrlJson(payloadSeg) as RawJwtPayload | null;
      if (!payload) {
        throw new GitHubOidcError('malformed_payload', 'Malformed GitHub OIDC JWT payload.');
      }

      if (typeof payload.iss !== 'string' || normalizeUrl(payload.iss) !== issuer) {
        throw new GitHubOidcError('invalid_issuer', 'Unexpected GitHub OIDC issuer.');
      }

      const matchedAud = matchesAudience(payload.aud, expectedAudience);
      if (!matchedAud) {
        throw new GitHubOidcError('invalid_audience', 'GitHub OIDC audience mismatch.');
      }

      const now = nowSeconds();
      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
        throw new GitHubOidcError('missing_exp', 'GitHub OIDC JWT is missing exp claim.');
      }
      if (now > payload.exp + clockSkewSeconds) {
        throw new GitHubOidcError('token_expired', 'GitHub OIDC JWT has expired.');
      }
      if (payload.nbf !== undefined) {
        if (typeof payload.nbf !== 'number' || now + clockSkewSeconds < payload.nbf) {
          throw new GitHubOidcError('token_not_active', 'GitHub OIDC JWT is not yet valid.');
        }
      }
      if (payload.iat !== undefined) {
        if (typeof payload.iat !== 'number' || payload.iat > now + clockSkewSeconds) {
          throw new GitHubOidcError('invalid_iat', 'GitHub OIDC JWT iat is in the future.');
        }
      }

      const rawRepoId =
        typeof payload.repository_id === 'string'
          ? Number.parseInt(payload.repository_id, 10)
          : typeof payload.repository_id === 'number'
            ? payload.repository_id
            : Number.NaN;
      if (!Number.isSafeInteger(rawRepoId) || rawRepoId < 1) {
        throw new GitHubOidcError(
          'missing_repository_id',
          'GitHub OIDC JWT is missing a valid repository_id claim.',
        );
      }

      if (typeof payload.repository !== 'string' || !REPO_SLUG_RE.test(payload.repository)) {
        throw new GitHubOidcError(
          'missing_repository',
          'GitHub OIDC JWT is missing a valid repository claim.',
        );
      }

      if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
        throw new GitHubOidcError('missing_sub', 'GitHub OIDC JWT is missing sub claim.');
      }

      return {
        issuer,
        audience: matchedAud,
        subject: payload.sub,
        repositoryId: rawRepoId,
        repository: payload.repository,
        repositoryOwnerId:
          typeof payload.repository_owner_id === 'string' ? payload.repository_owner_id : '',
        sha: typeof payload.sha === 'string' ? payload.sha : '',
        ref: typeof payload.ref === 'string' ? payload.ref : '',
        eventName: typeof payload.event_name === 'string' ? payload.event_name : '',
        expiresAt: payload.exp,
      };
    },
  };
}

/**
 * Resolves a verified GitHub OIDC token's immutable `repository_id` to its tenant-bound
 * Detektive organization via `github_repository` + `github_installation`.
 */
export async function resolveGitHubOidcTenant(
  db: ServerDatabase,
  claims: GitHubOidcClaims,
): Promise<ResolvedOidcTenant | null> {
  const rows = await db
    .select({
      organizationId: githubRepository.organizationId,
      installationId: githubRepository.installationId,
      githubRepoId: githubRepository.githubRepoId,
      fullName: githubRepository.fullName,
      enabled: githubRepository.enabled,
      suspendedAt: githubInstallation.suspendedAt,
    })
    .from(githubRepository)
    .innerJoin(
      githubInstallation,
      eq(githubRepository.installationId, githubInstallation.installationId),
    )
    .where(eq(githubRepository.githubRepoId, claims.repositoryId))
    .limit(1);

  const row = rows.at(0);
  if (!row || !row.enabled || row.suspendedAt !== null) {
    return null;
  }

  return {
    organizationId: row.organizationId,
    installationId: row.installationId,
    githubRepoId: row.githubRepoId,
    // Prefer the GitHub-signed slug paired with the immutable repository_id so repo renames never break OIDC.
    repository: claims.repository,
  };
}
