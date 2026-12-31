import { apiKey } from '@better-auth/api-key';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { bearer } from 'better-auth/plugins/bearer';
import { organization } from 'better-auth/plugins/organization';
import type { GitHubOAuthConfig } from './config.js';
import type { ServerDatabase } from './db/index.js';
import { authSchema } from './db/schema.js';
import { ensurePersonalOrganization } from './orgs/personal.js';

export interface AuthConfig {
  baseUrl: string;
  secret: string;
  trustedOrigins: string[];
  github?: GitHubOAuthConfig;
}

export interface AuthCapabilities {
  emailAndPassword: true;
  github: boolean;
}

export const API_KEY_PREFIX = 'dtk_';

export function getAuthCapabilities(config: Pick<AuthConfig, 'github'>): AuthCapabilities {
  return {
    emailAndPassword: true,
    github: Boolean(config.github?.clientId && config.github.clientSecret),
  };
}

export interface AuthSessionResult {
  user: {
    id: string;
    email: string;
    name: string;
    image?: string | null;
  };
  session: {
    id: string;
    userId: string;
    activeOrganizationId?: string | null;
  };
}

export interface VerifyApiKeyResult {
  valid: boolean;
  key: {
    id: string;
    name: string | null;
    referenceId: string;
    configId: string;
    permissions?: Record<string, string[]> | null;
  } | null;
}

export interface AuthInstance {
  handler: (request: Request) => Promise<Response>;
  api: {
    getSession: (input: { headers: Headers }) => Promise<AuthSessionResult | null>;
    verifyApiKey: (input: { body: { key: string } }) => Promise<VerifyApiKeyResult>;
  };
}

export function createAuth(db: ServerDatabase, config: AuthConfig): AuthInstance {
  return betterAuth({
    appName: 'Detektive',
    baseURL: config.baseUrl,
    basePath: '/api/auth',
    secret: config.secret,
    trustedOrigins: config.trustedOrigins,
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: authSchema,
    }),
    emailAndPassword: {
      enabled: true,
    },
    databaseHooks: {
      user: {
        create: {
          after: async (createdUser) => {
            await ensurePersonalOrganization(db, createdUser.id);
          },
        },
      },
      session: {
        create: {
          before: async (pendingSession) => {
            const existingActive =
              'activeOrganizationId' in pendingSession &&
              typeof pendingSession.activeOrganizationId === 'string' &&
              pendingSession.activeOrganizationId.length > 0
                ? pendingSession.activeOrganizationId
                : null;
            if (existingActive) {
              return { data: pendingSession };
            }
            const org = await ensurePersonalOrganization(db, pendingSession.userId);
            return {
              data: {
                ...pendingSession,
                activeOrganizationId: org.id,
              },
            };
          },
        },
      },
    },
    ...(config.github
      ? {
          socialProviders: {
            github: {
              clientId: config.github.clientId,
              clientSecret: config.github.clientSecret,
            },
          },
        }
      : {}),
    plugins: [
      organization(),
      bearer(),
      apiKey({
        defaultPrefix: API_KEY_PREFIX,
        startingCharactersConfig: {
          shouldStore: true,
          charactersLength: 10,
        },
        enableMetadata: true,
        rateLimit: {
          enabled: true,
          timeWindow: 60_000,
          maxRequests: 600,
        },
      }),
    ],
  });
}
