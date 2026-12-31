import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  CreateReviewResponse,
  ProblemDetails,
  SCHEMA_VERSION,
  SuppressionLookupResponse,
} from '@detektive/schema';
import { computeFingerprint } from '@detektive/schema/node';
import { eq } from 'drizzle-orm';
import { githubInstallation, githubRepository, organization } from '../dist/db/schema.js';
import { createGitHubOidcVerifier, GITHUB_OIDC_ISSUER } from '../dist/github/oidc.js';
import { createTestServer, type TestServer } from './helpers.ts';

function generateRsaJwkPair(kid: string): {
  kid: string;
  privateKeyPem: string;
  jwk: Record<string, unknown>;
} {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    kid,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    jwk: { ...jwk, kid, use: 'sig', alg: 'RS256' },
  };
}

function signOidcJwt(
  privateKeyPem: string,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const headerB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sigB64 = signer.sign(privateKeyPem).toString('base64url');
  return `${signingInput}.${sigB64}`;
}

void describe('GitHub Actions OIDC authentication & repo isolation', () => {
  const key1 = generateRsaJwkPair('gh-oidc-key-1');
  const key2 = generateRsaJwkPair('gh-oidc-key-2');
  let activeJwks: Record<string, unknown>[] = [key1.jwk];
  let jwksFetchCount = 0;

  let server: TestServer;
  const orgId = randomUUID();
  const installationId = 42_000;
  const linkedRepoId = 5_100_000_001;
  const unlinkedRepoId = 5_100_000_999;

  const fixedNow = 1_800_000_000;

  before(async () => {
    const oidcVerifier = createGitHubOidcVerifier({
      expectedAudience: 'https://api.detektive.dev',
      jwksUrl: 'https://token.actions.githubusercontent.com/.well-known/jwks',
      minRefreshIntervalMs: 0,
      nowSeconds: () => fixedNow,
      fetchImpl: () => {
        jwksFetchCount += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ keys: activeJwks }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      },
    });

    server = await createTestServer({ oidcVerifier });

    await server.db.insert(organization).values({
      id: orgId,
      name: 'Acme Corp',
      slug: 'acme-oidc',
    });
    await server.db.insert(githubInstallation).values({
      id: randomUUID(),
      installationId,
      organizationId: orgId,
      accountLogin: 'acme-corp',
      accountType: 'Organization',
      repositorySelection: 'selected',
    });
    await server.db.insert(githubRepository).values({
      id: randomUUID(),
      githubRepoId: linkedRepoId,
      installationId,
      organizationId: orgId,
      fullName: 'acme-corp/payments',
      isPrivate: true,
      enabled: true,
    });
  });

  after(async () => {
    await server.close();
  });

  function mintValidToken(
    overrides: Record<string, unknown> = {},
    key = key1,
    headerOverrides: Record<string, unknown> = {},
  ): string {
    return signOidcJwt(
      key.privateKeyPem,
      { alg: 'RS256', typ: 'JWT', kid: key.kid, ...headerOverrides },
      {
        iss: GITHUB_OIDC_ISSUER,
        aud: 'https://api.detektive.dev',
        sub: 'repo:acme-corp/payments:pull_request',
        repository: 'acme-corp/payments',
        repository_id: String(linkedRepoId),
        repository_owner_id: '77777',
        sha: 'abc1234',
        ref: 'refs/pull/42/merge',
        event_name: 'pull_request',
        iat: fixedNow - 10,
        nbf: fixedNow - 10,
        exp: fixedNow + 300,
        ...overrides,
      },
    );
  }

  void it('authenticates a valid GitHub Actions OIDC JWT and resolves the tenant principal on /v1/me', async () => {
    const token = mintValidToken();
    const res = await server.app.request('/v1/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      kind: 'github-oidc',
      organizationId: orgId,
      installationId,
      githubRepoId: linkedRepoId,
      repository: 'acme-corp/payments',
      sha: 'abc1234',
      ref: 'refs/pull/42/merge',
      eventName: 'pull_request',
    });
  });

  void it('allows /v1/reviews and /v1/suppressions for the matching repo and blocks cross-repo access with 403', async () => {
    const token = mintValidToken();
    const fp = computeFingerprint({
      rule: 'security/sql-injection',
      path: 'src/db.ts',
      code: 'db.query(sql)',
    });

    const okReviewRes = await server.app.request('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        repo: 'acme-corp/payments',
        pr: 42,
        commit: 'abc1234',
        createdAt: '2026-12-31T00:00:00Z',
        findings: [],
        metrics: { posted: 0, suppressed: 0, budget: 10, confidenceFloor: 0.7 },
      }),
    });
    assert.equal(okReviewRes.status, 201);
    assert.deepEqual(CreateReviewResponse.parse(await okReviewRes.json()), {
      received: true,
      findings: 0,
    });

    const crossRepoReviewRes = await server.app.request('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        repo: 'rival-org/secrets',
        pr: 42,
        commit: 'abc1234',
        createdAt: '2026-12-31T00:00:00Z',
        findings: [],
        metrics: { posted: 0, suppressed: 0, budget: 10, confidenceFloor: 0.7 },
      }),
    });
    assert.equal(crossRepoReviewRes.status, 403);
    assert.equal(ProblemDetails.parse(await crossRepoReviewRes.json()).status, 403);

    const okLookupRes = await server.app.request('/v1/suppressions/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ repoId: 'acme-corp/payments', fingerprints: [fp] }),
    });
    assert.equal(okLookupRes.status, 200);
    assert.deepEqual(SuppressionLookupResponse.parse(await okLookupRes.json()), { suppressed: [] });

    const crossRepoLookupRes = await server.app.request('/v1/suppressions/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ repoId: 'rival-org/secrets', fingerprints: [fp] }),
    });
    assert.equal(crossRepoLookupRes.status, 403);
  });

  void it('rejects wrong audience, expired tokens, tampered payloads, and non-RS256 algorithms with 401', async () => {
    const wrongAud = mintValidToken({ aud: 'https://evil.example' });
    const expired = mintValidToken({ exp: fixedNow - 120 });
    const nonRs256 = mintValidToken({}, key1, { alg: 'none' });
    const validParts = mintValidToken().split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        iss: GITHUB_OIDC_ISSUER,
        aud: 'https://api.detektive.dev',
        repository: 'rival-org/secrets',
        repository_id: String(linkedRepoId),
        sub: 'repo:rival-org/secrets:pull_request',
        exp: fixedNow + 300,
      }),
    ).toString('base64url');
    const tampered = `${validParts[0] ?? ''}.${tamperedPayload}.${validParts[2] ?? ''}`;

    for (const badToken of [wrongAud, expired, nonRs256, tampered]) {
      const res = await server.app.request('/v1/me', {
        headers: { Authorization: `Bearer ${badToken}` },
      });
      assert.equal(res.status, 401);
      assert.ok(res.headers.get('content-type')?.startsWith('application/problem+json'));
    }
  });

  void it('rejects unlinked repositories and suspended installations with 403', async () => {
    const unlinkedToken = mintValidToken({
      repository: 'other/unlinked',
      repository_id: String(unlinkedRepoId),
    });
    const unlinkedRes = await server.app.request('/v1/me', {
      headers: { Authorization: `Bearer ${unlinkedToken}` },
    });
    assert.equal(unlinkedRes.status, 403);

    await server.db
      .update(githubInstallation)
      .set({ suspendedAt: new Date() })
      .where(eq(githubInstallation.installationId, installationId));
    try {
      const suspendedRes = await server.app.request('/v1/me', {
        headers: { Authorization: `Bearer ${mintValidToken()}` },
      });
      assert.equal(suspendedRes.status, 403);
    } finally {
      await server.db
        .update(githubInstallation)
        .set({ suspendedAt: null })
        .where(eq(githubInstallation.installationId, installationId));
    }
  });

  void it('refreshes JWKS automatically on key rotation (unknown kid)', async () => {
    const fetchesBefore = jwksFetchCount;
    activeJwks = [key1.jwk, key2.jwk];
    const rotatedToken = mintValidToken({}, key2);

    const res = await server.app.request('/v1/me', {
      headers: { Authorization: `Bearer ${rotatedToken}` },
    });
    assert.equal(res.status, 200);
    assert.ok(jwksFetchCount > fetchesBefore, 'expected JWKS refresh on unknown kid');
  });
});
