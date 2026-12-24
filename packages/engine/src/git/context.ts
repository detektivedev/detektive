import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { simpleGit } from 'simple-git';

export interface CommitIntent {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly body: string;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly likelyMechanical: boolean;
}

export interface CollectCommitIntentsOptions {
  readonly maxCommits?: number;
  readonly maxBodyChars?: number;
}

export interface GuidelineDoc {
  readonly path: string;
  readonly content: string;
  readonly truncated: boolean;
}

export interface CollectRepoGuidelinesOptions {
  readonly maxChars?: number;
}

const DEFAULT_MAX_COMMITS = 50;
const DEFAULT_MAX_BODY_CHARS = 400;
const DEFAULT_GUIDELINE_MAX_CHARS = 12_000;

const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';

const FILES_CHANGED_PATTERN = /(\d+)\s+files?\s+changed/;
const INSERTIONS_PATTERN = /(\d+)\s+insertions?\(\+\)/;
const DELETIONS_PATTERN = /(\d+)\s+deletions?\(-\)/;

const MECHANICAL_PREFIX_PATTERN =
  /^(?:style|format|fmt|lint|chore\((?:format|fmt|lint|style|deps)\)|build\(deps\))(?:\([^)]*\))?:/i;
const MECHANICAL_KEYWORD_PATTERN =
  /\b(?:prettier|eslint|biome|ruff|black|gofmt|rustfmt|clang-format|auto-?format|reformat|formatting|lint\s+fix|fix\s+lint|whitespace|sort\s+imports|organize\s+imports|codemod|bulk\s+rename|mass\s+rename|rename(?:d|s)?)\b/i;

const TRUNCATION_SUFFIX = '\n...[truncated]';

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars === 1) {
    return '…';
  }
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Heuristic classifier for mechanical commits (format/style/lint/rename commits
 * or large symmetric sweeps across many files).
 */
export function isLikelyMechanicalCommit(
  subject: string,
  filesChanged: number,
  insertions: number,
  deletions: number,
): boolean {
  if (MECHANICAL_PREFIX_PATTERN.test(subject) || MECHANICAL_KEYWORD_PATTERN.test(subject)) {
    return true;
  }

  if (filesChanged >= 10 && insertions >= 20 && deletions >= 20) {
    const larger = Math.max(insertions, deletions);
    const smaller = Math.min(insertions, deletions);
    if (smaller / larger >= 0.85) {
      return true;
    }
  }

  return false;
}

function parseShortstat(text: string): {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
} {
  const filesMatch = FILES_CHANGED_PATTERN.exec(text);
  const insMatch = INSERTIONS_PATTERN.exec(text);
  const delMatch = DELETIONS_PATTERN.exec(text);

  return {
    filesChanged: filesMatch?.[1] !== undefined ? Number.parseInt(filesMatch[1], 10) : 0,
    insertions: insMatch?.[1] !== undefined ? Number.parseInt(insMatch[1], 10) : 0,
    deletions: delMatch?.[1] !== undefined ? Number.parseInt(delMatch[1], 10) : 0,
  };
}

/**
 * Collect up to `maxCommits` (default 50) non-merge commits in `mergeBase..headSha`
 * with shortstat metrics, truncated commit bodies, and mechanical-commit tagging.
 */
export async function collectCommitIntents(
  repoRoot: string,
  mergeBase: string,
  headSha: string,
  options?: CollectCommitIntentsOptions,
): Promise<readonly CommitIntent[]> {
  if (mergeBase === headSha) {
    return [];
  }

  const maxCommits = options?.maxCommits ?? DEFAULT_MAX_COMMITS;
  const maxBodyChars = options?.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS;

  if (maxCommits <= 0) {
    return [];
  }

  const git = simpleGit({ baseDir: repoRoot });
  const raw = await git.raw([
    'log',
    '--no-merges',
    `--max-count=${maxCommits}`,
    '--shortstat',
    '--format=%x1e%H%x1f%h%x1f%s%x1f%b%x1f',
    `${mergeBase}..${headSha}`,
  ]);

  if (raw.trim().length === 0) {
    return [];
  }

  const records = raw.split(RECORD_SEP);
  const commits: CommitIntent[] = [];

  for (const record of records) {
    if (record.trim().length === 0) {
      continue;
    }

    const fields = record.split(FIELD_SEP);
    const sha = (fields[0] ?? '').trim();
    if (sha.length === 0) {
      continue;
    }

    const shortSha = (fields[1] ?? '').trim() || sha.slice(0, 7);
    const subject = (fields[2] ?? '').trim();
    const rawBody = (fields[3] ?? '').trim();
    const statSection = fields[4] ?? '';

    const body = truncateText(rawBody, maxBodyChars);
    const { filesChanged, insertions, deletions } = parseShortstat(statSection);
    const likelyMechanical = isLikelyMechanicalCommit(subject, filesChanged, insertions, deletions);

    commits.push({
      sha,
      shortSha,
      subject,
      body,
      filesChanged,
      insertions,
      deletions,
      likelyMechanical,
    });
  }

  return commits;
}

function collectScopedAgentsPaths(touchedPaths: readonly string[]): readonly string[] {
  const seen = new Set<string>();

  for (const rawPath of touchedPaths) {
    const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
    const segments = normalized
      .split('/')
      .filter((segment) => segment.length > 0 && segment !== '.');
    if (segments.some((segment) => segment === '..')) {
      continue;
    }

    // Walk ancestor directories of the touched file (excluding the filename and repo root).
    for (let depth = segments.length - 1; depth >= 1; depth -= 1) {
      const dir = segments.slice(0, depth).join('/');
      seen.add(`${dir}/AGENTS.md`);
    }
  }

  return [...seen].sort((a, b) => {
    const depthDiff = b.split('/').length - a.split('/').length;
    if (depthDiff !== 0) {
      return depthDiff;
    }
    return a.localeCompare(b);
  });
}

async function tryReadRegularFile(fullPath: string): Promise<string | undefined> {
  try {
    const info = await stat(fullPath);
    if (!info.isFile()) {
      return undefined;
    }
    const content = await readFile(fullPath, 'utf8');
    return content.trim().length > 0 ? content : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Discover and read repository review guidelines in priority order up to `maxChars`
 * (default 12,000):
 * 1. `DETEKTIVE.md`
 * 2. `.detektive/rules.md`
 * 3. `AGENTS.md` (root)
 * 4. `CLAUDE.md` (root)
 * 5. Directory-scoped `AGENTS.md` for directories touched by the PR (closest ancestors first)
 * 6. `.github/copilot-instructions.md`
 */
export async function collectRepoGuidelines(
  reviewCwd: string,
  touchedPaths: readonly string[],
  options?: CollectRepoGuidelinesOptions,
): Promise<readonly GuidelineDoc[]> {
  const maxChars = options?.maxChars ?? DEFAULT_GUIDELINE_MAX_CHARS;
  if (maxChars <= 0) {
    return [];
  }

  const scopedAgents = collectScopedAgentsPaths(touchedPaths);
  const candidateOrder: readonly string[] = [
    'DETEKTIVE.md',
    '.detektive/rules.md',
    'AGENTS.md',
    'CLAUDE.md',
    ...scopedAgents,
    '.github/copilot-instructions.md',
  ];

  const docs: GuidelineDoc[] = [];
  const visited = new Set<string>();
  let remaining = maxChars;

  for (const relPath of candidateOrder) {
    if (remaining <= 0) {
      break;
    }
    if (visited.has(relPath)) {
      continue;
    }
    visited.add(relPath);

    const fullPath = path.join(reviewCwd, relPath);
    const content = await tryReadRegularFile(fullPath);
    if (content === undefined) {
      continue;
    }

    if (content.length <= remaining) {
      docs.push({
        path: relPath,
        content,
        truncated: false,
      });
      remaining -= content.length;
    } else {
      const truncatedContent =
        remaining > TRUNCATION_SUFFIX.length
          ? `${content.slice(0, remaining - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`
          : content.slice(0, remaining);

      docs.push({
        path: relPath,
        content: truncatedContent,
        truncated: true,
      });
      break;
    }
  }

  return docs;
}
