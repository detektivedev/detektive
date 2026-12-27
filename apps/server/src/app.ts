import { OpenApiGeneratorV32 } from '@asteasolutions/zod-to-openapi';
import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import {
  CreateReviewResponse,
  type HealthResponse,
  ProblemDetails,
  ReviewResult,
  SuppressionLookupRequest,
  SuppressionLookupResponse,
} from '@detektive/schema';
import { HTTPException } from 'hono/http-exception';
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
    { name: 'Reviews', description: 'Pull request review ingestion and reporting.' },
    { name: 'Suppressions', description: 'Learned suppression lookup and management.' },
  ],
};

const app = new OpenAPIHono({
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
    'API bearer JWT (validated per RFC8725 best practices) for authenticating CLI/Action and dashboard requests.',
});

const problemContent = {
  [PROBLEM_CONTENT_TYPE]: {
    schema: ProblemDetails,
  },
};

const standardMutationErrors = {
  400: { description: 'Malformed request syntax.', content: problemContent },
  401: { description: 'Missing or invalid authentication credentials.', content: problemContent },
  403: {
    description: 'Authenticated principal lacks access to this resource.',
    content: problemContent,
  },
  415: {
    description: 'Unsupported media type; expected application/json.',
    content: problemContent,
  },
  422: { description: 'Request payload failed schema validation.', content: problemContent },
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

const createReviewRoute = createRoute({
  method: 'post',
  path: '/v1/reviews',
  operationId: 'createReview',
  tags: ['Reviews'],
  summary: 'Ingest a pull request review result',
  description:
    'Accepts a review result emitted by the Detektive CLI or GitHub Action, validated against the shared @detektive/schema contract.',
  security: [{ bearerAuth: [] }],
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
  security: [{ bearerAuth: [] }],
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
  security: [{ bearerAuth: [] }],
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

app.get('/', (c) => c.json({ name: 'detektive-server', status: 'ok' }));

// Operational liveness probe (unversioned, intentionally outside the versioned /v1/* OpenAPI spec).
app.get('/health', (c) => {
  const body: HealthResponse = { status: 'ok' };
  return c.json(body, 200);
});

app.openapi(createReviewRoute, (c) => {
  const review = c.req.valid('json');
  // TODO: enforce bearer auth and persist review + findings to Postgres via Drizzle.
  return c.json({ received: true as const, findings: review.findings.length }, 201);
});

app.openapi(querySuppressionsRoute, (c) => {
  // TODO: enforce bearer auth and query stored suppressions for `c.req.valid('json').fingerprints`.
  const body: SuppressionLookupResponse = { suppressed: [] };
  return c.json(body, 200);
});

app.openapi(lookupSuppressionsRoute, (c) => {
  // TODO: enforce bearer auth and query stored suppressions for `c.req.valid('json').fingerprints`.
  const body: SuppressionLookupResponse = { suppressed: [] };
  return c.json(body, 200);
});

app.get('/openapi.json', (c) => c.json(getOpenApiDocument()));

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

export function getOpenApiDocument(): ReturnType<OpenApiGeneratorV32['generateDocument']> {
  return new OpenApiGeneratorV32(app.openAPIRegistry.definitions).generateDocument(openApiConfig);
}

export default app;
