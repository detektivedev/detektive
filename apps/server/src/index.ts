import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createAuth, getAuthCapabilities } from './auth.js';
import { loadServerConfig } from './config.js';
import { createPostgresDb } from './db/index.js';
import { runPostgresMigrations } from './db/migrate.js';
import { createGitHubOidcVerifier } from './github/oidc.js';

async function main(): Promise<void> {
  const config = loadServerConfig();
  const postgres = createPostgresDb(config.databaseUrl);

  await runPostgresMigrations(postgres.db);

  const auth = createAuth(postgres.db, {
    baseUrl: config.authBaseUrl,
    secret: config.authSecret,
    trustedOrigins: config.trustedOrigins,
    ...(config.github ? { github: config.github } : {}),
  });

  const oidcVerifier = createGitHubOidcVerifier({
    expectedAudience: config.oidcAudience,
  });

  const app = createApp({
    auth,
    db: postgres.db,
    oidcVerifier,
    ...(config.githubApp ? { githubApp: config.githubApp } : {}),
    trustedOrigins: config.trustedOrigins,
    capabilities: getAuthCapabilities(config),
  });

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
    },
    (info) => {
      console.log(`Server is running on http://localhost:${info.port}`);
    },
  );

  const shutdown = (): void => {
    server.close(() => {
      void postgres.close().finally(() => {
        process.exit(0);
      });
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  console.error('[detektive/server] Failed to start:', error);
  process.exit(1);
});
