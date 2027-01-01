import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseUnifiedDiff, type DiffFile } from '@detektive/engine';
import { ReviewResult, SCHEMA_VERSION, type Finding } from '@detektive/schema';
import { computeFingerprint } from '@detektive/schema/node';
import { runGitHubAction } from '../dist/commands/action.js';
import { parseGitHubContext, validateSafeGitRef } from '../dist/github/context.js';
import {
  buildDiffLineIndex,
  extractPostedFingerprints,
  partitionReviewFindings,
  shouldFailBuild,
} from '../dist/github/format.js';
import { requestGitHubOidcToken } from '../dist/github/oidc.js';

function makeFinding(
  overrides: Partial<Finding> & { id: string; path: string; line: number },
): Finding {
  const rule = overrides.rule ?? 'security/sql-injection';
  return {
    rule,
    severity: 'security',
    confidence: 0.92,
    message: 'Unsanitized input reaches SQL query.',
    fingerprint: computeFingerprint({
      rule,
      path: overrides.path,
      code: `${overrides.id}:${overrides.line}`,
    }),
    suppressed: false,
    ...overrides,
  };
}

function makeSampleDiffFiles(): DiffFile[] {
  const raw = [
    'diff --git a/src/db.ts b/src/db.ts',
    'index 1111111..2222222 100644',
    '--- a/src/db.ts',
    '+++ b/src/db.ts',
    '@@ -8,4 +8,7 @@ export function runQuery(userInput: string) {',
    '   const prefix = "SELECT * FROM users WHERE name = ";',
    '+  const sql = prefix + userInput;',
    '+  const rows = db.exec(sql);',
    '+  return rows;',
    ' }',
  ].join('\n');

  return parseUnifiedDiff(raw);
}

void describe('@detektive/cli GitHub Action helpers', () => {
  void it('parses GitHub pull_request event payloads and rejects unsafe git refs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'detektive-gh-ctx-'));
    try {
      const eventPath = join(dir, 'event.json');
      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            number: 42,
            draft: true,
            base: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ref: 'main' },
            head: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', ref: 'feat/auth' },
          },
        }),
        'utf8',
      );

      const ctx = parseGitHubContext({
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'detektivedev/detektive',
        GITHUB_API_URL: 'https://api.github.com/',
      });

      assert.ok(ctx);
      assert.equal(ctx.owner, 'detektivedev');
      assert.equal(ctx.repo, 'detektive');
      assert.equal(ctx.prNumber, 42);
      assert.equal(ctx.isDraft, true);
      assert.equal(ctx.apiUrl, 'https://api.github.com');

      assert.throws(() => validateSafeGitRef('--upload-pack=evil', 'baseSha'), /Unsafe or invalid/);
      assert.throws(() => validateSafeGitRef('abc; rm -rf /', 'headSha'), /Unsafe or invalid/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('partitions findings into inline diff comments, body fallbacks, and deduplicated skips', () => {
    const diffFiles = makeSampleDiffFiles();
    const index = buildDiffLineIndex(diffFiles);

    const inlineSingle = makeFinding({ id: 'f_1', path: 'src/db.ts', line: 9 });
    const inlineMulti = makeFinding({
      id: 'f_2',
      path: 'src/db.ts',
      line: 9,
      endLine: 11,
      severity: 'bug',
      rule: 'correctness/null-deref',
    });
    const outOfHunk = makeFinding({ id: 'f_3', path: 'src/db.ts', line: 250 });
    const duplicate = makeFinding({ id: 'f_4', path: 'src/db.ts', line: 10 });
    const suppressed = makeFinding({ id: 'f_5', path: 'src/db.ts', line: 10, suppressed: true });

    const postedBefore = extractPostedFingerprints([
      `Earlier comment\n<!-- detektive:fingerprint=${duplicate.fingerprint} -->`,
    ]);
    assert.ok(postedBefore.has(duplicate.fingerprint));

    const partitioned = partitionReviewFindings(
      [inlineSingle, inlineMulti, outOfHunk, duplicate, suppressed],
      index,
      postedBefore,
    );

    assert.equal(partitioned.skippedDuplicateCount, 1);
    assert.equal(partitioned.inlineComments.length, 2);
    const [firstInline, secondInline] = partitioned.inlineComments;
    assert.ok(firstInline);
    assert.ok(secondInline);
    assert.equal(firstInline.line, 9);
    assert.equal(firstInline.start_line, undefined);
    assert.equal(secondInline.start_line, 9);
    assert.equal(secondInline.line, 11);
    assert.equal(partitioned.bodyFindings.length, 1);
    assert.equal(partitioned.bodyFindings[0]?.id, 'f_3');
  });

  void it('evaluates fail-on severity thresholds accurately', () => {
    const nit = makeFinding({ id: 'f_n', path: 'a.ts', line: 1, severity: 'nit' });
    const bug = makeFinding({ id: 'f_b', path: 'a.ts', line: 2, severity: 'bug' });
    const sec = makeFinding({ id: 'f_s', path: 'a.ts', line: 3, severity: 'security' });
    const suppressedSec = makeFinding({
      id: 'f_ss',
      path: 'a.ts',
      line: 4,
      severity: 'security',
      suppressed: true,
    });

    assert.equal(shouldFailBuild([sec], 'none'), false);
    assert.equal(shouldFailBuild([suppressedSec], 'any'), false);
    assert.equal(shouldFailBuild([nit], 'bug'), false);
    assert.equal(shouldFailBuild([bug], 'security'), false);
    assert.equal(shouldFailBuild([bug], 'bug'), true);
    assert.equal(shouldFailBuild([sec], 'security'), true);
    assert.equal(shouldFailBuild([nit], 'any'), true);
  });
});

void describe('@detektive/cli runGitHubAction end-to-end flow', () => {
  void it('skips draft PRs cleanly and writes zeroed outputs and step summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'detektive-action-draft-'));
    try {
      const eventPath = join(dir, 'event.json');
      const outputPath = join(dir, 'github-output.txt');
      const summaryPath = join(dir, 'github-summary.md');

      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            number: 9,
            draft: true,
            base: { sha: '1111111111111111111111111111111111111111', ref: 'main' },
            head: { sha: '2222222222222222222222222222222222222222', ref: 'wip' },
          },
        }),
        'utf8',
      );

      const outcome = await runGitHubAction(
        { cwd: dir },
        {
          env: {
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_REPOSITORY: 'detektivedev/detektive',
            GITHUB_OUTPUT: outputPath,
            GITHUB_STEP_SUMMARY: summaryPath,
          },
        },
      );

      assert.equal(outcome.skippedDraft, true);
      assert.equal(outcome.postedNew, 0);
      assert.match(readFileSync(outputPath, 'utf8'), /findings-count=0/);
      assert.match(
        readFileSync(summaryPath, 'utf8'),
        /Skipped review because this pull request is a draft/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('runs review, applies backend suppressions, deduplicates PR comments, posts review, and ingests result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'detektive-action-e2e-'));
    const prevExitCode = process.exitCode;
    try {
      const eventPath = join(dir, 'event.json');
      const outputPath = join(dir, 'github-output.txt');
      const summaryPath = join(dir, 'github-summary.md');
      const resultFile = join(dir, 'out/review.json');

      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            number: 17,
            draft: false,
            base: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ref: 'main' },
            head: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', ref: 'feat/query' },
          },
        }),
        'utf8',
      );

      const diffFiles = makeSampleDiffFiles();
      const newSecFinding = makeFinding({
        id: 'f_new',
        path: 'src/db.ts',
        line: 9,
        severity: 'security',
      });
      const backendMutedFinding = makeFinding({
        id: 'f_muted',
        path: 'src/db.ts',
        line: 10,
        severity: 'bug',
      });
      const alreadyPostedFinding = makeFinding({
        id: 'f_dup',
        path: 'src/db.ts',
        line: 11,
        severity: 'maintainability',
      });

      const recordedRequests: {
        url: string;
        method: string;
        auth: string | null;
        body: unknown;
      }[] = [];

      const mockFetch: typeof fetch = (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
        recordedRequests.push({ url, method, auth: headers.get('authorization'), body });

        if (url.endsWith('/v1/suppressions/lookup')) {
          return Promise.resolve(
            new Response(JSON.stringify({ suppressed: [backendMutedFinding.fingerprint] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.endsWith('/v1/reviews')) {
          return Promise.resolve(
            new Response(JSON.stringify({ received: true, findings: 3 }), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.includes('/pulls/17/comments')) {
          return Promise.resolve(
            new Response(
              JSON.stringify([
                {
                  body: `Old comment\n<!-- detektive:fingerprint=${alreadyPostedFinding.fingerprint} -->`,
                },
              ]),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.includes('/pulls/17/reviews') && method === 'GET') {
          return Promise.resolve(
            new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.includes('/pulls/17/reviews') && method === 'POST') {
          return Promise.resolve(
            new Response(JSON.stringify({ id: 9001 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      };

      const outcome = await runGitHubAction(
        {
          cwd: dir,
          provider: 'custom',
          model: 'test-model',
          baseUrl: 'http://localhost:11434/v1',
          failOn: 'security',
          reviewEvent: 'REQUEST_CHANGES',
          resultPath: resultFile,
        },
        {
          env: {
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_REPOSITORY: 'detektivedev/detektive',
            GITHUB_API_URL: 'https://api.github.com',
            GITHUB_TOKEN: 'ghs_test_token',
            GITHUB_OUTPUT: outputPath,
            GITHUB_STEP_SUMMARY: summaryPath,
            DETEKTIVE_URL: 'https://api.detektive.dev',
            DETEKTIVE_TOKEN: 'dtk_test_api_key',
          },
          fetchImpl: mockFetch,
          ensureRefsImpl: () => Promise.resolve(),
          collectDiffFilesImpl: () => Promise.resolve(diffFiles),
          runEngine: () =>
            Promise.resolve({
              result: {
                schemaVersion: SCHEMA_VERSION,
                repo: 'detektivedev/detektive',
                pr: 17,
                commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                baseCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                createdAt: '2026-12-30T00:00:00.000Z',
                findings: [newSecFinding, backendMutedFinding, alreadyPostedFinding],
                metrics: {
                  posted: 3,
                  suppressed: 0,
                  budget: 10,
                  confidenceFloor: 0.7,
                  model: 'test-model',
                },
              },
              candidatesGenerated: 3,
              candidatesKeptByVerifier: 3,
              sliceCount: 1,
              omittedFilesCount: 0,
              usage: {
                inputTokens: 100,
                outputTokens: 50,
                totalTokens: 150,
                llmCalls: 3,
                toolCalls: 2,
              },
              durationMs: 1200,
            }),
        },
      );

      assert.equal(outcome.skippedDraft, false);
      assert.equal(outcome.postedNew, 1);
      assert.equal(outcome.skippedDuplicates, 1);
      assert.equal(outcome.blockingCount, 1);
      assert.equal(outcome.failedGate, true);
      assert.equal(process.exitCode, 1);

      const postReviewReq = recordedRequests.find(
        (r) => r.url.includes('/pulls/17/reviews') && r.method === 'POST',
      );
      assert.ok(postReviewReq, 'expected POST /pulls/17/reviews');
      assert.equal(postReviewReq.auth, 'Bearer ghs_test_token');
      const reviewPayload = postReviewReq.body as {
        event: string;
        comments: { path: string; line: number; body: string }[];
      };
      assert.equal(reviewPayload.event, 'REQUEST_CHANGES');
      assert.equal(reviewPayload.comments.length, 1);
      const postedComment = reviewPayload.comments[0];
      assert.ok(postedComment);
      assert.equal(postedComment.path, 'src/db.ts');
      assert.equal(postedComment.line, 9);
      assert.match(postedComment.body, new RegExp(newSecFinding.fingerprint));

      const lookupReq = recordedRequests.find((r) => r.url.endsWith('/v1/suppressions/lookup'));
      assert.ok(lookupReq);
      assert.equal(lookupReq.auth, 'Bearer dtk_test_api_key');

      const ingestReq = recordedRequests.find((r) => r.url.endsWith('/v1/reviews'));
      assert.ok(ingestReq);
      assert.equal(ingestReq.auth, 'Bearer dtk_test_api_key');

      const persisted = ReviewResult.parse(JSON.parse(readFileSync(resultFile, 'utf8')));
      assert.equal(persisted.metrics.suppressed, 1);
      assert.equal(persisted.metrics.posted, 2);

      const outputsText = readFileSync(outputPath, 'utf8');
      assert.match(outputsText, /findings-count=2/);
      assert.match(outputsText, /posted-count=1/);
      assert.match(outputsText, /suppressed-count=1/);
      assert.match(outputsText, /blocking-count=1/);

      const summaryText = readFileSync(summaryPath, 'utf8');
      assert.match(summaryText, /## Detektive Review/);
      assert.match(summaryText, /security\/sql-injection/);
    } finally {
      process.exitCode = prevExitCode;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('authenticates to Detektive backend with GitHub Actions OIDC when useOidc=true and no DETEKTIVE_TOKEN is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'detektive-action-oidc-'));
    try {
      const eventPath = join(dir, 'event.json');
      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            number: 21,
            draft: false,
            base: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ref: 'main' },
            head: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', ref: 'feat/oidc' },
          },
        }),
        'utf8',
      );

      // Direct unit check on missing OIDC env vars.
      await assert.rejects(
        () => requestGitHubOidcToken({ audience: 'https://api.detektive.dev', env: {} }),
        /id-token: write/,
      );

      const seenAuthHeaders = new Map<string, string | null>();
      let oidcRequestUrl = '';
      const mockFetch: typeof fetch = (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);

        if (url.startsWith('https://vstoken.actions.githubusercontent.com/oidc')) {
          oidcRequestUrl = url;
          assert.equal(headers.get('authorization'), 'Bearer actions_req_token');
          return Promise.resolve(
            new Response(JSON.stringify({ value: 'eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJnaCJ9.sig' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.endsWith('/v1/suppressions/lookup')) {
          seenAuthHeaders.set('lookup', headers.get('authorization'));
          return Promise.resolve(
            new Response(JSON.stringify({ suppressed: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.endsWith('/v1/reviews')) {
          seenAuthHeaders.set('reviews', headers.get('authorization'));
          return Promise.resolve(
            new Response(JSON.stringify({ received: true, findings: 1 }), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (
          url.includes('/pulls/21/comments') ||
          (url.includes('/pulls/21/reviews') && (init?.method ?? 'GET') === 'GET')
        ) {
          return Promise.resolve(
            new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.includes('/pulls/21/reviews') && init?.method === 'POST') {
          return Promise.resolve(
            new Response(JSON.stringify({ id: 9002 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      };

      const finding = makeFinding({ id: 'f_oidc', path: 'src/db.ts', line: 9 });
      const outcome = await runGitHubAction(
        {
          cwd: dir,
          provider: 'custom',
          model: 'test-model',
          baseUrl: 'http://localhost:11434/v1',
          useOidc: true,
        },
        {
          env: {
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_REPOSITORY: 'detektivedev/detektive',
            GITHUB_TOKEN: 'ghs_test_token',
            DETEKTIVE_URL: 'https://api.detektive.dev/',
            ACTIONS_ID_TOKEN_REQUEST_URL:
              'https://vstoken.actions.githubusercontent.com/oidc?version=2',
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'actions_req_token',
          },
          fetchImpl: mockFetch,
          ensureRefsImpl: () => Promise.resolve(),
          collectDiffFilesImpl: () => Promise.resolve(makeSampleDiffFiles()),
          runEngine: () =>
            Promise.resolve({
              result: {
                schemaVersion: SCHEMA_VERSION,
                repo: 'detektivedev/detektive',
                pr: 21,
                commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                baseCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                createdAt: '2026-12-31T00:00:00.000Z',
                findings: [finding],
                metrics: { posted: 1, suppressed: 0, budget: 10, confidenceFloor: 0.7 },
              },
              candidatesGenerated: 1,
              candidatesKeptByVerifier: 1,
              sliceCount: 1,
              omittedFilesCount: 0,
              usage: {
                inputTokens: 10,
                outputTokens: 10,
                totalTokens: 20,
                llmCalls: 1,
                toolCalls: 0,
              },
              durationMs: 250,
            }),
        },
      );

      assert.equal(outcome.postedNew, 1);
      assert.equal(
        new URL(oidcRequestUrl).searchParams.get('audience'),
        'https://api.detektive.dev',
      );
      assert.equal(
        seenAuthHeaders.get('lookup'),
        'Bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJnaCJ9.sig',
      );
      assert.equal(
        seenAuthHeaders.get('reviews'),
        'Bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJnaCJ9.sig',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
