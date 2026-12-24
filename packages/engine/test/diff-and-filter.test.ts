import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyOmittedFile,
  filterDiffFiles,
  hasGeneratedHeader,
  matchesIgnorePatterns,
  parseDetektiveIgnore,
  parseUnifiedDiff,
  renderNumberedDiff,
  renderNumberedFileDiff,
  type DiffFile,
} from '@detektive/engine';

void describe('parseUnifiedDiff and numbered diff rendering', () => {
  void it('parses modified multi-hunk files with exact line numbers, changedNewLines, and hunkLineRanges', () => {
    const patch = [
      'diff --git a/src/math.ts b/src/math.ts',
      'index 1111111..2222222 100644',
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -10,4 +10,5 @@ export function add(a: number, b: number)',
      '   const x = a;',
      '-  return x + b;',
      '+  const y = b;',
      '+  return x + y;',
      ' }',
      '@@ -40,3 +41,3 @@ export function sub(a: number, b: number)',
      ' export function sub(a: number, b: number) {',
      '-  return a - b;',
      '+  return a - b + 0;',
      ' }',
      '',
    ].join('\n');

    const files = parseUnifiedDiff(patch);
    assert.equal(files.length, 1);

    const file = files[0];
    assert.ok(file);
    assert.equal(file.path, 'src/math.ts');
    assert.equal(file.status, 'modified');
    assert.equal(file.additions, 3);
    assert.equal(file.deletions, 2);
    assert.equal(file.isBinary, false);
    assert.equal(file.isSubmodule, false);
    assert.equal(file.hunks.length, 2);

    assert.deepEqual([...file.changedNewLines], [11, 12, 42]);
    assert.deepEqual(file.hunkLineRanges, [
      [10, 14],
      [41, 43],
    ]);

    const firstHunk = file.hunks[0];
    assert.ok(firstHunk);
    assert.equal(firstHunk.functionContext, 'export function add(a: number, b: number)');
    assert.deepEqual(firstHunk.lines, [
      { kind: 'context', oldLine: 10, newLine: 10, content: '  const x = a;' },
      { kind: 'del', oldLine: 11, newLine: null, content: '  return x + b;' },
      { kind: 'add', oldLine: null, newLine: 11, content: '  const y = b;' },
      { kind: 'add', oldLine: null, newLine: 12, content: '  return x + y;' },
      { kind: 'context', oldLine: 12, newLine: 13, content: '}' },
    ]);
  });

  void it('parses additions, deletions, renames, binary files, and no-newline markers', () => {
    const patch = [
      'diff --git a/src/old-name.ts b/src/new-name.ts',
      'similarity index 88%',
      'rename from src/old-name.ts',
      'rename to src/new-name.ts',
      '--- a/src/old-name.ts',
      '+++ b/src/new-name.ts',
      '@@ -1,2 +1,2 @@',
      '-export const old = 1;',
      '+export const renamed = 1;',
      ' export const kept = 2;',
      '\\ No newline at end of file',
      'diff --git a/src/created.ts b/src/created.ts',
      'new file mode 100644',
      'index 0000000..abcdef1',
      '--- /dev/null',
      '+++ b/src/created.ts',
      '@@ -0,0 +1,2 @@',
      '+export const a = 1;',
      '+export const b = 2;',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/logo.png differ',
      '',
    ].join('\n');

    const files = parseUnifiedDiff(patch);
    assert.equal(files.length, 3);

    const renamed = files[0];
    assert.ok(renamed);
    assert.equal(renamed.status, 'renamed');
    assert.equal(renamed.oldPath, 'src/old-name.ts');
    assert.equal(renamed.path, 'src/new-name.ts');
    assert.equal(renamed.similarity, 88);
    assert.deepEqual([...renamed.changedNewLines], [1]);

    const added = files[1];
    assert.ok(added);
    assert.equal(added.status, 'added');
    assert.equal(added.additions, 2);
    assert.equal(added.deletions, 0);
    assert.deepEqual([...added.changedNewLines], [1, 2]);
    assert.deepEqual(added.hunkLineRanges, [[1, 2]]);

    const binary = files[2];
    assert.ok(binary);
    assert.equal(binary.path, 'assets/logo.png');
    assert.equal(binary.isBinary, true);
  });

  void it('renders numbered diffs matching the explicit line-numbered hunk format', () => {
    const patch = [
      'diff --git a/path/to/file.ts b/path/to/file.ts',
      '--- a/path/to/file.ts',
      '+++ b/path/to/file.ts',
      '@@ -40,2 +40,2 @@ fnContext',
      ' context line',
      '-removed line',
      '+added line',
      '',
    ].join('\n');

    const files = parseUnifiedDiff(patch);
    const rendered = renderNumberedDiff(files);

    assert.equal(
      rendered,
      [
        '=== FILE: path/to/file.ts (modified, +1 -1) ===',
        '@@ old:40..41 new:40..41 @@ fnContext',
        '  40 |   context line',
        '  41 | - removed line',
        '  41 | + added line',
      ].join('\n'),
    );
  });

  void it('condenses deleted-only files with more than 40 lines to an omission notice', () => {
    const largeDeletedLines = Array.from({ length: 45 }, (_, idx) => `-line ${idx + 1}`);
    const smallDeletedLines = Array.from({ length: 5 }, (_, idx) => `-line ${idx + 1}`);

    const patch = [
      'diff --git a/src/legacy.ts b/src/legacy.ts',
      'deleted file mode 100644',
      '--- a/src/legacy.ts',
      '+++ /dev/null',
      '@@ -1,45 +0,0 @@',
      ...largeDeletedLines,
      'diff --git a/src/small-deleted.ts b/src/small-deleted.ts',
      'deleted file mode 100644',
      '--- a/src/small-deleted.ts',
      '+++ /dev/null',
      '@@ -1,5 +0,0 @@',
      ...smallDeletedLines,
      '',
    ].join('\n');

    const parsed = parseUnifiedDiff(patch);
    const large = parsed[0];
    const small = parsed[1];
    assert.ok(large);
    assert.ok(small);
    assert.deepEqual(large.hunkLineRanges, []);

    assert.equal(
      renderNumberedFileDiff(large),
      [
        '=== FILE: src/legacy.ts (deleted, +0 -45) ===',
        '[deleted file: 45 lines omitted; inspect callers with grep]',
      ].join('\n'),
    );

    const renderedSmall = renderNumberedFileDiff(small);
    assert.match(renderedSmall, /=== FILE: src\/small-deleted\.ts \(deleted, \+0 -5\) ===/);
    assert.match(renderedSmall, /1 \| - line 1/);
  });
});

void describe('noise filtering and .detektiveignore', () => {
  void it('classifies lockfiles, build outputs, minified assets, snapshots, vendor, binaries, submodules, and pure renames', () => {
    assert.equal(classifyOmittedFile({ path: 'pnpm-lock.yaml' }), 'lockfile');
    assert.equal(classifyOmittedFile({ path: 'apps/web/package-lock.json' }), 'lockfile');
    assert.equal(classifyOmittedFile({ path: 'Cargo.lock' }), 'lockfile');
    assert.equal(classifyOmittedFile({ path: 'go.sum' }), 'lockfile');
    assert.equal(classifyOmittedFile({ path: 'dist/index.js' }), 'build-output');
    assert.equal(classifyOmittedFile({ path: 'apps/web/.next/chunk.js' }), 'build-output');
    assert.equal(classifyOmittedFile({ path: 'coverage/lcov.info' }), 'build-output');
    assert.equal(classifyOmittedFile({ path: 'public/app.min.js' }), 'minified');
    assert.equal(classifyOmittedFile({ path: 'public/app.min.css' }), 'minified');
    assert.equal(classifyOmittedFile({ path: 'public/app.js.map' }), 'minified');
    assert.equal(classifyOmittedFile({ path: 'test/__snapshots__/a.snap' }), 'snapshot');
    assert.equal(classifyOmittedFile({ path: 'vendor/github.com/pkg/errors.go' }), 'vendor');
    assert.equal(classifyOmittedFile({ path: 'img/a.png', isBinary: true }), 'binary');
    assert.equal(classifyOmittedFile({ path: 'sub/mod', isSubmodule: true }), 'submodule');
    assert.equal(classifyOmittedFile({ path: 'src/moved.ts', isPureRename: true }), 'pure-rename');
    assert.equal(classifyOmittedFile({ path: 'src/index.ts' }), undefined);
  });

  void it('detects generated markers only within the first 10 lines', () => {
    assert.equal(hasGeneratedHeader('// @generated\nexport const x = 1;\n'), true);
    assert.equal(hasGeneratedHeader('// Code generated by protoc-gen-ts. DO NOT EDIT.\n'), true);
    assert.equal(hasGeneratedHeader('# Header\n# DO NOT EDIT this file manually\n'), true);

    const lateMarker = [
      ...Array.from({ length: 12 }, (_, i) => `line ${i + 1}`),
      '// DO NOT EDIT',
    ].join('\n');
    assert.equal(hasGeneratedHeader(lateMarker), false);
  });

  void it('parses and evaluates .detektiveignore globs including comments, *, **, ?, directories, and negation', () => {
    const patterns = parseDetektiveIgnore(
      [
        '# Comment line',
        '',
        '*.pb.ts',
        'generated/',
        'src/**/auto-?.ts',
        '!src/keep/auto-1.ts',
      ].join('\n'),
    );

    assert.deepEqual(patterns, [
      '*.pb.ts',
      'generated/',
      'src/**/auto-?.ts',
      '!src/keep/auto-1.ts',
    ]);

    assert.equal(matchesIgnorePatterns('proto/user.pb.ts', patterns), true);
    assert.equal(matchesIgnorePatterns('packages/api/generated/client.ts', patterns), true);
    assert.equal(matchesIgnorePatterns('src/deep/nested/auto-a.ts', patterns), true);
    assert.equal(matchesIgnorePatterns('src/deep/nested/auto-ab.ts', patterns), false);
    assert.equal(matchesIgnorePatterns('src/keep/auto-1.ts', patterns), false);
    assert.equal(matchesIgnorePatterns('src/real.ts', patterns), false);
  });

  void it('partitions files into kept and omitted via filterDiffFiles', () => {
    const entries: readonly DiffFile[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        additions: 10,
        deletions: 2,
        isBinary: false,
        isSubmodule: false,
        hunks: [],
        changedNewLines: new Set(),
        hunkLineRanges: [],
      },
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 500,
        deletions: 200,
        isBinary: false,
        isSubmodule: false,
        hunks: [],
        changedNewLines: new Set(),
        hunkLineRanges: [],
      },
      {
        path: 'src/schema.gen.ts',
        status: 'added',
        additions: 80,
        deletions: 0,
        isBinary: false,
        isSubmodule: false,
        hunks: [],
        changedNewLines: new Set(),
        hunkLineRanges: [],
      },
    ];

    const headers = new Map<string, string>([
      ['src/app.ts', 'export function run() {}\n'],
      ['src/schema.gen.ts', '// @generated by tool\nexport const s = {};\n'],
    ]);

    const result = filterDiffFiles(entries, { fileHeaders: headers });
    assert.deepEqual(
      result.kept.map((f) => f.path),
      ['src/app.ts'],
    );
    assert.deepEqual(result.omitted, [
      { path: 'pnpm-lock.yaml', reason: 'lockfile', additions: 500, deletions: 200 },
      { path: 'src/schema.gen.ts', reason: 'generated', additions: 80, deletions: 0 },
    ]);
  });
});
