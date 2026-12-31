import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { ProblemDetails } from '@detektive/schema';
import { account } from '../dist/db/schema.js';
import {
  createAppJwt,
  mintScopedInstallationToken,
  revokeInstallationToken,
  verifyWebhookSignature,
} from '../dist/github/app-client.js';
import type { PullRequestWebhookDispatch } from '../dist/github/webhooks.js';
import { createTestServer, extractCookieHeader, type TestServer } from './helpers.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const WEBHOOK_SECRET = 'whsec_test_secret_minimum_32_bytes_value';

function signWebhook(rawBody: string, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

async function signUpAndCreateOrg(
  server: TestServer,
  input: { name: string; email: string; orgName: string; orgSlug: string },
): Promise<{ userId: string; cookie: string; organizationId: string }> {
  const signupRes = await server.app.request('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: input.name,
      email: input.email,
      password: 'correct-horse-battery-staple',
    }),
  });
  assert.equal(signupRes.status, 200);
  const signupBody = (await signupRes.json()) as { user: { id: string } };
  const cookie = extractCookieHeader(signupRes);

  const createOrgRes = await server.app.request('/api/auth/organization/create', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:4200',
      Cookie: cookie,
    },
    body: JSON.stringify({ name: input.orgName, slug: input.orgSlug }),
  });
  assert.equal(createOrgRes.status, 200);
  const org = (await createOrgRes.json()) as { id: string };

  const setActiveRes = await server.app.request('/api/auth/organization/set-active', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:4200',
      Cookie: cookie,
    },
    body: JSON.stringify({ organizationId: org.id }),
  });
  assert.equal(setActiveRes.status, 200);

  return { userId: signupBody.user.id, cookie, organizationId: org.id };
}

void describe('GitHub App crypto & single-repo token scoping', () => {
  void it('signs a valid RS256 GitHub App JWT and verifies HMAC-SHA256 webhook signatures', () => {
    const jwt = createAppJwt('12345', privateKey, 1_700_000_000);
    const [headerB64, payloadB64, sigB64] = jwt.split('.');
    assert.ok(headerB64 && payloadB64 && sigB64);

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    assert.equal(verifier.verify(publicKey, Buffer.from(sigB64, 'base64url')), true);

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      iss: string;
      iat: number;
      exp: number;
    };
    assert.equal(payload.iss, '12345');
    assert.equal(payload.exp - payload.iat, 600);

    const rawBody = '{"zen":"Quiet until it counts."}';
    const validSig = signWebhook(rawBody);
    assert.equal(verifyWebhookSignature(rawBody, validSig, WEBHOOK_SECRET), true);
    assert.equal(verifyWebhookSignature(`${rawBody} `, validSig, WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, 'sha256=deadbeef', WEBHOOK_SECRET), false);
    assert.equal(verifyWebhookSignature(rawBody, undefined, WEBHOOK_SECRET), false);
  });

  void it('refuses to mint an unscoped org-wide token and scopes valid tokens to explicit repository_ids', async () => {
    const config = {
      appId: '12345',
      slug: 'detektive-dev',
      privateKey,
      webhookSecret: WEBHOOK_SECRET,
      apiUrl: 'https://api.github.com',
    };

    await assert.rejects(
      () =>
        mintScopedInstallationToken({
          config,
          installationId: 777,
          repositoryIds: [],
        }),
      /Refusing to mint unscoped installation token/,
    );

    let capturedBody: unknown = null;
    let revoked = false;
    const mockFetch: typeof fetch = (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/app/installations/777/access_tokens')) {
        capturedBody = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              token: 'ghs_scoped_token',
              expires_at: '2026-12-31T01:00:00Z',
              permissions: { contents: 'read', pull_requests: 'write' },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/installation/token') && init?.method === 'DELETE') {
        revoked = true;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response('Not Found', { status: 404 }));
    };

    const minted = await mintScopedInstallationToken({
      config,
      installationId: 777,
      repositoryIds: [900_000_001],
      fetchImpl: mockFetch,
    });
    assert.equal(minted.token, 'ghs_scoped_token');
    assert.deepEqual(capturedBody, {
      repository_ids: [900_000_001],
      permissions: { contents: 'read', pull_requests: 'write' },
    });

    await revokeInstallationToken({
      apiUrl: config.apiUrl,
      token: minted.token,
      fetchImpl: mockFetch,
    });
    assert.equal(revoked, true);
  });
});

void describe('GitHub App tenant isolation, installation verification, and webhooks', () => {
  let server: TestServer;
  const dispatchedPrs: PullRequestWebhookDispatch[] = [];
  const githubApiCalls: { url: string; method: string; auth: string | null; body: unknown }[] = [];

  const mockGitHubFetch: typeof fetch = (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization');
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
    githubApiCalls.push({ url, method, auth, body });

    if (url.includes('/user/installations')) {
      if (auth === 'Bearer gho_user_a_token' || auth === 'Bearer gho_user_b_token') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              installations: [
                {
                  id: 777,
                  repository_selection: 'selected',
                  account: { login: 'acme-corp', type: 'Organization' },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ installations: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }

    if (url.endsWith('/app/installations/777/access_tokens')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: 'ghs_metadata_only_token',
            expires_at: '2026-12-31T01:00:00Z',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }

    if (url.includes('/installation/repositories')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            repositories: [{ id: 5_000_000_001, full_name: 'acme-corp/payments', private: true }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }

    if (url.endsWith('/installation/token') && method === 'DELETE') {
      return Promise.resolve(new Response(null, { status: 204 }));
    }

    return Promise.resolve(new Response('Not Found', { status: 404 }));
  };

  let tenantA: { userId: string; cookie: string; organizationId: string };
  let tenantB: { userId: string; cookie: string; organizationId: string };

  before(async () => {
    server = await createTestServer({
      github: true,
      githubApp: {
        appId: '12345',
        slug: 'detektive-dev',
        privateKey,
        webhookSecret: WEBHOOK_SECRET,
        apiUrl: 'https://api.github.com',
      },
      githubFetch: mockGitHubFetch,
      onPullRequestEvent: (event) => {
        dispatchedPrs.push(event);
      },
    });

    tenantA = await signUpAndCreateOrg(server, {
      name: 'Alice Admin',
      email: 'alice@acme.test',
      orgName: 'Acme Corp',
      orgSlug: 'acme-corp',
    });
    tenantB = await signUpAndCreateOrg(server, {
      name: 'Bob Other',
      email: 'bob@rival.test',
      orgName: 'Rival Org',
      orgSlug: 'rival-org',
    });
  });

  after(async () => {
    await server.close();
  });

  void it('blocks linking an installation without verified GitHub OAuth ownership', async () => {
    const noGithubRes = await server.app.request('/v1/github/installations/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: tenantA.cookie },
      body: JSON.stringify({ installationId: 777 }),
    });
    assert.equal(noGithubRes.status, 403);
    const problem = ProblemDetails.parse(await noGithubRes.json());
    assert.equal(problem.status, 403);

    // Give Alice a GitHub OAuth account that does NOT own installation 999.
    await server.db.insert(account).values({
      id: randomUUID(),
      accountId: 'gh_alice',
      providerId: 'github',
      userId: tenantA.userId,
      accessToken: 'gho_user_a_token',
    });

    const unownedRes = await server.app.request('/v1/github/installations/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: tenantA.cookie },
      body: JSON.stringify({ installationId: 999 }),
    });
    assert.equal(unownedRes.status, 403);
  });

  void it('links verified installation to Tenant A, revokes metadata token, and isolates Tenant B', async () => {
    githubApiCalls.length = 0;

    const linkRes = await server.app.request('/v1/github/installations/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: tenantA.cookie },
      body: JSON.stringify({ installationId: 777 }),
    });
    assert.equal(linkRes.status, 200);
    const linked = (await linkRes.json()) as {
      installationId: number;
      accountLogin: string;
      repositories: { githubRepoId: number; fullName: string }[];
    };
    assert.equal(linked.installationId, 777);
    assert.equal(linked.accountLogin, 'acme-corp');
    assert.equal(linked.repositories.length, 1);
    assert.equal(linked.repositories[0]?.fullName, 'acme-corp/payments');

    // Verify metadata-only token was requested AND revoked immediately afterwards.
    const tokenMint = githubApiCalls.find((c) => c.url.endsWith('/access_tokens'));
    assert.deepEqual(tokenMint?.body, { permissions: { metadata: 'read' } });
    const tokenRevoke = githubApiCalls.find(
      (c) => c.url.endsWith('/installation/token') && c.method === 'DELETE',
    );
    assert.ok(tokenRevoke, 'expected metadata-only token to be revoked immediately');

    // Tenant B cannot see Tenant A's installation.
    const listBRes = await server.app.request('/v1/github/installations', {
      headers: { Cookie: tenantB.cookie },
    });
    assert.equal(listBRes.status, 200);
    const listB = (await listBRes.json()) as { installations: unknown[] };
    assert.equal(listB.installations.length, 0);

    // Tenant B cannot hijack installation 777 (409 Conflict) even with a valid GitHub token.
    await server.db.insert(account).values({
      id: randomUUID(),
      accountId: 'gh_bob',
      providerId: 'github',
      userId: tenantB.userId,
      accessToken: 'gho_user_b_token',
    });
    const hijackRes = await server.app.request('/v1/github/installations/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: tenantB.cookie },
      body: JSON.stringify({ installationId: 777 }),
    });
    assert.equal(hijackRes.status, 409);

    // Tenant B cannot unlink Tenant A's installation (404 — does not leak existence).
    const unlinkBRes = await server.app.request('/v1/github/installations/777', {
      method: 'DELETE',
      headers: { Cookie: tenantB.cookie },
    });
    assert.equal(unlinkBRes.status, 404);
  });

  void it('enforces webhook HMAC signatures, replay dedup, PR dispatch, suspend, and delete', async () => {
    // Unsigned webhook is rejected with 401 ProblemDetails.
    const unsignedRes = await server.app.request('/webhooks/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'ping',
        'X-GitHub-Delivery': 'deliv-unsigned',
      },
      body: '{}',
    });
    assert.equal(unsignedRes.status, 401);

    // Valid PR webhook dispatches review scoped to Tenant A.
    const prBody = JSON.stringify({
      action: 'opened',
      installation: { id: 777 },
      repository: { id: 5_000_000_001, full_name: 'acme-corp/payments', private: true },
      pull_request: {
        number: 12,
        draft: false,
        base: { sha: 'aaaa1111', repo: { id: 5_000_000_001 } },
        head: { sha: 'bbbb2222', repo: { id: 5_000_000_001 } },
      },
    });

    const prRes = await server.app.request('/webhooks/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'pull_request',
        'X-GitHub-Delivery': 'deliv-pr-1',
        'X-Hub-Signature-256': signWebhook(prBody),
      },
      body: prBody,
    });
    assert.equal(prRes.status, 202);
    assert.equal(dispatchedPrs.length, 1);
    assert.equal(dispatchedPrs[0]?.organizationId, tenantA.organizationId);
    assert.equal(dispatchedPrs[0]?.githubRepoId, 5_000_000_001);
    assert.equal(dispatchedPrs[0]?.isFork, false);

    // Replay of the exact same X-GitHub-Delivery is deduplicated and NOT re-dispatched.
    const replayRes = await server.app.request('/webhooks/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'pull_request',
        'X-GitHub-Delivery': 'deliv-pr-1',
        'X-Hub-Signature-256': signWebhook(prBody),
      },
      body: prBody,
    });
    assert.equal(replayRes.status, 200);
    assert.deepEqual(await replayRes.json(), { received: true, status: 'duplicate' });
    assert.equal(dispatchedPrs.length, 1);

    // Suspending the installation halts further PR dispatches.
    const suspendBody = JSON.stringify({ action: 'suspend', installation: { id: 777 } });
    const suspendRes = await server.app.request('/webhooks/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'installation',
        'X-GitHub-Delivery': 'deliv-suspend-1',
        'X-Hub-Signature-256': signWebhook(suspendBody),
      },
      body: suspendBody,
    });
    assert.equal(suspendRes.status, 200);

    const prWhileSuspendedRes = await server.app.request('/webhooks/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'pull_request',
        'X-GitHub-Delivery': 'deliv-pr-2',
        'X-Hub-Signature-256': signWebhook(prBody),
      },
      body: prBody,
    });
    assert.equal(prWhileSuspendedRes.status, 200);
    assert.deepEqual(await prWhileSuspendedRes.json(), {
      received: true,
      status: 'ignored_unlinked_or_suspended',
    });
    assert.equal(dispatchedPrs.length, 1);

    // Deleting the installation removes it from Tenant A cleanly.
    const deleteBody = JSON.stringify({ action: 'deleted', installation: { id: 777 } });
    const deleteRes = await server.app.request('/webhooks/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'installation',
        'X-GitHub-Delivery': 'deliv-delete-1',
        'X-Hub-Signature-256': signWebhook(deleteBody),
      },
      body: deleteBody,
    });
    assert.equal(deleteRes.status, 200);

    const listAAfterDelete = await server.app.request('/v1/github/installations', {
      headers: { Cookie: tenantA.cookie },
    });
    const listABody = (await listAAfterDelete.json()) as { installations: unknown[] };
    assert.equal(listABody.installations.length, 0);
  });

  void it('allows linking a GitHub App installation directly on a solo user default Personal workspace', async () => {
    const signupRes = await server.app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Solo Dev',
        email: 'solo@detektive.dev',
        password: 'correct-horse-battery-staple',
      }),
    });
    assert.equal(signupRes.status, 200);
    const soloBody = (await signupRes.json()) as { user: { id: string } };
    const soloCookie = extractCookieHeader(signupRes);

    await server.db.insert(account).values({
      id: randomUUID(),
      accountId: 'gh_solo',
      providerId: 'github',
      userId: soloBody.user.id,
      accessToken: 'gho_user_a_token',
    });

    const linkRes = await server.app.request('/v1/github/installations/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: soloCookie },
      body: JSON.stringify({ installationId: 777 }),
    });
    assert.equal(linkRes.status, 200);
    const linked = (await linkRes.json()) as { installationId: number; accountLogin: string };
    assert.equal(linked.installationId, 777);
    assert.equal(linked.accountLogin, 'acme-corp');
  });
});
