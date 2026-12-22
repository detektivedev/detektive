import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CreateReviewResponse,
  HealthResponse,
  ProblemDetails,
  SCHEMA_VERSION,
  SuppressionLookupResponse,
} from '@detektive/schema';
import { computeFingerprint } from '@detektive/schema/node';
import app, { getOpenApiDocument } from '../dist/app.js';

void describe('@detektive/server API contract', () => {
  void it('GET /health returns HealthResponse', async () => {
    const res = await app.request('/health');
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assert.deepEqual(HealthResponse.parse(body), { status: 'ok' });
  });

  void it('GET /openapi.json serves an OpenAPI 3.2.0 document with QUERY and ProblemDetails', async () => {
    const res = await app.request('/openapi.json');
    assert.equal(res.status, 200);
    const doc = (await res.json()) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
      components: { schemas: Record<string, unknown> };
    };
    assert.equal(doc.openapi, '3.2.0');
    assert.ok('/v1/reviews' in doc.paths);
    assert.ok('/v1/suppressions' in doc.paths);
    assert.ok('query' in (doc.paths['/v1/suppressions'] ?? {}));
    assert.ok('/v1/suppressions/lookup' in doc.paths);
    assert.ok('ProblemDetails' in doc.components.schemas);
    assert.deepEqual(doc, getOpenApiDocument());
  });

  void it('POST /v1/reviews accepts a valid ReviewResult and returns CreateReviewResponse', async () => {
    const res = await app.request('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
    const res = await app.request('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
    const res = await app.request('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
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
    const res = await app.request('/v1/suppressions', {
      method: 'QUERY',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoId: 'repo_1', fingerprints: [fp] }),
    });

    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assert.deepEqual(SuppressionLookupResponse.parse(body), { suppressed: [] });
  });

  void it('QUERY /v1/suppressions returns RFC 9457 ProblemDetails (422) on invalid payload', async () => {
    const res = await app.request('/v1/suppressions', {
      method: 'QUERY',
      headers: { 'Content-Type': 'application/json' },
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
    const res = await app.request('/v1/suppressions', {
      method: 'QUERY',
      headers: { 'Content-Type': 'text/plain' },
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
    const res = await app.request('/v1/suppressions/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoId: 'repo_1', fingerprints: [fp] }),
    });

    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assert.deepEqual(SuppressionLookupResponse.parse(body), { suppressed: [] });
  });

  void it('unknown routes return RFC 9457 ProblemDetails (404)', async () => {
    const res = await app.request('/v1/does-not-exist');
    assert.equal(res.status, 404);
    assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
    const problem = ProblemDetails.parse(await res.json());
    assert.equal(problem.status, 404);
    assert.equal(problem.instance, '/v1/does-not-exist');
  });
});
