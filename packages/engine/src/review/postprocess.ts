import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseInlineDisable, type Finding, type Severity } from '@detektive/schema';
import { computeFingerprint } from '@detektive/schema/node';
import type { DiffFile } from '../git/diff.js';
import type { CandidateFinding } from './types.js';

const SEVERITY_RANK: Record<Severity, number> = {
  security: 4,
  bug: 3,
  maintainability: 2,
  nit: 1,
};

export interface PostProcessOptions {
  readonly reviewCwd: string;
  readonly diffFiles: readonly DiffFile[];
  readonly budget: number;
  readonly confidenceFloor: number;
  /** When true, drops findings whose codeQuote cannot be matched in the HEAD file. */
  readonly strictQuoteSnapping?: boolean;
  /** When true, enforces hunk-proximity filtering around changed hunks. */
  readonly enforceHunkProximity?: boolean;
  /** Allowed line distance from any modified hunk in the same file (default 20). */
  readonly hunkProximityLines?: number;
}

export interface PostProcessResult {
  readonly findings: readonly Finding[];
  readonly postedCount: number;
  readonly suppressedCount: number;
  readonly droppedByAnchor: number;
  readonly droppedByProximity: number;
  readonly droppedByConfidence: number;
  readonly droppedByDedup: number;
  readonly droppedByBudget: number;
}

function normalizePath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

export function sanitizeRuleId(rawRule: string): string {
  const cleaned = rawRule
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : 'correctness/logic-error';
}

function normalizeWhitespace(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

function normalizeFixDiff(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  if (normalized.trim().length === 0 || normalized.length > 131_072) {
    return undefined;
  }
  return normalized;
}

function snapCodeQuoteToLines(
  fileLines: readonly string[],
  codeQuote: string,
  claimedLine: number,
  claimedEndLine: number,
): { line: number; endLine: number; matched: boolean; snippet: string } {
  const quoteLines = codeQuote
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\d+\s*[:|]\s?/, ''))
    .map((l) => normalizeWhitespace(l))
    .filter((l) => l.length > 0);

  if (quoteLines.length === 0 || fileLines.length === 0) {
    const clampedStart = Math.min(Math.max(1, claimedLine), Math.max(1, fileLines.length));
    const clampedEnd = Math.min(
      Math.max(clampedStart, claimedEndLine),
      Math.max(1, fileLines.length),
    );
    return {
      line: clampedStart,
      endLine: clampedEnd,
      matched: false,
      snippet: fileLines.slice(clampedStart - 1, clampedEnd).join('\n'),
    };
  }

  const normalizedFile = fileLines.map(normalizeWhitespace);
  const firstQuote = quoteLines[0] ?? '';

  // 1. Try exact multi-line normalized match nearest to claimedLine
  let bestStart: number | undefined;
  let bestDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i <= normalizedFile.length - quoteLines.length; i += 1) {
    let allMatch = true;
    for (let j = 0; j < quoteLines.length; j += 1) {
      const target = normalizedFile[i + j] ?? '';
      const q = quoteLines[j] ?? '';
      if (!target.includes(q)) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      const candidateLine = i + 1;
      const dist = Math.abs(candidateLine - claimedLine);
      if (dist < bestDist) {
        bestDist = dist;
        bestStart = candidateLine;
      }
    }
  }

  if (bestStart !== undefined) {
    const endLine = Math.min(fileLines.length, bestStart + quoteLines.length - 1);
    return {
      line: bestStart,
      endLine,
      matched: true,
      snippet: fileLines.slice(bestStart - 1, endLine).join('\n'),
    };
  }

  // 2. Fallback: match first non-trivial quote line nearest to claimedLine
  if (firstQuote.length >= 4) {
    for (let i = 0; i < normalizedFile.length; i += 1) {
      if ((normalizedFile[i] ?? '').includes(firstQuote)) {
        const candidateLine = i + 1;
        const dist = Math.abs(candidateLine - claimedLine);
        if (dist < bestDist) {
          bestDist = dist;
          bestStart = candidateLine;
        }
      }
    }
  }

  if (bestStart !== undefined) {
    const span = Math.max(0, claimedEndLine - claimedLine);
    const endLine = Math.min(fileLines.length, bestStart + Math.min(span, 20));
    return {
      line: bestStart,
      endLine,
      matched: true,
      snippet: fileLines.slice(bestStart - 1, endLine).join('\n'),
    };
  }

  const clampedStart = Math.min(Math.max(1, claimedLine), fileLines.length);
  const clampedEnd = Math.min(Math.max(clampedStart, claimedEndLine), fileLines.length);
  return {
    line: clampedStart,
    endLine: clampedEnd,
    matched: false,
    snippet: fileLines.slice(clampedStart - 1, clampedEnd).join('\n'),
  };
}

function isWithinHunkProximity(
  diffFile: DiffFile,
  line: number,
  endLine: number,
  proximity: number,
): boolean {
  if (diffFile.hunkLineRanges.length === 0) {
    return true;
  }
  for (const [hunkStart, hunkEnd] of diffFile.hunkLineRanges) {
    if (endLine >= hunkStart - proximity && line <= hunkEnd + proximity) {
      return true;
    }
  }
  return false;
}

function checkInlineSuppression(
  fileLines: readonly string[],
  line: number,
  rule: string,
): string | undefined {
  const currentLineText = fileLines[line - 1];
  if (currentLineText !== undefined) {
    const currentDisable = parseInlineDisable(currentLineText);
    if (
      currentDisable &&
      !currentDisable.nextLine &&
      (currentDisable.rule === '*' || currentDisable.rule === rule)
    ) {
      return currentDisable.reason;
    }
  }

  const prevLineText = fileLines[line - 2];
  if (prevLineText !== undefined) {
    const prevDisable = parseInlineDisable(prevLineText);
    if (
      prevDisable &&
      prevDisable.nextLine &&
      (prevDisable.rule === '*' || prevDisable.rule === rule)
    ) {
      return prevDisable.reason;
    }
  }

  return undefined;
}

function messageWords(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) {
    if (b.has(w)) shared += 1;
  }
  return shared / (a.size + b.size - shared);
}

/**
 * Stage 4 deterministic post-processing pipeline:
 * quote snapping, hunk proximity check, deduplication, SHA-256 fingerprinting,
 * inline suppression detection, confidence gating, and severity-weighted budgeting.
 */
export async function postProcessCandidates(
  candidates: readonly CandidateFinding[],
  options: PostProcessOptions,
): Promise<PostProcessResult> {
  const strictQuoteSnapping = options.strictQuoteSnapping ?? true;
  const enforceHunkProximity = options.enforceHunkProximity ?? true;
  const hunkProximityLines = options.hunkProximityLines ?? 20;

  const diffByPath = new Map<string, DiffFile>();
  for (const f of options.diffFiles) {
    diffByPath.set(normalizePath(f.path), f);
  }

  const fileLinesCache = new Map<string, string[] | null>();
  async function getFileLines(relPath: string): Promise<string[] | null> {
    if (fileLinesCache.has(relPath)) {
      return fileLinesCache.get(relPath) ?? null;
    }
    const absPath = path.resolve(options.reviewCwd, relPath);
    const relCheck = path.relative(options.reviewCwd, absPath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      fileLinesCache.set(relPath, null);
      return null;
    }
    try {
      const content = await readFile(absPath, 'utf8');
      const lines = content.split(/\r?\n/);
      fileLinesCache.set(relPath, lines);
      return lines;
    } catch {
      fileLinesCache.set(relPath, null);
      return null;
    }
  }

  let droppedByAnchor = 0;
  let droppedByProximity = 0;
  let droppedByConfidence = 0;
  let droppedByDedup = 0;

  interface StagedFinding {
    readonly rule: string;
    readonly severity: Severity;
    readonly category: Finding['category'];
    readonly path: string;
    readonly line: number;
    readonly endLine: number;
    readonly message: string;
    readonly rationale: string | undefined;
    readonly confidence: number;
    readonly fingerprint: string;
    readonly fixDiff: string | undefined;
    readonly suppressed: boolean;
    readonly suppressedReason: string | undefined;
  }

  const staged: StagedFinding[] = [];

  for (const candidate of candidates) {
    if (candidate.confidence < options.confidenceFloor) {
      droppedByConfidence += 1;
      continue;
    }

    const normPath = normalizePath(candidate.path);
    const fileLines = await getFileLines(normPath);
    if (!fileLines || fileLines.length === 0) {
      droppedByAnchor += 1;
      continue;
    }

    const claimedEnd = Math.max(candidate.line, candidate.endLine ?? candidate.line);
    const snapped = snapCodeQuoteToLines(
      fileLines,
      candidate.codeQuote,
      candidate.line,
      claimedEnd,
    );
    if (strictQuoteSnapping && !snapped.matched) {
      droppedByAnchor += 1;
      continue;
    }

    const diffFile = diffByPath.get(normPath);
    if (enforceHunkProximity) {
      if (
        !diffFile ||
        !isWithinHunkProximity(diffFile, snapped.line, snapped.endLine, hunkProximityLines)
      ) {
        droppedByProximity += 1;
        continue;
      }
    }

    const rule = sanitizeRuleId(candidate.rule);
    const snippetForFp = snapped.snippet.trim().length > 0 ? snapped.snippet : candidate.codeQuote;
    const fingerprint = computeFingerprint({ rule, path: normPath, code: snippetForFp });
    const suppressedReason = checkInlineSuppression(fileLines, snapped.line, rule);

    staged.push({
      rule,
      severity: candidate.severity,
      category: candidate.category,
      path: normPath,
      line: snapped.line,
      endLine: snapped.endLine,
      message: candidate.message.trim().slice(0, 4096),
      rationale: candidate.rationale?.trim().slice(0, 8192),
      confidence: Math.min(1, Math.max(0, candidate.confidence)),
      fingerprint,
      fixDiff:
        snapped.endLine - snapped.line === claimedEnd - candidate.line
          ? normalizeFixDiff(candidate.fixDiff)
          : undefined,
      suppressed: suppressedReason !== undefined,
      suppressedReason,
    });
  }

  // Sort by severity then confidence before deduplicating so we retain the strongest finding
  staged.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    return b.confidence - a.confidence;
  });

  // Deduplicate overlapping line ranges on the same file only when they describe the same defect
  // (exact fingerprint match, or overlapping lines ±3 with high lexical similarity >= 0.45).
  // Distinct bugs on adjacent lines are preserved.
  const deduped: { item: StagedFinding; words: Set<string> }[] = [];
  for (const item of staged) {
    const words = messageWords(`${item.message} ${item.rationale ?? ''}`);
    const overlapsExisting = deduped.some(
      ({ item: existing, words: existingWords }) =>
        existing.path === item.path &&
        (existing.fingerprint === item.fingerprint ||
          (item.line <= existing.endLine + 3 &&
            item.endLine >= existing.line - 3 &&
            jaccardSimilarity(existingWords, words) >= 0.45)),
    );
    if (overlapsExisting) {
      droppedByDedup += 1;
      continue;
    }
    deduped.push({ item, words });
  }

  const dedupedItems = deduped.map((entry) => entry.item);
  const suppressedItems = dedupedItems.filter((item) => item.suppressed);
  const activeItems = dedupedItems.filter((item) => !item.suppressed);
  const budgetedActive = activeItems.slice(0, Math.max(0, options.budget));
  const droppedByBudget = Math.max(0, activeItems.length - budgetedActive.length);

  const finalItems = [...budgetedActive, ...suppressedItems];
  const findings: Finding[] = finalItems.map((item) => ({
    id: `fnd_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    rule: item.rule,
    severity: item.severity,
    ...(item.category !== undefined ? { category: item.category } : {}),
    confidence: item.confidence,
    path: item.path,
    line: item.line,
    ...(item.endLine > item.line ? { endLine: item.endLine } : {}),
    message: item.message,
    ...(item.rationale !== undefined && item.rationale.length > 0
      ? { rationale: item.rationale }
      : {}),
    fingerprint: item.fingerprint,
    ...(item.fixDiff !== undefined && item.fixDiff.length > 0
      ? { fix: { diff: item.fixDiff, verified: false } }
      : {}),
    suppressed: item.suppressed,
    ...(item.suppressedReason !== undefined ? { suppressedReason: item.suppressedReason } : {}),
  }));

  return {
    findings,
    postedCount: budgetedActive.length,
    suppressedCount: suppressedItems.length,
    droppedByAnchor,
    droppedByProximity,
    droppedByConfidence,
    droppedByDedup,
    droppedByBudget,
  };
}
