import type { MiddlewareHandler } from 'hono';
import { API_KEY_PREFIX, type AuthInstance } from '../auth.js';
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

export type Principal = SessionPrincipal | ApiKeyPrincipal;

export interface AppVariables {
  principal: Principal;
}

export interface AppEnv {
  Variables: AppVariables;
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

export function requireAuth(auth?: AuthInstance): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!auth) {
      return problemResponse(c, {
        status: 503,
        slug: 'auth-unavailable',
        title: 'Authentication Unavailable',
        detail: 'Authentication backend is not configured for this server instance.',
      });
    }

    const explicitApiKey = c.req.header('x-api-key')?.trim();
    if (explicitApiKey) {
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
        const apiKeyPrincipal = await verifyApiKeyPrincipal(auth, bearerToken);
        if (!apiKeyPrincipal) {
          return unauthorizedResponse(c, 'Invalid or expired API key.');
        }
        c.set('principal', apiKeyPrincipal);
        await next();
        return undefined;
      }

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

      return unauthorizedResponse(c, 'Invalid or expired bearer token.');
    }

    const cookieSession = await resolveSessionPrincipal(auth, c.req.raw.headers);
    if (cookieSession) {
      c.set('principal', cookieSession);
      await next();
      return undefined;
    }

    return unauthorizedResponse(
      c,
      'Authentication required. Provide a session cookie, Bearer token, or X-API-Key header.',
    );
  };
}
