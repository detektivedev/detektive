import type { MiddlewareHandler } from 'hono';
import { API_KEY_PREFIX, type AuthInstance } from '../auth.js';
import type { ServerDatabase } from '../db/index.js';
import {
  type GitHubOidcClaims,
  GitHubOidcError,
  type GitHubOidcVerifier,
  isLikelyCompactJwt,
  peekJwtIssuer,
  resolveGitHubOidcTenant,
} from '../github/oidc.js';
import { problemResponse } from '../problem.js';

export interface SessionPrincipal {
  kind: 'session';
  userId: string;
  email: string;
  name: string;
  activeOrganizationId: string | null;
  sessionId: string;
}

export interface ApiKeyPrincipal {
  kind: 'api-key';
  keyId: string;
  name: string | null;
  referenceId: string;
  configId: string;
  permissions: Record<string, string[]> | null;
}

export interface GitHubOidcPrincipal {
  kind: 'github-oidc';
  organizationId: string;
  installationId: number;
  githubRepoId: number;
  repository: string;
  sha: string;
  ref: string;
  eventName: string;
  subject: string;
}

export type Principal = SessionPrincipal | ApiKeyPrincipal | GitHubOidcPrincipal;

export interface AppVariables {
  principal: Principal;
}

export interface AppEnv {
  Variables: AppVariables;
}

export interface RequireAuthOptions {
  auth?: AuthInstance;
  db?: ServerDatabase;
  oidcVerifier?: GitHubOidcVerifier;
}

function unauthorizedResponse(
  c: Parameters<MiddlewareHandler<AppEnv>>[0],
  detail: string,
): Response {
  c.header('WWW-Authenticate', 'Bearer realm="detektive"');
  return problemResponse(c, {
    status: 401,
    slug: 'unauthorized',
    title: 'Unauthorized',
    detail,
  });
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}

async function verifyApiKeyPrincipal(
  auth: AuthInstance,
  key: string,
): Promise<ApiKeyPrincipal | null> {
  try {
    const result = await auth.api.verifyApiKey({
      body: { key },
    });
    if (!result.valid || !result.key) {
      return null;
    }
    return {
      kind: 'api-key',
      keyId: result.key.id,
      name: result.key.name,
      referenceId: result.key.referenceId,
      configId: result.key.configId,
      permissions: result.key.permissions ?? null,
    };
  } catch {
    return null;
  }
}

async function resolveSessionPrincipal(
  auth: AuthInstance,
  headers: Headers,
): Promise<SessionPrincipal | null> {
  try {
    const result = await auth.api.getSession({ headers });
    if (!result) {
      return null;
    }
    const activeOrg =
      'activeOrganizationId' in result.session &&
      typeof result.session.activeOrganizationId === 'string'
        ? result.session.activeOrganizationId
        : null;
    return {
      kind: 'session',
      userId: result.user.id,
      email: result.user.email,
      name: result.user.name,
      activeOrganizationId: activeOrg,
      sessionId: result.session.id,
    };
  } catch {
    return null;
  }
}

export function requireAuth(options: RequireAuthOptions = {}): MiddlewareHandler<AppEnv> {
  const { auth, db, oidcVerifier } = options;

  return async (c, next) => {
    if (!auth && !oidcVerifier) {
      return problemResponse(c, {
        status: 503,
        slug: 'auth-unavailable',
        title: 'Authentication Unavailable',
        detail: 'Authentication backend is not configured for this server instance.',
      });
    }

    const explicitApiKey = c.req.header('x-api-key')?.trim();
    if (explicitApiKey) {
      if (!auth) {
        return unauthorizedResponse(c, 'API key authentication is not available.');
      }
      const apiKeyPrincipal = await verifyApiKeyPrincipal(auth, explicitApiKey);
      if (!apiKeyPrincipal) {
        return unauthorizedResponse(c, 'Invalid or expired API key.');
      }
      c.set('principal', apiKeyPrincipal);
      await next();
      return undefined;
    }

    const bearerToken = extractBearerToken(c.req.header('authorization'));
    if (bearerToken) {
      if (bearerToken.startsWith(API_KEY_PREFIX)) {
        if (!auth) {
          return unauthorizedResponse(c, 'API key authentication is not available.');
        }
        const apiKeyPrincipal = await verifyApiKeyPrincipal(auth, bearerToken);
        if (!apiKeyPrincipal) {
          return unauthorizedResponse(c, 'Invalid or expired API key.');
        }
        c.set('principal', apiKeyPrincipal);
        await next();
        return undefined;
      }

      if (oidcVerifier && db && isLikelyCompactJwt(bearerToken)) {
        const unverifiedIssuer = peekJwtIssuer(bearerToken);
        if (unverifiedIssuer?.replace(/\/+$/, '') === oidcVerifier.issuer) {
          let claims: GitHubOidcClaims;
          try {
            claims = await oidcVerifier.verify(bearerToken);
          } catch (error: unknown) {
            if (
              !(error instanceof GitHubOidcError) ||
              error.code === 'jwks_fetch_failed' ||
              error.code === 'jwks_empty'
            ) {
              return problemResponse(c, {
                status: 503,
                slug: 'oidc-jwks-unavailable',
                title: 'OIDC Verification Unavailable',
                detail:
                  'Unable to reach GitHub Actions JWKS to verify the OIDC token. Retry shortly.',
              });
            }
            return unauthorizedResponse(c, error.message);
          }

          const tenant = await resolveGitHubOidcTenant(db, claims);
          if (!tenant) {
            return problemResponse(c, {
              status: 403,
              slug: 'repository-not-linked',
              title: 'Repository Not Linked',
              detail:
                'This GitHub repository is not linked to an active Detektive workspace or its installation is suspended.',
            });
          }

          c.set('principal', {
            kind: 'github-oidc',
            organizationId: tenant.organizationId,
            installationId: tenant.installationId,
            githubRepoId: tenant.githubRepoId,
            repository: tenant.repository,
            sha: claims.sha,
            ref: claims.ref,
            eventName: claims.eventName,
            subject: claims.subject,
          });
          await next();
          return undefined;
        }
      }

      if (auth) {
        const sessionPrincipal = await resolveSessionPrincipal(auth, c.req.raw.headers);
        if (sessionPrincipal) {
          c.set('principal', sessionPrincipal);
          await next();
          return undefined;
        }

        const fallbackApiKeyPrincipal = await verifyApiKeyPrincipal(auth, bearerToken);
        if (fallbackApiKeyPrincipal) {
          c.set('principal', fallbackApiKeyPrincipal);
          await next();
          return undefined;
        }
      }

      return unauthorizedResponse(c, 'Invalid or expired bearer token.');
    }

    if (auth) {
      const cookieSession = await resolveSessionPrincipal(auth, c.req.raw.headers);
      if (cookieSession) {
        c.set('principal', cookieSession);
        await next();
        return undefined;
      }
    }

    return unauthorizedResponse(
      c,
      'Authentication required. Provide a session cookie, Bearer token (API key or GitHub Actions OIDC JWT), or X-API-Key header.',
    );
  };
}
