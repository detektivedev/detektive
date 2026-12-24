import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeFileRiskScore,
  estimateTokens,
  planReviewSlices,
  renderPrManifest,
  type CollectedDiff,
  type CommitIntent,
  type DiffFile,
} from '@detektive/engine';

function makeSyntheticDiffFile(filePath: string, lineCount: number, lineWidth = 80): DiffFile {
  const content = 'x'.repeat(lineWidth);
  const lines = Array.from({ length: lineCount }, (_, idx) => ({
    kind: 'add' as const,
    oldLine: null,
    newLine: idx + 1,
    content: `${content}_${idx + 1}`,
  }));

  return {
    path: filePath,
    status: 'added',
    additions: lineCount,
    deletions: 0,
    isBinary: false,
    isSubmodule: false,
    hunks: [
      {
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: lineCount,
        header: `@@ -0,0 +1,${lineCount} @@`,
        functionContext: '',
        lines,
      },
    ],
    changedNewLines: new Set(lines.map((l) => l.newLine)),
    hunkLineRanges: [[1, lineCount]],
  };
}

const SAMPLE_COMMITS: readonly CommitIntent[] = [
  {
    sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    shortSha: 'aaaaaaa',
    subject: 'feat(auth): harden session token rotation',
    body: 'Rotates refresh tokens on every use.',
    filesChanged: 3,
    insertions: 120,
    deletions: 15,
    likelyMechanical: false,
  },
  {
    sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    shortSha: 'bbbbbbb',
    subject: 'style: run prettier across workspace',
    body: '',
    filesChanged: 25,
    insertions: 200,
    deletions: 198,
    likelyMechanical: true,
  },
];

void describe('chunker tiers, pairing, risk-ranking, and PR manifest', () => {
  void it('estimateTokens uses Math.ceil(length / 3.5)', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('1234567'), 2);
    assert.equal(estimateTokens('12345678'), 3);
  });

  void it('returns empty slices for an empty diff while preserving omitted files and commits in manifest', () => {
    const emptyDiff: CollectedDiff = {
      files: [],
      omittedFiles: [
        { path: 'pnpm-lock.yaml', reason: 'lockfile', additions: 400, deletions: 100 },
      ],
      totalAdditions: 0,
      totalDeletions: 0,
    };

    const plan = planReviewSlices(emptyDiff, SAMPLE_COMMITS);
    assert.equal(plan.tier, 'small');
    assert.equal(plan.slices.length, 0);
    assert.equal(plan.truncatedSlices, 0);
    assert.equal(plan.manifest.totalFiles, 1);
    assert.equal(plan.manifest.omittedCount, 1);

    const rendered = renderPrManifest(plan.manifest);
    assert.match(rendered, /\[omitted:lockfile\] pnpm-lock\.yaml/);
    assert.match(rendered, /bbbbbbb style: run prettier across workspace \[mechanical\]/);
  });

  void it('uses a single slice for small diffs under the small threshold', () => {
    const diff: CollectedDiff = {
      files: [
        makeSyntheticDiffFile('src/auth/login.ts', 10),
        makeSyntheticDiffFile('src/auth/login.test.ts', 10),
      ],
      omittedFiles: [],
      totalAdditions: 20,
      totalDeletions: 0,
    };

    const plan = planReviewSlices(diff, SAMPLE_COMMITS, { smallThresholdTokens: 12_000 });
    assert.equal(plan.tier, 'small');
    assert.equal(plan.slices.length, 1);
    assert.equal(plan.truncatedSlices, 0);
    assert.deepEqual(
      plan.slices[0]?.files.map((f) => f.path),
      ['src/auth/login.ts', 'src/auth/login.test.ts'],
    );
  });

  void it('pairs source files with matching tests and groups by package/directory in medium tier', () => {
    // Each 60-line file is ~1.5k tokens. Total ~9k tokens.
    const diff: CollectedDiff = {
      files: [
        makeSyntheticDiffFile('packages/auth/src/login.ts', 60),
        makeSyntheticDiffFile('packages/billing/src/invoice.ts', 60),
        makeSyntheticDiffFile('packages/billing/src/tax.ts', 60),
        makeSyntheticDiffFile('packages/auth/test/login.test.ts', 60),
        makeSyntheticDiffFile('packages/billing/src/invoice.spec.ts', 60),
      ],
      omittedFiles: [],
      totalAdditions: 300,
      totalDeletions: 0,
    };

    const plan = planReviewSlices(diff, SAMPLE_COMMITS, {
      smallThresholdTokens: 2_000,
      mediumThresholdTokens: 25_000,
      targetSliceTokens: 4_000,
    });

    assert.equal(plan.tier, 'medium');
    assert.equal(plan.truncatedSlices, 0);
    assert.ok(plan.slices.length >= 2);

    // `login.ts` and `login.test.ts` must land in the same slice.
    const loginSlice = plan.slices.find((slice) =>
      slice.files.some((f) => f.path === 'packages/auth/src/login.ts'),
    );
    assert.ok(loginSlice);
    assert.ok(loginSlice.files.some((f) => f.path === 'packages/auth/test/login.test.ts'));
    assert.equal(loginSlice.label, 'packages/auth');

    // `invoice.ts` and `invoice.spec.ts` must land in the same slice.
    const invoiceSlice = plan.slices.find((slice) =>
      slice.files.some((f) => f.path === 'packages/billing/src/invoice.ts'),
    );
    assert.ok(invoiceSlice);
    assert.ok(invoiceSlice.files.some((f) => f.path === 'packages/billing/src/invoice.spec.ts'));
  });

  void it('risk-ranks slices and caps at maxSlices in large tier, recording truncatedSlices', () => {
    const authFile = makeSyntheticDiffFile('src/auth/permissions.ts', 50);
    const dbFile = makeSyntheticDiffFile('src/db/migrations/001_init.sql', 50);
    const apiFile = makeSyntheticDiffFile('src/api/routes/users.ts', 50);
    const billingFile = makeSyntheticDiffFile('src/billing/checkout.ts', 50);
    const uiFile = makeSyntheticDiffFile('src/ui/button.tsx', 50);
    const docsFile = makeSyntheticDiffFile('docs/guide.md', 50);
    const fixtureFile = makeSyntheticDiffFile('fixtures/sample.json', 50);

    assert.ok(computeFileRiskScore(authFile) > computeFileRiskScore(docsFile));
    assert.ok(computeFileRiskScore(dbFile) > computeFileRiskScore(fixtureFile));

    const diff: CollectedDiff = {
      files: [docsFile, fixtureFile, uiFile, billingFile, apiFile, dbFile, authFile],
      omittedFiles: [],
      totalAdditions: 350,
      totalDeletions: 0,
    };

    const plan = planReviewSlices(diff, SAMPLE_COMMITS, {
      smallThresholdTokens: 500,
      mediumThresholdTokens: 2_000,
      targetSliceTokens: 2_000,
      maxSlices: 4,
    });

    assert.equal(plan.tier, 'large');
    assert.equal(plan.slices.length, 4);
    assert.equal(plan.truncatedSlices, 3);

    // Slices are indexed 0..3 with total === 4 and sorted descending by riskScore.
    for (let i = 0; i < plan.slices.length; i += 1) {
      const slice = plan.slices[i];
      assert.ok(slice);
      assert.equal(slice.index, i);
      assert.equal(slice.total, 4);
      if (i > 0) {
        const prev = plan.slices[i - 1];
        assert.ok(prev);
        assert.ok(prev.riskScore >= slice.riskScore);
      }
    }

    const keptPaths = new Set(plan.slices.flatMap((s) => s.files.map((f) => f.path)));
    assert.equal(keptPaths.has('src/auth/permissions.ts'), true);
    assert.equal(keptPaths.has('src/db/migrations/001_init.sql'), true);
    assert.equal(keptPaths.has('docs/guide.md'), false);
    assert.equal(keptPaths.has('fixtures/sample.json'), false);

    const manifestText = renderPrManifest(plan.manifest);
    assert.match(manifestText, /3 lower-risk slices omitted due to slice cap/);
    assert.match(manifestText, /docs\/guide\.md/);
  });
});
