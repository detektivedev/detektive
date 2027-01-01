import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createApp } from '../dist/app.js';
import { createAuth, getAuthCapabilities, type AuthInstance } from '../dist/auth.js';
import type { GitHubAppConfig } from '../dist/config.js';
import type { ServerDatabase } from '../dist/db/index.js';
import { runPgliteMigrations } from '../dist/db/migrate.js';
import { serverSchema } from '../dist/db/schema.js';
import type { FetchLike } from '../dist/github/app-client.js';
import type { GitHubOidcVerifier } from '../dist/github/oidc.js';
import type { PullRequestWebhookDispatch } from '../dist/github/webhooks.js';

export interface TestServer {
  app: ReturnType<typeof createApp>;
  auth: AuthInstance;
  db: ServerDatabase;
  close: () => Promise<void>;
}

export async function createTestServer(options?: {
  github?: boolean;
  githubApp?: GitHubAppConfig;
  githubFetch?: FetchLike;
  oidcVerifier?: GitHubOidcVerifier;
  onPullRequestEvent?: (event: PullRequestWebhookDispatch) => void | Promise<void>;
}): Promise<TestServer> {
  const client = new PGlite();
  const db = drizzle(client, { schema: serverSchema });
  await runPgliteMigrations(db);

  const authConfig = {
    baseUrl: 'http://localhost:3000',
    secret: 'test-only-better-auth-secret-minimum-32-characters-long',
    trustedOrigins: ['http://localhost:4200'],
    ...(options?.github
      ? { github: { clientId: 'test-gh-id', clientSecret: 'test-gh-secret' } }
      : {}),
  };

  const auth = createAuth(db, authConfig);
  const app = createApp({
    auth,
    db,
    ...(options?.githubApp ? { githubApp: options.githubApp } : {}),
    ...(options?.githubFetch ? { githubFetch: options.githubFetch } : {}),
    ...(options?.oidcVerifier ? { oidcVerifier: options.oidcVerifier } : {}),
    ...(options?.onPullRequestEvent ? { onPullRequestEvent: options.onPullRequestEvent } : {}),
    trustedOrigins: authConfig.trustedOrigins,
    capabilities: getAuthCapabilities(authConfig),
  });

  return {
    app,
    auth,
    db,
    close: async () => {
      await client.close();
    },
  };
}

/**
 * Extracts `name=value` cookie pairs from `Set-Cookie` headers into a single `Cookie` header string.
 */
export function extractCookieHeader(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return setCookies
    .map((raw) => raw.split(';')[0]?.trim() ?? '')
    .filter((pair) => pair.length > 0)
    .join('; ');
}
