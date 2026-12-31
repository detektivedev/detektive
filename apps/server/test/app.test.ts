import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  CreateReviewResponse,
  HealthResponse,
  ProblemDetails,
  SCHEMA_VERSION,
  SuppressionLookupResponse,
} from '@detektive/schema';
import { computeFingerprint } from '@detektive/schema/node';
import { getOpenApiDocument } from '../dist/app.js';
import { createTestServer, extractCookieHeader, type TestServer } from './helpers.ts';

void describe('@detektive/server API & Better Auth contract', () => {
  let server: TestServer;
  let sessionCookie = '';
  let userId = '';

  before(async () => {
    server = await createTestServer();

    const signupRes = await server.app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Ada Lovelace',
        email: 'ada@detektive.dev',
        password: 'correct-horse-battery-staple',
      }),
    });
    assert.equal(signupRes.status, 200);
    const signupBody = (await signupRes.json()) as { user: { id: string } };
    userId = signupBody.user.id;
    sessionCookie = extractCookieHeader(signupRes);
    assert.ok(sessionCookie.length > 0, 'expected session cookie on sign-up');
  });

  after(async () => {
    await server.close();
  });

  void it('GET /health returns HealthResponse without authentication', async () => {
    const res = await server.app.request('/health');
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assert.deepEqual(HealthResponse.parse(body), { status: 'ok' });
  });

  void it('GET /api/auth/providers advertises configured auth methods', async () => {
    const res = await server.app.request('/api/auth/providers');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { emailAndPassword: true, github: false });

    const withGithub = await createTestServer({ github: true });
    try {
      const ghRes = await withGithub.app.request('/api/auth/providers');
      assert.equal(ghRes.status, 200);
      assert.deepEqual(await ghRes.json(), { emailAndPassword: true, github: true });
    } finally {
      await withGithub.close();
    }
  });

  void it('GET /openapi.json serves an OpenAPI 3.2.0 document with /v1/me, QUERY, and ProblemDetails', async () => {
    const res = await server.app.request('/openapi.json');
    assert.equal(res.status, 200);
    const doc = (await res.json()) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
      components: { schemas: Record<string, unknown> };
    };
    assert.equal(doc.openapi, '3.2.0');
    assert.ok('/v1/me' in doc.paths);
    assert.ok('/v1/reviews' in doc.paths);
    assert.ok('/v1/suppressions' in doc.paths);
    assert.ok('query' in (doc.paths['/v1/suppressions'] ?? {}));
    assert.ok('/v1/suppressions/lookup' in doc.paths);
    assert.ok('ProblemDetails' in doc.components.schemas);
    assert.ok('PrincipalResponse' in doc.components.schemas);
    assert.deepEqual(doc, getOpenApiDocument());
  });

  void it('rejects unauthenticated requests to /v1/* with RFC 9457 ProblemDetails (401)', async () => {
    for (const [method, path] of [
      ['GET', '/v1/me'],
      ['POST', '/v1/reviews'],
      ['QUERY', '/v1/suppressions'],
      ['POST', '/v1/suppressions/lookup'],
    ] as const) {
      const res = await server.app.request(path, {
        method,
        headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
        body: method === 'GET' ? null : '{}',
      });
      assert.equal(res.status, 401, `expected 401 for ${method} ${path}`);
      assert.ok(res.headers.get('www-authenticate')?.includes('Bearer'));
      assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
      const problem = ProblemDetails.parse(await res.json());
      assert.equal(problem.status, 401);
      assert.equal(problem.instance, path);
    }
  });

  void it('GET /v1/me returns the authenticated session principal with auto-provisioned Personal workspace', async () => {
    const res = await server.app.request('/v1/me', {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      kind: string;
      userId: string;
      email: string;
      name: string;
      activeOrganizationId: string | null;
    };
    assert.equal(body.kind, 'session');
    assert.equal(body.userId, userId);
    assert.equal(body.email, 'ada@detektive.dev');
    assert.equal(body.name, 'Ada Lovelace');
    assert.ok(body.activeOrganizationId, 'expected auto-provisioned Personal workspace ID');
  });

  void it('supports creating an organization and setting activeOrganizationId on the session', async () => {
    const createOrgRes = await server.app.request('/api/auth/organization/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:4200',
        Cookie: sessionCookie,
      },
      body: JSON.stringify({ name: 'Detektive Core', slug: 'detektive-core' }),
    });
    assert.equal(createOrgRes.status, 200);
    const org = (await createOrgRes.json()) as { id: string; slug: string };
    assert.equal(org.slug, 'detektive-core');

    const setActiveRes = await server.app.request('/api/auth/organization/set-active', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:4200',
        Cookie: sessionCookie,
      },
      body: JSON.stringify({ organizationId: org.id }),
    });
    assert.equal(setActiveRes.status, 200);

    const meRes = await server.app.request('/v1/me', {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(meRes.status, 200);
    const me = (await meRes.json()) as { activeOrganizationId: string | null };
    assert.equal(me.activeOrganizationId, org.id);
  });

  void it('supports API keys via Authorization: Bearer and X-API-Key, and rejects revoked keys', async () => {
    const createKeyRes = await server.app.request('/api/auth/api-key/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:4200',
        Cookie: sessionCookie,
      },
      body: JSON.stringify({ name: 'GitHub Actions CI' }),
    });
    assert.equal(createKeyRes.status, 200);
    const created = (await createKeyRes.json()) as { id: string; key: string; name: string | null };
    assert.ok(created.key.startsWith('dtk_'), 'expected API key to use dtk_ prefix');

    const bearerMeRes = await server.app.request('/v1/me', {
      headers: { Authorization: `Bearer ${created.key}` },
    });
    assert.equal(bearerMeRes.status, 200);
    assert.deepEqual(await bearerMeRes.json(), {
      kind: 'api-key',
      keyId: created.id,
      name: 'GitHub Actions CI',
      referenceId: userId,
      configId: 'default',
    });

    const headerMeRes = await server.app.request('/v1/me', {
      headers: { 'X-API-Key': created.key },
    });
    assert.equal(headerMeRes.status, 200);

    const deleteKeyRes = await server.app.request('/api/auth/api-key/delete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:4200',
        Cookie: sessionCookie,
      },
      body: JSON.stringify({ keyId: created.id }),
    });
    assert.equal(deleteKeyRes.status, 200);

    const revokedRes = await server.app.request('/v1/me', {
      headers: { Authorization: `Bearer ${created.key}` },
    });
    assert.equal(revokedRes.status, 401);
  });

  void it('rejects invalid Bearer tokens and invalid X-API-Key values with 401 ProblemDetails', async () => {
    const invalidHeaderSets: Record<string, string>[] = [
      { Authorization: 'Bearer dtk_invalid_key_value' },
      { Authorization: 'Bearer not-a-real-session-token' },
      { 'X-API-Key': 'dtk_invalid_key_value' },
    ];
    for (const headers of invalidHeaderSets) {
      const res = await server.app.request('/v1/me', { headers });
      assert.equal(res.status, 401);
      assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
      const problem = ProblemDetails.parse(await res.json());
      assert.equal(problem.status, 401);
    }
  });

  void it('POST /v1/reviews accepts a valid ReviewResult when authenticated', async () => {
    const res = await server.app.request('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        repo: 'detektive/detektive',
        pr: 7,
        commit: 'abc1234',
        createdAt: '2026-12-22T00:00:00Z',
        findings: [],
        metrics: {
          posted: 0,
          suppressed: 0,
          budget: 10,
          confidenceFloor: 0.7,
        },
      }),
    });

    assert.equal(res.status, 201);
    const body: unknown = await res.json();
    assert.deepEqual(CreateReviewResponse.parse(body), { received: true, findings: 0 });
  });

  void it('POST /v1/reviews returns RFC 9457 ProblemDetails (422) on validation error', async () => {
    const res = await server.app.request('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ repo: 'not-a-slug', pr: -1 }),
    });

    assert.equal(res.status, 422);
    assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
    const problem = ProblemDetails.parse(await res.json());
    assert.equal(problem.status, 422);
    assert.equal(problem.instance, '/v1/reviews');
    assert.ok(problem.errors && problem.errors.length > 0);
  });

  void it('POST /v1/reviews returns RFC 9457 ProblemDetails (415) on non-JSON Content-Type', async () => {
    const res = await server.app.request('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Cookie: sessionCookie },
      body: 'hello',
    });

    assert.equal(res.status, 415);
    assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
    const problem = ProblemDetails.parse(await res.json());
    assert.equal(problem.status, 415);
  });

  void it('QUERY /v1/suppressions validates fingerprints and returns SuppressionLookupResponse', async () => {
    const fp = computeFingerprint({
      rule: 'security/sql-injection',
      path: 'src/db.ts',
      code: 'db.query(sql)',
    });
    const res = await server.app.request('/v1/suppressions', {
      method: 'QUERY',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ repoId: 'repo_1', fingerprints: [fp] }),
    });

    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assert.deepEqual(SuppressionLookupResponse.parse(body), { suppressed: [] });
  });

  void it('QUERY /v1/suppressions returns RFC 9457 ProblemDetails (422) on invalid payload', async () => {
    const res = await server.app.request('/v1/suppressions', {
      method: 'QUERY',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ repoId: 'repo_1', fingerprints: ['not-a-valid-fingerprint'] }),
    });

    assert.equal(res.status, 422);
    assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
    const problem = ProblemDetails.parse(await res.json());
    assert.equal(problem.status, 422);
    assert.equal(problem.instance, '/v1/suppressions');
    assert.ok(problem.errors && problem.errors.length > 0);
  });

  void it('QUERY /v1/suppressions returns RFC 9457 ProblemDetails (415) on non-JSON Content-Type', async () => {
    const res = await server.app.request('/v1/suppressions', {
      method: 'QUERY',
      headers: { 'Content-Type': 'text/plain', Cookie: sessionCookie },
      body: 'hello',
    });

    assert.equal(res.status, 415);
    assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
    const problem = ProblemDetails.parse(await res.json());
    assert.equal(problem.status, 415);
  });

  void it('POST /v1/suppressions/lookup validates fingerprints and returns SuppressionLookupResponse', async () => {
    const fp = computeFingerprint({
      rule: 'security/sql-injection',
      path: 'src/db.ts',
      code: 'db.query(sql)',
    });
    const res = await server.app.request('/v1/suppressions/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ repoId: 'repo_1', fingerprints: [fp] }),
    });

    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assert.deepEqual(SuppressionLookupResponse.parse(body), { suppressed: [] });
  });

  void it('invalidates the session on sign-out and allows re-signing in', async () => {
    const signOutRes = await server.app.request('/api/auth/sign-out', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:4200',
        Cookie: sessionCookie,
      },
      body: '{}',
    });
    assert.equal(signOutRes.status, 200);

    const afterSignOut = await server.app.request('/v1/me', {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(afterSignOut.status, 401);

    const signInRes = await server.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ada@detektive.dev',
        password: 'correct-horse-battery-staple',
      }),
    });
    assert.equal(signInRes.status, 200);
    sessionCookie = extractCookieHeader(signInRes);
    const meRes = await server.app.request('/v1/me', {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(meRes.status, 200);
  });

  void it('unknown routes return RFC 9457 ProblemDetails (404)', async () => {
    const res = await server.app.request('/v1/does-not-exist', {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(res.status, 404);
    assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
    const problem = ProblemDetails.parse(await res.json());
    assert.equal(problem.status, 404);
    assert.equal(problem.instance, '/v1/does-not-exist');
  });
});
