export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
}

export interface GitHubAppConfig {
  appId: string;
  slug: string;
  privateKey: string;
  webhookSecret: string;
  apiUrl: string;
}

export interface ServerConfig {
  port: number;
  databaseUrl: string;
  authSecret: string;
  authBaseUrl: string;
  oidcAudience: string;
  trustedOrigins: string[];
  github?: GitHubOAuthConfig;
  githubApp?: GitHubAppConfig;
  isProduction: boolean;
}

const DEV_DATABASE_URL = 'postgresql://detektive:detektive@localhost:5432/detektive';
const DEV_AUTH_SECRET = 'detektive-dev-only-secret-change-before-production-32bytes';

function parseOrigins(raw: string | undefined): string[] {
  if (!raw?.trim()) {
    return ['http://localhost:4200'];
  }
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const isProduction = env.NODE_ENV === 'production';

  const rawPort = env.PORT;
  const port = rawPort ? Number.parseInt(rawPort, 10) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid PORT value: "${rawPort ?? ''}". Expected an integer between 1 and 65535.`,
    );
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl && isProduction) {
    throw new Error('DATABASE_URL is required when NODE_ENV=production.');
  }

  const authSecret = env.BETTER_AUTH_SECRET?.trim();
  if (!authSecret && isProduction) {
    throw new Error('BETTER_AUTH_SECRET is required when NODE_ENV=production.');
  }
  if (!authSecret && !isProduction) {
    console.warn(
      '[detektive/server] BETTER_AUTH_SECRET is not set; using an insecure development fallback secret.',
    );
  }

  const authBaseUrl = env.BETTER_AUTH_URL?.trim() ?? `http://localhost:${port}`;
  const oidcAudience = env.GITHUB_OIDC_AUDIENCE?.trim() ?? authBaseUrl;
  const trustedOrigins = parseOrigins(env.WEB_ORIGIN);

  const githubClientId = env.GITHUB_CLIENT_ID?.trim();
  const githubClientSecret = env.GITHUB_CLIENT_SECRET?.trim();
  const github =
    githubClientId && githubClientSecret
      ? { clientId: githubClientId, clientSecret: githubClientSecret }
      : undefined;

  const githubAppId = env.GITHUB_APP_ID?.trim();
  const githubAppSlug = env.GITHUB_APP_SLUG?.trim();
  const githubAppPrivateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  const githubAppWebhookSecret = env.GITHUB_APP_WEBHOOK_SECRET?.trim();
  const githubApiUrl = (env.GITHUB_API_URL?.trim() ?? 'https://api.github.com').replace(/\/+$/, '');
  const githubApp =
    githubAppId && githubAppSlug && githubAppPrivateKey && githubAppWebhookSecret
      ? {
          appId: githubAppId,
          slug: githubAppSlug,
          privateKey: githubAppPrivateKey.replaceAll('\\n', '\n'),
          webhookSecret: githubAppWebhookSecret,
          apiUrl: githubApiUrl,
        }
      : undefined;

  return {
    port,
    databaseUrl: databaseUrl ?? DEV_DATABASE_URL,
    authSecret: authSecret ?? DEV_AUTH_SECRET,
    authBaseUrl,
    oidcAudience,
    trustedOrigins,
    ...(github ? { github } : {}),
    ...(githubApp ? { githubApp } : {}),
    isProduction,
  };
}
