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

export function formatInlineCommentBody(finding: Finding): string {
  const lines: string[] = [
    `${severityLabel(finding.severity)} \`${finding.rule}\` *(confidence ${finding.confidence.toFixed(2)})*`,
    '',
    finding.message,
  ];

  if (finding.rationale) {
    lines.push('', finding.rationale);
  }

  if (finding.fix) {
    const verifiedNote = finding.fix.verified ? ' (verified)' : '';
    lines.push(
      '',
      `<details><summary>Suggested fix${verifiedNote}</summary>`,
      '',
      '```diff',
      finding.fix.diff.trimEnd(),
      '```',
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
    const canSpanMultiLine =
      endLine !== undefined &&
      endLine > finding.line &&
      matchingHunk.lines.has(endLine) &&
      endLine - finding.line <= 50;

    if (canSpanMultiLine) {
      inlineComments.push({
        path: finding.path,
        start_line: finding.line,
        start_side: 'RIGHT',
        line: endLine,
        side: 'RIGHT',
        body: formatInlineCommentBody(finding),
      });
    } else {
      inlineComments.push({
        path: finding.path,
        line: finding.line,
        side: 'RIGHT',
        body: formatInlineCommentBody(finding),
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
