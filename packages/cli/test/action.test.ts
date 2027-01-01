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
  formatInlineCommentBody,
  partitionReviewFindings,
  shouldFailBuild,
} from '../dist/github/format.js';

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

  void it('formats suggested fixes as native GitHub commit suggestion blocks with indentation preserved', () => {
    const finding = makeFinding({
      id: 'f_sug',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: "  const sql = db.prepare(prefix + '?');\n",
        verified: false,
      },
    });

    const body = formatInlineCommentBody(finding);
    assert.ok(
      body.includes("\n```suggestion\n  const sql = db.prepare(prefix + '?');\n```\n"),
      `Expected native GitHub suggestion block, got:\n${body}`,
    );
    assert.equal(body.includes('<details>'), false);
    assert.equal(body.includes('```diff'), false);

    const verifiedFinding = makeFinding({
      id: 'f_sug_verified',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: "  const sql = db.prepare(prefix + '?');",
        verified: true,
        verification: { command: 'pnpm test', passed: true },
      },
    });
    const verifiedBody = formatInlineCommentBody(verifiedFinding);
    assert.ok(verifiedBody.includes('**Suggested fix** *(verified)*:'));
    assert.ok(
      verifiedBody.includes("\n```suggestion\n  const sql = db.prepare(prefix + '?');\n```\n"),
    );
  });

  void it('converts single-hunk unified diffs and fenced patches into GitHub suggestion blocks', () => {
    // 1. Headerless diff hunk replacing 1 line
    const headerless = makeFinding({
      id: 'f_diff_1',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: [
          '-  const sql = prefix + userInput;',
          "+  const sql = db.prepare(prefix + '?');",
        ].join('\n'),
        verified: false,
      },
    });
    assert.ok(
      formatInlineCommentBody(headerless).includes(
        "\n```suggestion\n  const sql = db.prepare(prefix + '?');\n```\n",
      ),
    );

    // 2. Full unified diff with --- / +++ / @@ and surrounding context lines
    const withContext = makeFinding({
      id: 'f_diff_2',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: [
          '--- a/src/db.ts',
          '+++ b/src/db.ts',
          '@@ -8,3 +8,3 @@',
          '   const prefix = "SELECT * FROM users WHERE name = ";',
          '-  const sql = prefix + userInput;',
          "+  const sql = db.prepare(prefix + '?');",
          '   const rows = db.exec(sql);',
        ].join('\n'),
        verified: false,
      },
    });
    assert.ok(
      formatInlineCommentBody(withContext).includes(
        "\n```suggestion\n  const sql = db.prepare(prefix + '?');\n```\n",
      ),
    );

    // 3. Fenced suggestion / code block is unwrapped cleanly without nesting
    const fenced = makeFinding({
      id: 'f_diff_3',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: ['```ts', "  const sql = db.prepare(prefix + '?');", '```'].join('\n'),
        verified: false,
      },
    });
    assert.ok(
      formatInlineCommentBody(fenced).includes(
        "\n```suggestion\n  const sql = db.prepare(prefix + '?');\n```\n",
      ),
    );

    // 4. Replacement code containing triple backticks widens the outer suggestion fence
    const nestedTicks = makeFinding({
      id: 'f_diff_4',
      path: 'src/docs.ts',
      line: 4,
      fix: {
        diff: "  const sample = '```ts\\nconst x = 1;\\n```';",
        verified: false,
      },
    });
    assert.ok(
      formatInlineCommentBody(nestedTicks).includes(
        "\n````suggestion\n  const sample = '```ts\\nconst x = 1;\\n```';\n````\n",
      ),
    );

    // 5. Pure deletion diff renders an empty GitHub suggestion block
    const deletion = makeFinding({
      id: 'f_diff_5',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: ['@@ -9,1 +9,0 @@', '-  console.log(userInput);'].join('\n'),
        verified: false,
      },
    });
    assert.ok(formatInlineCommentBody(deletion).includes('\n```suggestion\n```\n'));

    // 6. Explicitly fenced ```diff and ```patch blocks convert cleanly when aligned
    const fencedDiff = makeFinding({
      id: 'f_diff_6',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: [
          '```diff src/db.ts',
          '-  const sql = prefix + userInput;',
          "+  const sql = db.prepare(prefix + '?');",
          '```',
        ].join('\n'),
        verified: false,
      },
    });
    assert.ok(
      formatInlineCommentBody(fencedDiff).includes(
        "\n```suggestion\n  const sql = db.prepare(prefix + '?');\n```\n",
      ),
    );

    const fencedPatch = makeFinding({
      id: 'f_diff_7',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: ['```patch', '-  console.log(userInput);', '```'].join('\n'),
        verified: false,
      },
    });
    assert.ok(formatInlineCommentBody(fencedPatch).includes('\n```suggestion\n```\n'));

    // 7. Headerless diff with blank context line ('') converts cleanly
    const headerlessBlankContext = makeFinding({
      id: 'f_diff_8',
      path: 'src/db.ts',
      line: 9,
      endLine: 11,
      fix: {
        diff: [
          '   const a = 1;',
          '',
          '-  const sql = prefix + userInput;',
          "+  const sql = db.prepare(prefix + '?');",
        ].join('\n'),
        verified: false,
      },
    });
    assert.ok(
      formatInlineCommentBody(headerlessBlankContext).includes(
        "\n```suggestion\n  const a = 1;\n\n  const sql = db.prepare(prefix + '?');\n```\n",
      ),
    );

    // 8. Fenced blocks with language symbols (c++, c#) or trailing metadata unwrap cleanly
    const cppFenced = makeFinding({
      id: 'f_diff_9',
      path: 'src/query.cpp',
      line: 9,
      fix: {
        diff: ['```c++ src/query.cpp', '  auto stmt = db.prepare(query);', '```'].join('\n'),
        verified: false,
      },
    });
    assert.ok(
      formatInlineCommentBody(cppFenced).includes(
        '\n```suggestion\n  auto stmt = db.prepare(query);\n```\n',
      ),
    );

    // 9. Multi-line inline comment (canSpanMultiLine === true) emits a multi-line suggestion block
    const diffFiles = makeSampleDiffFiles();
    const index = buildDiffLineIndex(diffFiles);
    const multiLineInline = makeFinding({
      id: 'f_multi_ok',
      path: 'src/db.ts',
      line: 9,
      endLine: 10,
      fix: {
        diff: "  const stmt = db.prepare(prefix + '?');\n  const rows = stmt.all(userInput);",
        verified: false,
      },
    });
    const partitionedMulti = partitionReviewFindings([multiLineInline], index, new Set());
    assert.equal(partitionedMulti.inlineComments.length, 1);
    const multiComment = partitionedMulti.inlineComments[0];
    assert.ok(multiComment);
    assert.equal(multiComment.start_line, 9);
    assert.equal(multiComment.line, 10);
    assert.ok(
      multiComment.body.includes(
        "\n```suggestion\n  const stmt = db.prepare(prefix + '?');\n  const rows = stmt.all(userInput);\n```\n",
      ),
    );
  });

  void it('falls back safely when a fix cannot map cleanly to the commented GitHub line range', () => {
    // 1. Multi-hunk unified diff cannot be expressed as one suggestion block
    const multiHunk = makeFinding({
      id: 'f_multi_hunk',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: [
          '--- a/src/db.ts',
          '+++ b/src/db.ts',
          '@@ -2,1 +2,1 @@',
          '-import a from "a";',
          '+import a from "b";',
          '@@ -9,1 +9,1 @@',
          '-  const sql = prefix + userInput;',
          "+  const sql = db.prepare(prefix + '?');",
        ].join('\n'),
        verified: false,
      },
    });
    const multiHunkBody = formatInlineCommentBody(multiHunk);
    assert.equal(multiHunkBody.includes('```suggestion'), false);
    assert.ok(multiHunkBody.includes('<details><summary>Suggested fix</summary>'));
    assert.ok(multiHunkBody.includes('```diff\n'));

    // 2. Unified diff targeting a different file falls back to diff
    const otherFileDiff = makeFinding({
      id: 'f_other_file',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: [
          '--- a/src/other.ts',
          '+++ b/src/other.ts',
          '@@ -9,1 +9,1 @@',
          '-  const sql = prefix + userInput;',
          "+  const sql = db.prepare(prefix + '?');",
        ].join('\n'),
        verified: false,
      },
    });
    const otherFileBody = formatInlineCommentBody(otherFileDiff);
    assert.equal(otherFileBody.includes('```suggestion'), false);
    assert.ok(otherFileBody.includes('```diff\n'));

    // 3. File-deletion unified diff (+++ /dev/null) falls back to diff instead of deleting lines
    const fileDeletionDiff = makeFinding({
      id: 'f_del_file',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: [
          '--- a/src/other.ts',
          '+++ /dev/null',
          '@@ -9,1 +0,0 @@',
          '-  const sql = prefix + userInput;',
        ].join('\n'),
        verified: false,
      },
    });
    const fileDeletionBody = formatInlineCommentBody(fileDeletionDiff);
    assert.equal(fileDeletionBody.includes('```suggestion'), false);
    assert.ok(fileDeletionBody.includes('```diff\n'));

    // 4. Unified diff whose @@ hunk range does not match the commented line span falls back
    const misalignedHunk = makeFinding({
      id: 'f_misaligned',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: [
          '--- a/src/db.ts',
          '+++ b/src/db.ts',
          '@@ -9,2 +9,2 @@',
          '-  const sql = prefix + userInput;',
          '-  const rows = db.exec(sql);',
          "+  const rows = db.exec(prefix + '?', [userInput]);",
        ].join('\n'),
        verified: false,
      },
    });
    const misalignedBody = formatInlineCommentBody(misalignedHunk);
    assert.equal(misalignedBody.includes('```suggestion'), false);
    assert.ok(misalignedBody.includes('```diff\n'));

    // 5. Explicitly fenced ```diff with unparseable content falls back to diff, never raw suggestion
    const badFencedDiff = makeFinding({
      id: 'f_bad_fenced_diff',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: ['```diff', 'Unprefixed note line', '-  old();', '+  new();', '```'].join('\n'),
        verified: false,
      },
    });
    const badFencedBody = formatInlineCommentBody(badFencedDiff);
    assert.equal(badFencedBody.includes('```suggestion'), false);
    assert.ok(badFencedBody.includes('```diff\n'));

    // 6. Multi-block fenced markdown fix falls back safely instead of committing raw fences
    const multiBlock = makeFinding({
      id: 'f_multi_block',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: ['```ts', '  const a = 1;', '```', '', '```ts', '  const b = 2;', '```'].join('\n'),
        verified: false,
      },
    });
    const multiBlockBody = formatInlineCommentBody(multiBlock);
    assert.equal(multiBlockBody.includes('suggestion'), false);
    assert.ok(multiBlockBody.includes('<details><summary>Suggested fix</summary>'));

    // 7. Empty non-suggestion fence or whitespace-only fix is omitted instead of deleting lines
    const emptyFence = makeFinding({
      id: 'f_empty_fence',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: '```ts\n```',
        verified: false,
      },
    });
    const emptyFenceBody = formatInlineCommentBody(emptyFence);
    assert.equal(emptyFenceBody.includes('```suggestion'), false);
    assert.equal(emptyFenceBody.includes('<details>'), false);

    const newlineOnly = makeFinding({
      id: 'f_newline_only',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: '\n\n',
        verified: false,
      },
    });
    const newlineOnlyBody = formatInlineCommentBody(newlineOnly);
    assert.equal(newlineOnlyBody.includes('```suggestion'), false);
    assert.equal(newlineOnlyBody.includes('<details>'), false);

    // Explicit empty ```suggestion``` fence still renders an empty GitHub suggestion block
    const explicitEmptySuggestion = makeFinding({
      id: 'f_explicit_empty_sug',
      path: 'src/db.ts',
      line: 9,
      fix: {
        diff: '```suggestion\n```',
        verified: false,
      },
    });
    assert.ok(formatInlineCommentBody(explicitEmptySuggestion).includes('\n```suggestion\n```\n'));

    // 8. Multi-line finding whose endLine extends outside the PR diff hunk is downgraded to a
    //    single-line comment and must not emit a suggestion block that would duplicate lines.
    const diffFiles = makeSampleDiffFiles();
    const index = buildDiffLineIndex(diffFiles);
    const truncatedMulti = makeFinding({
      id: 'f_trunc',
      path: 'src/db.ts',
      line: 9,
      endLine: 30,
      fix: {
        diff: '  const sql = safe();\n  return db.exec(sql);',
        verified: false,
      },
    });
    const partitioned = partitionReviewFindings([truncatedMulti], index, new Set());
    assert.equal(partitioned.inlineComments.length, 1);
    const comment = partitioned.inlineComments[0];
    assert.ok(comment);
    assert.equal(comment.start_line, undefined);
    assert.equal(comment.line, 9);
    assert.equal(comment.body.includes('```suggestion'), false);
    assert.ok(comment.body.includes('<details><summary>Suggested fix</summary>'));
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
        fix: {
          diff: "  const sql = db.prepare(prefix + '?');",
          verified: false,
        },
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
      assert.ok(
        postedComment.body.includes(
          "\n```suggestion\n  const sql = db.prepare(prefix + '?');\n```\n",
        ),
        `Expected posted PR comment to contain native GitHub suggestion block, got:\n${postedComment.body}`,
      );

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
});
