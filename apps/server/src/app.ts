import { OpenApiGeneratorV32 } from '@asteasolutions/zod-to-openapi';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  CreateReviewResponse,
  type HealthResponse,
  ProblemDetails,
  ReviewResult,
  SuppressionLookupRequest,
  SuppressionLookupResponse,
} from '@detektive/schema';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { AuthCapabilities, AuthInstance } from './auth.js';
import type { GitHubAppConfig } from './config.js';
import type { ServerDatabase } from './db/index.js';
import type { FetchLike } from './github/app-client.js';
import type { GitHubOidcVerifier } from './github/oidc.js';
import { registerGitHubRoutes } from './github/routes.js';
import { handleGitHubWebhook, type PullRequestWebhookDispatch } from './github/webhooks.js';
import { type AppEnv, type Principal, requireAuth } from './middleware/auth.js';
import { formatZodErrors, PROBLEM_CONTENT_TYPE, problemResponse } from './problem.js';

export const openApiConfig = {
  openapi: '3.2.0',
  info: {
    title: 'Detektive API',
    version: '0.1.0',
    description:
      'Backend API for Detektive — the open, high-signal AI code reviewer. Ingests pull request review results and serves learned suppression lookups.',
    contact: {
      name: 'Detektive',
      url: 'https://github.com/detektivedev/detektive',
    },
    license: {
      name: 'Apache-2.0',
      url: 'https://www.apache.org/licenses/LICENSE-2.0',
    },
  },
  servers: [
    {
      url: 'https://api.detektive.dev',
      description: 'Production API',
      'x-internal': false,
    },
  ],
  tags: [
    { name: 'Auth', description: 'Authenticated principal inspection.' },
    { name: 'GitHub', description: 'Tenant-scoped GitHub App installation management.' },
    { name: 'Reviews', description: 'Pull request review ingestion and reporting.' },
    { name: 'Suppressions', description: 'Learned suppression lookup and management.' },
  ],
};

export interface CreateAppOptions {
  auth?: AuthInstance;
  db?: ServerDatabase;
  githubApp?: GitHubAppConfig;
  githubFetch?: FetchLike;
  oidcVerifier?: GitHubOidcVerifier;
  onPullRequestEvent?: (event: PullRequestWebhookDispatch) => void | Promise<void>;
  trustedOrigins?: string[];
  capabilities?: AuthCapabilities;
}

const MAX_SAFE_ID = 9_007_199_254_740_991;

const problemContent = {
  [PROBLEM_CONTENT_TYPE]: {
    schema: ProblemDetails,
  },
};

const PrincipalResponse = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('session'),
      userId: z.string().min(1).max(128),
      email: z.string().min(1).max(320),
      name: z.string().min(1).max(200),
      activeOrganizationId: z.string().min(1).max(128).nullable(),
    }),
    z.object({
      kind: z.literal('api-key'),
      keyId: z.string().min(1).max(128),
      name: z.string().max(200).nullable(),
      referenceId: z.string().min(1).max(128),
      configId: z.string().min(1).max(128),
    }),
    z.object({
      kind: z.literal('github-oidc'),
      organizationId: z.string().min(1).max(128),
      installationId: z.number().int().min(1).max(MAX_SAFE_ID).openapi({ format: 'int64' }),
      githubRepoId: z.number().int().min(1).max(MAX_SAFE_ID).openapi({ format: 'int64' }),
      repository: z.string().min(1).max(255),
      sha: z.string().max(128),
      ref: z.string().max(255),
      eventName: z.string().max(64),
    }),
  ])
  .openapi('PrincipalResponse');

const standardAuthErrors = {
  400: { description: 'Malformed request syntax.', content: problemContent },
  401: { description: 'Missing or invalid authentication credentials.', content: problemContent },
  403: {
    description: 'Authenticated principal lacks access to this resource.',
    content: problemContent,
  },
  429: {
    description: 'Rate limit exceeded.',
    headers: {
      'Retry-After': {
        description: 'Seconds to wait before retrying the request.',
        schema: { type: 'integer', format: 'int32', minimum: 1, maximum: 86400 },
      },
    },
    content: problemContent,
  },
  500: { description: 'Unexpected internal server error.', content: problemContent },
} as const;

const standardMutationErrors = {
  ...standardAuthErrors,
  415: {
    description: 'Unsupported media type; expected application/json.',
    content: problemContent,
  },
  422: { description: 'Request payload failed schema validation.', content: problemContent },
} as const;

const v1Security: Record<string, string[]>[] = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

const getMeRoute = createRoute({
  method: 'get',
  path: '/v1/me',
  operationId: 'getCurrentPrincipal',
  tags: ['Auth'],
  summary: 'Return the authenticated principal',
  description:
    'Returns identity metadata for the caller authenticated via browser session cookie, Bearer token, or X-API-Key.',
  security: v1Security,
  responses: {
    200: {
      description: 'Authenticated principal details.',
      content: {
        'application/json': {
          schema: PrincipalResponse,
        },
      },
    },
    ...standardAuthErrors,
  },
});

const createReviewRoute = createRoute({
  method: 'post',
  path: '/v1/reviews',
  operationId: 'createReview',
  tags: ['Reviews'],
  summary: 'Ingest a pull request review result',
  description:
    'Accepts a review result emitted by the Detektive CLI or GitHub Action, validated against the shared @detektive/schema contract.',
  security: v1Security,
  request: {
    body: {
      required: true,
      description: 'Complete Detektive review result payload.',
      content: {
        'application/json': {
          schema: ReviewResult,
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Review result accepted.',
      content: {
        'application/json': {
          schema: CreateReviewResponse,
        },
      },
    },
    ...standardMutationErrors,
  },
});

const querySuppressionsRoute = createRoute({
  method: 'query',
  path: '/v1/suppressions',
  operationId: 'querySuppressions',
  tags: ['Suppressions'],
  summary: 'Query suppressed finding fingerprints',
  description:
    'Safe, idempotent HTTP QUERY endpoint that checks a batch of candidate finding fingerprints against learned suppressions for a repository before posting PR comments.',
  security: v1Security,
  request: {
    body: {
      required: true,
      description: 'Repository identifier and candidate finding fingerprints to check.',
      content: {
        'application/json': {
          schema: SuppressionLookupRequest,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Subset of requested fingerprints currently suppressed.',
      content: {
        'application/json': {
          schema: SuppressionLookupResponse,
        },
      },
    },
    ...standardMutationErrors,
  },
});

const lookupSuppressionsRoute = createRoute({
  method: 'post',
  path: '/v1/suppressions/lookup',
  operationId: 'lookupSuppressions',
  tags: ['Suppressions'],
  summary: 'Batch-check suppressed finding fingerprints (POST fallback)',
  description:
    'POST fallback for clients or proxies that do not yet support HTTP QUERY /v1/suppressions. Checks a batch of candidate finding fingerprints against learned suppressions for a repository.',
  security: v1Security,
  request: {
    body: {
      required: true,
      description: 'Repository identifier and candidate finding fingerprints to check.',
      content: {
        'application/json': {
          schema: SuppressionLookupRequest,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Subset of requested fingerprints currently suppressed.',
      content: {
        'application/json': {
          schema: SuppressionLookupResponse,
        },
      },
    },
    ...standardMutationErrors,
  },
});

export function createApp(options: CreateAppOptions = {}): OpenAPIHono<AppEnv> {
  const trustedOrigins = options.trustedOrigins ?? ['http://localhost:4200'];
  const capabilities: AuthCapabilities = options.capabilities ?? {
    emailAndPassword: true,
    github: false,
  };

  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return problemResponse(c, {
          status: 422,
          slug: 'validation-error',
          title: 'Validation Failed',
          detail: `Invalid request ${result.target}.`,
          errors: formatZodErrors(result.error),
        });
      }
      return undefined;
    },
  });

  app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description:
      'Detektive API key (dtk_...), Better Auth session bearer token, or GitHub Actions OIDC JWT (RS256, validated per RFC8725 best practices with aud=BETTER_AUTH_URL).',
  });

  app.openAPIRegistry.registerComponent('securitySchemes', 'apiKeyAuth', {
    type: 'apiKey',
    in: 'header',
    name: 'X-API-Key',
    description: 'Detektive API key (dtk_...) for CLI and CI/GitHub Actions requests.',
  });

  const corsMiddleware = cors({
    origin: (origin) => (trustedOrigins.includes(origin) ? origin : ''),
    credentials: true,
    allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'QUERY', 'OPTIONS'],
    exposeHeaders: ['Content-Length'],
    maxAge: 600,
  });

  app.use('/api/auth/*', corsMiddleware);
  app.use('/v1/*', corsMiddleware);

  app.get('/', (c) => c.json({ name: 'detektive-server', status: 'ok' }));

  // Operational liveness probe (unversioned, intentionally outside the versioned /v1/* OpenAPI spec).
  app.get('/health', (c) => {
    const body: HealthResponse = { status: 'ok' };
    return c.json(body, 200);
  });

  // Public auth provider discovery for the web login screen.
  app.get('/api/auth/providers', (c) => c.json(capabilities, 200));

  // Verified GitHub App webhook receiver (HMAC-SHA256 + replay protection, outside /v1/* user API).
  app.post('/webhooks/github', (c) =>
    handleGitHubWebhook(c, {
      ...(options.db ? { db: options.db } : {}),
      ...(options.githubApp ? { githubApp: options.githubApp } : {}),
      ...(options.onPullRequestEvent ? { onPullRequestEvent: options.onPullRequestEvent } : {}),
    }),
  );

  // Better Auth endpoints (sessions, email/password, social OAuth, organizations, API keys).
  app.on(['GET', 'POST'], '/api/auth/*', (c) => {
    if (!options.auth) {
      return problemResponse(c, {
        status: 503,
        slug: 'auth-unavailable',
        title: 'Authentication Unavailable',
        detail: 'Authentication backend is not configured for this server instance.',
      });
    }
    return options.auth.handler(c.req.raw);
  });

  // Protect all versioned API endpoints with unified session / OIDC / bearer / API key auth.
  app.use(
    '/v1/*',
    requireAuth({
      ...(options.auth ? { auth: options.auth } : {}),
      ...(options.db ? { db: options.db } : {}),
      ...(options.oidcVerifier ? { oidcVerifier: options.oidcVerifier } : {}),
    }),
  );

  function matchesOidcRepository(principal: Principal, targetRepoOrId: string): boolean {
    if (principal.kind !== 'github-oidc') {
      return true;
    }
    const normalized = targetRepoOrId.trim().toLowerCase();
    return (
      normalized === principal.repository.toLowerCase() ||
      normalized === String(principal.githubRepoId)
    );
  }

  app.openapi(getMeRoute, (c) => {
    const principal = c.get('principal');
    if (principal.kind === 'session') {
      return c.json(
        {
          kind: 'session' as const,
          userId: principal.userId,
          email: principal.email,
          name: principal.name,
          activeOrganizationId: principal.activeOrganizationId,
        },
        200,
      );
    }
    if (principal.kind === 'github-oidc') {
      return c.json(
        {
          kind: 'github-oidc' as const,
          organizationId: principal.organizationId,
          installationId: principal.installationId,
          githubRepoId: principal.githubRepoId,
          repository: principal.repository,
          sha: principal.sha,
          ref: principal.ref,
          eventName: principal.eventName,
        },
        200,
      );
    }
    return c.json(
      {
        kind: 'api-key' as const,
        keyId: principal.keyId,
        name: principal.name,
        referenceId: principal.referenceId,
        configId: principal.configId,
      },
      200,
    );
  });

  app.openapi(createReviewRoute, (c) => {
    const review = c.req.valid('json');
    const principal = c.get('principal');
    if (!matchesOidcRepository(principal, review.repo)) {
      throw new HTTPException(403, {
        message:
          'GitHub Actions OIDC token is only authorized to ingest reviews for its own repository.',
      });
    }
    // TODO: persist review + findings to Postgres via Drizzle scoped to the authenticated principal/org.
    return c.json({ received: true as const, findings: review.findings.length }, 201);
  });

  app.openapi(querySuppressionsRoute, (c) => {
    const request = c.req.valid('json');
    const principal = c.get('principal');
    if (!matchesOidcRepository(principal, request.repoId)) {
      throw new HTTPException(403, {
        message:
          'GitHub Actions OIDC token is only authorized to query suppressions for its own repository.',
      });
    }
    // TODO: query stored suppressions for `request.fingerprints`.
    const body: SuppressionLookupResponse = { suppressed: [] };
    return c.json(body, 200);
  });

  app.openapi(lookupSuppressionsRoute, (c) => {
    const request = c.req.valid('json');
    const principal = c.get('principal');
    if (!matchesOidcRepository(principal, request.repoId)) {
      throw new HTTPException(403, {
        message:
          'GitHub Actions OIDC token is only authorized to query suppressions for its own repository.',
      });
    }
    // TODO: query stored suppressions for `request.fingerprints`.
    const body: SuppressionLookupResponse = { suppressed: [] };
    return c.json(body, 200);
  });

  registerGitHubRoutes(app, {
    ...(options.db ? { db: options.db } : {}),
    ...(options.githubApp ? { githubApp: options.githubApp } : {}),
    ...(options.githubFetch ? { fetchImpl: options.githubFetch } : {}),
  });

  app.get('/openapi.json', (c) => c.json(getOpenApiDocument(app)));

  app.notFound((c) =>
    problemResponse(c, {
      status: 404,
      slug: 'not-found',
      title: 'Not Found',
      detail: `No route matches ${c.req.method} ${new URL(c.req.url).pathname}.`,
    }),
  );

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      const status = err.status >= 400 && err.status <= 599 ? err.status : 500;
      const slugMap = new Map<number, { slug: string; title: string }>([
        [400, { slug: 'bad-request', title: 'Bad Request' }],
        [401, { slug: 'unauthorized', title: 'Unauthorized' }],
        [403, { slug: 'forbidden', title: 'Forbidden' }],
        [404, { slug: 'not-found', title: 'Not Found' }],
        [415, { slug: 'unsupported-media-type', title: 'Unsupported Media Type' }],
        [422, { slug: 'validation-error', title: 'Validation Failed' }],
        [429, { slug: 'rate-limited', title: 'Too Many Requests' }],
      ]);
      const meta = slugMap.get(status) ?? { slug: 'http-error', title: 'HTTP Error' };
      return problemResponse(c, {
        status,
        slug: meta.slug,
        title: meta.title,
        detail: err.message || meta.title,
      });
    }

    return problemResponse(c, {
      status: 500,
      slug: 'internal-error',
      title: 'Internal Server Error',
      detail: 'An unexpected error occurred.',
    });
  });

  return app;
}

const defaultApp = createApp();

export function getOpenApiDocument(
  instance: OpenAPIHono<AppEnv> = defaultApp,
): ReturnType<OpenApiGeneratorV32['generateDocument']> {
  return new OpenApiGeneratorV32(instance.openAPIRegistry.definitions).generateDocument(
    openApiConfig,
  );
}

export default defaultApp;
