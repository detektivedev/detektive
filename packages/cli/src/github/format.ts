import type { DiffFile } from '@detektive/engine';
import type { Finding, ReviewResult, Severity } from '@detektive/schema';

export const FINGERPRINT_MARKER_RE = /<!--\s*detektive:fingerprint=([0-9a-f]{16,64})\s*-->/gi;
export const SUMMARY_MARKER = '<!-- detektive:summary -->';

export const FAIL_ON_MODES = ['none', 'security', 'bug', 'any'] as const;
export type FailOnMode = (typeof FAIL_ON_MODES)[number];

export const REVIEW_EVENTS = ['COMMENT', 'REQUEST_CHANGES'] as const;
export type GitHubReviewEvent = (typeof REVIEW_EVENTS)[number];

export interface GitHubInlineComment {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
}

export interface DiffHunkRange {
  startLine: number;
  endLine: number;
  lines: Set<number>;
}

export type DiffLineIndex = Map<string, DiffHunkRange[]>;

export interface PartitionedFindings {
  inlineComments: GitHubInlineComment[];
  bodyFindings: Finding[];
  skippedDuplicateCount: number;
}

export interface FormatInlineCommentOptions {
  /**
   * Whether the GitHub inline comment's line range matches the finding's full `line..endLine`
   * span and can safely render a native GitHub `suggestion` block. Defaults to `true`.
   */
  allowSuggestion?: boolean;
  /** 1-based starting line of the GitHub inline comment. Defaults to `finding.line`. */
  commentStartLine?: number;
  /**
   * Inclusive number of lines covered by the GitHub inline comment (`1` for single-line,
   * `endLine - startLine + 1` for multi-line). Defaults to the finding's line span.
   */
  commentLineSpan?: number;
}

export type ResolvedGitHubFix =
  { kind: 'suggestion'; code: string } | { kind: 'fallback'; lang: 'diff' | ''; content: string };

const OPENING_FENCE_RE = /^(`{3,}|~{3,})([^\s`]*)(?:[ \t][^`]*)?$/;
const DIFF_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const DIFF_META_PREFIXES = [
  'index ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'similarity index ',
  'dissimilarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
] as const;

export function isFailOnMode(value: string): value is FailOnMode {
  return (FAIL_ON_MODES as readonly string[]).includes(value);
}

export function isGitHubReviewEvent(value: string): value is GitHubReviewEvent {
  return (REVIEW_EVENTS as readonly string[]).includes(value);
}

export function extractPostedFingerprints(commentBodies: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const body of commentBodies) {
    FINGERPRINT_MARKER_RE.lastIndex = 0;
    let match = FINGERPRINT_MARKER_RE.exec(body);
    while (match !== null) {
      const fp = match[1]?.toLowerCase();
      if (fp) {
        found.add(fp);
      }
      match = FINGERPRINT_MARKER_RE.exec(body);
    }
  }
  return found;
}

/**
 * Indexes right-side (new file) line numbers per diff hunk so we only send inline PR comments
 * on lines GitHub's Pull Request Reviews API actually accepts (preventing 422 errors).
 */
export function buildDiffLineIndex(files: readonly DiffFile[]): DiffLineIndex {
  const index: DiffLineIndex = new Map();
  for (const file of files) {
    const hunkRanges: DiffHunkRange[] = [];
    for (const hunk of file.hunks) {
      const lines = new Set<number>();
      let minLine = Number.POSITIVE_INFINITY;
      let maxLine = 0;
      for (const diffLine of hunk.lines) {
        if (diffLine.kind !== 'del' && diffLine.newLine !== null) {
          lines.add(diffLine.newLine);
          if (diffLine.newLine < minLine) minLine = diffLine.newLine;
          if (diffLine.newLine > maxLine) maxLine = diffLine.newLine;
        }
      }
      if (lines.size > 0) {
        hunkRanges.push({ startLine: minLine, endLine: maxLine, lines });
      }
    }
    if (hunkRanges.length > 0) {
      index.set(file.path, hunkRanges);
    }
  }
  return index;
}

function severityLabel(severity: Severity): string {
  switch (severity) {
    case 'security':
      return '**[security]**';
    case 'bug':
      return '**[bug]**';
    case 'maintainability':
      return '**[maintainability]**';
    case 'nit':
      return '**[nit]**';
  }
}

function normalizeRepoPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

function parseDiffHeaderPath(rawPath: string, prefix: 'a/' | 'b/'): string {
  const withoutTimestamp = rawPath.split('\t')[0]?.trim() ?? '';
  const unquoted =
    withoutTimestamp.startsWith('"') &&
    withoutTimestamp.endsWith('"') &&
    withoutTimestamp.length >= 2
      ? withoutTimestamp.slice(1, -1)
      : withoutTimestamp;
  if (unquoted === '/dev/null') {
    return '/dev/null';
  }
  const stripped = unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
  return normalizeRepoPath(stripped);
}

function computeBacktickFence(content: string): string {
  let maxRun = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

type UnwrapFenceResult =
  { kind: 'none' } | { kind: 'single'; lang: string; body: string } | { kind: 'multi-block' };

function unwrapMarkdownFence(input: string): UnwrapFenceResult {
  const lines = input.split('\n');
  if (lines.length < 2) {
    return { kind: 'none' };
  }
  const firstLine = lines[0] ?? '';
  const openMatch = OPENING_FENCE_RE.exec(firstLine);
  if (!openMatch?.[1]) {
    return { kind: 'none' };
  }
  const fenceToken = openMatch[1];
  const fenceChar = fenceToken[0] ?? '`';
  const fenceLen = fenceToken.length;
  const lang = (openMatch[2] ?? '').toLowerCase();
  const closingRe = new RegExp(`^\\${fenceChar}{${fenceLen},}[ \\t]*$`);

  for (let i = 1; i < lines.length - 1; i += 1) {
    if (closingRe.test(lines[i] ?? '')) {
      return { kind: 'multi-block' };
    }
  }

  const lastLine = lines[lines.length - 1] ?? '';
  if (!closingRe.test(lastLine)) {
    return { kind: 'none' };
  }

  return { kind: 'single', lang, body: lines.slice(1, -1).join('\n') };
}

interface ParsedHunkEntry {
  kind: 'context' | 'del' | 'add';
  text: string;
}

function hasFileHeaderPair(lines: readonly string[]): boolean {
  for (let i = 0; i < lines.length - 1; i += 1) {
    if ((lines[i] ?? '').startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ ')) {
      return true;
    }
  }
  return false;
}

function isHeaderlessDiffHunk(lines: readonly string[], explicitDiffFence: boolean): boolean {
  let hasRemove = false;
  let hasAdd = false;

  for (const line of lines) {
    if (line === '\\ No newline at end of file') {
      continue;
    }
    if (line.startsWith('-')) {
      if (!line.startsWith('--') || explicitDiffFence) {
        hasRemove = true;
      }
      continue;
    }
    if (line.startsWith('+')) {
      if (!line.startsWith('++') || explicitDiffFence) {
        hasAdd = true;
      }
      continue;
    }
    if (line.startsWith(' ') || line === '') {
      continue;
    }
    return false;
  }

  return explicitDiffFence ? hasRemove || hasAdd : hasRemove && hasAdd;
}

function extractSuggestionFromUnifiedDiff(
  content: string,
  opts: {
    findingPath: string;
    commentStartLine: number;
    commentLineSpan: number;
    explicitDiffFence: boolean;
  },
): { matched: true; code: string } | { matched: false; isDiff: boolean } {
  const lines = content.split('\n');
  const hasExplicitHeaders =
    lines.some((l) => l.startsWith('diff --git ')) ||
    lines.some((l) => DIFF_HUNK_HEADER_RE.test(l)) ||
    hasFileHeaderPair(lines);

  if (!hasExplicitHeaders && !isHeaderlessDiffHunk(lines, opts.explicitDiffFence)) {
    return { matched: false, isDiff: false };
  }

  let diffGitCount = 0;
  let fileHeaderCount = 0;
  let targetPath: string | undefined;
  let hunkOldStart: number | undefined;
  let inHunk = !hasExplicitHeaders;
  const hunkLines: ParsedHunkEntry[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';

    if (!inHunk) {
      if (line.startsWith('diff --git ')) {
        diffGitCount += 1;
        if (diffGitCount > 1) {
          return { matched: false, isDiff: true };
        }
        continue;
      }
      if (DIFF_META_PREFIXES.some((prefix) => line.startsWith(prefix))) {
        continue;
      }
      if (line.startsWith('--- ')) {
        fileHeaderCount += 1;
        if (fileHeaderCount > 1) {
          return { matched: false, isDiff: true };
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        targetPath = parseDiffHeaderPath(line.slice(4), 'b/');
        continue;
      }
      const hunkMatch = DIFF_HUNK_HEADER_RE.exec(line);
      if (hunkMatch?.[1] !== undefined) {
        hunkOldStart = Number.parseInt(hunkMatch[1], 10);
        inHunk = true;
        continue;
      }
      return { matched: false, isDiff: true };
    }

    if (
      line.startsWith('diff --git ') ||
      DIFF_HUNK_HEADER_RE.test(line) ||
      (hasExplicitHeaders && line.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ '))
    ) {
      // Multi-file or multi-hunk unified diff cannot map to a single GitHub suggestion block.
      return { matched: false, isDiff: true };
    }
    if (line === '\\ No newline at end of file') {
      continue;
    }
    if (line.startsWith('+')) {
      hunkLines.push({ kind: 'add', text: line.slice(1) });
      continue;
    }
    if (line.startsWith('-')) {
      hunkLines.push({ kind: 'del', text: line.slice(1) });
      continue;
    }
    if (line.startsWith(' ')) {
      hunkLines.push({ kind: 'context', text: line.slice(1) });
      continue;
    }
    if (line === '') {
      hunkLines.push({ kind: 'context', text: '' });
      continue;
    }
    return { matched: false, isDiff: true };
  }

  if (targetPath !== undefined && targetPath !== normalizeRepoPath(opts.findingPath)) {
    return { matched: false, isDiff: true };
  }

  if (hunkLines.length === 0) {
    return { matched: false, isDiff: true };
  }

  const commentEndLine = opts.commentStartLine + opts.commentLineSpan - 1;

  if (hunkOldStart !== undefined) {
    let curOld = hunkOldStart;
    const annotated = hunkLines.map((entry) => {
      if (entry.kind === 'context' || entry.kind === 'del') {
        const oldLine = curOld;
        curOld += 1;
        return { ...entry, oldLine };
      }
      return { ...entry, oldLine: null };
    });

    let startIdx = 0;
    while (startIdx < annotated.length) {
      const entry = annotated[startIdx];
      if (
        entry?.kind === 'context' &&
        entry.oldLine !== null &&
        entry.oldLine < opts.commentStartLine
      ) {
        startIdx += 1;
      } else {
        break;
      }
    }

    let endIdx = annotated.length;
    while (endIdx > startIdx) {
      const entry = annotated[endIdx - 1];
      if (entry?.kind === 'context' && entry.oldLine !== null && entry.oldLine > commentEndLine) {
        endIdx -= 1;
      } else {
        break;
      }
    }

    const sliced = annotated.slice(startIdx, endIdx);
    const oldLines = sliced
      .map((entry) => entry.oldLine)
      .filter((lineNo): lineNo is number => lineNo !== null);

    if (
      oldLines.length === 0 ||
      oldLines[0] !== opts.commentStartLine ||
      oldLines[oldLines.length - 1] !== commentEndLine
    ) {
      return { matched: false, isDiff: true };
    }

    const code = sliced
      .filter((entry) => entry.kind === 'context' || entry.kind === 'add')
      .map((entry) => entry.text)
      .join('\n');
    return { matched: true, code };
  }

  // Headerless diff hunk: align original line count against the commented line span.
  let slice = hunkLines;
  let oldCount = slice.filter((entry) => entry.kind === 'context' || entry.kind === 'del').length;

  if (oldCount > opts.commentLineSpan) {
    let startIdx = 0;
    while (startIdx < slice.length && slice[startIdx]?.kind === 'context') {
      startIdx += 1;
    }
    let endIdx = slice.length;
    while (endIdx > startIdx && slice[endIdx - 1]?.kind === 'context') {
      endIdx -= 1;
    }
    slice = slice.slice(startIdx, endIdx);
    oldCount = slice.filter((entry) => entry.kind === 'context' || entry.kind === 'del').length;
  }

  if (oldCount !== opts.commentLineSpan) {
    return { matched: false, isDiff: true };
  }

  const code = slice
    .filter((entry) => entry.kind === 'context' || entry.kind === 'add')
    .map((entry) => entry.text)
    .join('\n');
  return { matched: true, code };
}

/**
 * Resolves a finding's `fix.diff` into either a native GitHub `suggestion` block
 * (which renders GitHub's "Commit suggestion" button) or a safe fallback code/diff block
 * when the fix cannot be cleanly applied to the commented line range.
 */
export function resolveGitHubFixRender(
  finding: Finding,
  options?: FormatInlineCommentOptions,
): ResolvedGitHubFix | null {
  if (!finding.fix) {
    return null;
  }

  const allowSuggestion = options?.allowSuggestion ?? true;
  const commentStartLine = options?.commentStartLine ?? finding.line;
  const defaultSpan =
    finding.endLine !== undefined && finding.endLine > finding.line
      ? finding.endLine - finding.line + 1
      : 1;
  const commentLineSpan = options?.commentLineSpan ?? defaultSpan;

  const normalized = finding.fix.diff.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const unwrapped = unwrapMarkdownFence(normalized);
  if (unwrapped.kind === 'multi-block') {
    return { kind: 'fallback', lang: '', content: normalized };
  }

  const body = unwrapped.kind === 'single' ? unwrapped.body : normalized;
  const explicitSuggestionFence = unwrapped.kind === 'single' && unwrapped.lang === 'suggestion';
  const explicitDiffFence =
    unwrapped.kind === 'single' && (unwrapped.lang === 'diff' || unwrapped.lang === 'patch');

  if (!explicitSuggestionFence && body.trim().length === 0) {
    return null;
  }

  if (!allowSuggestion) {
    const diffProbe = extractSuggestionFromUnifiedDiff(body, {
      findingPath: finding.path,
      commentStartLine,
      commentLineSpan,
      explicitDiffFence,
    });
    const isDiff = explicitDiffFence || diffProbe.matched || diffProbe.isDiff;
    return { kind: 'fallback', lang: isDiff ? 'diff' : '', content: body };
  }

  if (explicitSuggestionFence) {
    return { kind: 'suggestion', code: body };
  }

  const diffAttempt = extractSuggestionFromUnifiedDiff(body, {
    findingPath: finding.path,
    commentStartLine,
    commentLineSpan,
    explicitDiffFence,
  });
  if (diffAttempt.matched) {
    return { kind: 'suggestion', code: diffAttempt.code };
  }
  if (diffAttempt.isDiff || explicitDiffFence) {
    return { kind: 'fallback', lang: 'diff', content: body };
  }

  return { kind: 'suggestion', code: body };
}

export function formatInlineCommentBody(
  finding: Finding,
  options?: FormatInlineCommentOptions,
): string {
  const lines: string[] = [
    `${severityLabel(finding.severity)} \`${finding.rule}\` *(confidence ${finding.confidence.toFixed(2)})*`,
    '',
    finding.message,
  ];

  if (finding.rationale) {
    lines.push('', finding.rationale);
  }

  const resolvedFix = resolveGitHubFixRender(finding, options);
  if (resolvedFix?.kind === 'suggestion') {
    const fence = computeBacktickFence(resolvedFix.code);
    if (finding.fix?.verified) {
      lines.push('', '**Suggested fix** *(verified)*:');
    }
    lines.push(
      '',
      `${fence}suggestion`,
      ...(resolvedFix.code.length > 0 ? [resolvedFix.code] : []),
      fence,
    );
  } else if (resolvedFix?.kind === 'fallback') {
    const verifiedNote = finding.fix?.verified ? ' (verified)' : '';
    const fence = computeBacktickFence(resolvedFix.content);
    lines.push(
      '',
      `<details><summary>Suggested fix${verifiedNote}</summary>`,
      '',
      `${fence}${resolvedFix.lang}`,
      resolvedFix.content,
      fence,
      '</details>',
    );
  }

  lines.push(
    '',
    `<sub>Suppress inline with <code>// detektive-disable-next-line ${finding.rule}: &lt;reason&gt;</code></sub>`,
    `<!-- detektive:fingerprint=${finding.fingerprint} -->`,
  );

  return lines.join('\n');
}

export function partitionReviewFindings(
  findings: readonly Finding[],
  diffLineIndex: DiffLineIndex,
  alreadyPostedFingerprints: ReadonlySet<string>,
): PartitionedFindings {
  const inlineComments: GitHubInlineComment[] = [];
  const bodyFindings: Finding[] = [];
  let skippedDuplicateCount = 0;

  for (const finding of findings) {
    if (finding.suppressed) {
      continue;
    }
    if (alreadyPostedFingerprints.has(finding.fingerprint.toLowerCase())) {
      skippedDuplicateCount += 1;
      continue;
    }

    const hunks = diffLineIndex.get(finding.path);
    const matchingHunk = hunks?.find((hunk) => hunk.lines.has(finding.line));

    if (!matchingHunk) {
      bodyFindings.push(finding);
      continue;
    }

    const endLine = finding.endLine;
    const isMultiLineFinding = endLine !== undefined && endLine > finding.line;
    const canSpanMultiLine =
      isMultiLineFinding && matchingHunk.lines.has(endLine) && endLine - finding.line <= 50;

    if (canSpanMultiLine) {
      inlineComments.push({
        path: finding.path,
        start_line: finding.line,
        start_side: 'RIGHT',
        line: endLine,
        side: 'RIGHT',
        body: formatInlineCommentBody(finding, {
          allowSuggestion: true,
          commentStartLine: finding.line,
          commentLineSpan: endLine - finding.line + 1,
        }),
      });
    } else {
      inlineComments.push({
        path: finding.path,
        line: finding.line,
        side: 'RIGHT',
        body: formatInlineCommentBody(finding, {
          // If a multi-line finding had to be downgraded to a single line, applying its
          // multi-line replacement as a single-line GitHub suggestion would duplicate lines.
          allowSuggestion: !isMultiLineFinding,
          commentStartLine: finding.line,
          commentLineSpan: 1,
        }),
      });
    }
  }

  return { inlineComments, bodyFindings, skippedDuplicateCount };
}

export function formatReviewSummaryBody(
  result: ReviewResult,
  options: {
    inlineCount: number;
    bodyFindings: readonly Finding[];
    mode: string;
  },
): string {
  const totalNew = options.inlineCount + options.bodyFindings.length;
  const header =
    totalNew === 0
      ? '### Detektive Review — No findings above confidence floor'
      : `### Detektive Review — ${totalNew} ${totalNew === 1 ? 'finding' : 'findings'}`;

  const lines: string[] = [header, ''];

  const metaParts = [
    `mode: \`${options.mode}\``,
    `confidence >= ${result.metrics.confidenceFloor.toFixed(2)}`,
    `budget: ${result.metrics.budget}`,
  ];
  if (result.metrics.suppressed > 0) {
    metaParts.push(`suppressed: ${result.metrics.suppressed}`);
  }
  if (result.metrics.model) {
    metaParts.push(`model: \`${result.metrics.model}\``);
  }
  lines.push(`<sub>${metaParts.join(' · ')}</sub>`);

  if (options.bodyFindings.length > 0) {
    lines.push('', '#### Findings outside diff hunks', '');
    for (const finding of options.bodyFindings) {
      const loc =
        finding.endLine && finding.endLine > finding.line
          ? `${finding.path}:${finding.line}-${finding.endLine}`
          : `${finding.path}:${finding.line}`;
      lines.push(
        `- ${severityLabel(finding.severity)} \`${loc}\` (\`${finding.rule}\`, conf ${finding.confidence.toFixed(2)}): ${finding.message}`,
      );
      lines.push(`  <!-- detektive:fingerprint=${finding.fingerprint} -->`);
    }
  }

  lines.push('', SUMMARY_MARKER);
  return lines.join('\n');
}

export function formatStepSummaryMarkdown(
  result: ReviewResult,
  stats: {
    mode: string;
    harness: string;
    postedNew: number;
    skippedDuplicates: number;
    tokens?: number;
    durationMs?: number;
    skippedDraft?: boolean;
  },
): string {
  if (stats.skippedDraft) {
    return ['## Detektive Review', '', 'Skipped review because this pull request is a draft.'].join(
      '\n',
    );
  }

  const activeFindings = result.findings.filter((f) => !f.suppressed);
  const lines: string[] = [
    '## Detektive Review',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Repository | \`${result.repo}\` #${result.pr} |`,
    `| Mode | \`${stats.mode}\` |`,
    `| Harness / Model | \`${stats.harness}\`${result.metrics.model ? ` (\`${result.metrics.model}\`)` : ''} |`,
    `| Active findings | ${activeFindings.length} |`,
    `| New PR comments posted | ${stats.postedNew} |`,
    `| Suppressed | ${result.metrics.suppressed} |`,
  ];

  if (stats.skippedDuplicates > 0) {
    lines.push(`| Already posted (deduplicated) | ${stats.skippedDuplicates} |`);
  }
  if (stats.tokens !== undefined) {
    lines.push(`| Tokens used | ${stats.tokens.toLocaleString('en-US')} |`);
  }
  if (stats.durationMs !== undefined) {
    lines.push(`| Duration | ${(stats.durationMs / 1000).toFixed(1)}s |`);
  }

  if (activeFindings.length > 0) {
    lines.push(
      '',
      '### Findings',
      '',
      '| Severity | Location | Rule | Confidence | Message |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const finding of activeFindings) {
      const loc =
        finding.endLine && finding.endLine > finding.line
          ? `${finding.path}:${finding.line}-${finding.endLine}`
          : `${finding.path}:${finding.line}`;
      const escapedMsg = finding.message.replaceAll('|', '\\|').replaceAll('\n', ' ');
      lines.push(
        `| \`${finding.severity}\` | \`${loc}\` | \`${finding.rule}\` | ${finding.confidence.toFixed(2)} | ${escapedMsg} |`,
      );
    }
  } else {
    lines.push('', 'No findings above the confidence floor.');
  }

  return lines.join('\n');
}

export function countBlockingFindings(findings: readonly Finding[]): number {
  return findings.filter(
    (f) => !f.suppressed && (f.severity === 'security' || f.severity === 'bug'),
  ).length;
}

export function shouldFailBuild(findings: readonly Finding[], failOn: FailOnMode): boolean {
  if (failOn === 'none') {
    return false;
  }
  const active = findings.filter((f) => !f.suppressed);
  switch (failOn) {
    case 'security':
      return active.some((f) => f.severity === 'security');
    case 'bug':
      return active.some((f) => f.severity === 'security' || f.severity === 'bug');
    case 'any':
      return active.length > 0;
  }
}
