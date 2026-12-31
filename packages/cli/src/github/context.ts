import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { parseUnifiedDiff, type DiffFile } from '@detektive/engine';

const execFileAsync = promisify(execFile);

const SAFE_GIT_REF_RE = /^[0-9a-zA-Z._/@^{}-]+$/;

export interface GitHubPullRequestContext {
  owner: string;
  repo: string;
  fullName: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  isDraft: boolean;
  apiUrl: string;
}

interface RawPullRequestPayload {
  pull_request?: {
    number?: unknown;
    draft?: unknown;
    base?: { sha?: unknown; ref?: unknown };
    head?: { sha?: unknown; ref?: unknown };
  };
  repository?: {
    full_name?: unknown;
  };
}

export function validateSafeGitRef(ref: string, label: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || !SAFE_GIT_REF_RE.test(trimmed)) {
    throw new Error(`Unsafe or invalid git ${label}: "${ref}".`);
  }
  return trimmed;
}

export function parseGitHubContext(
  env: NodeJS.ProcessEnv = process.env,
): GitHubPullRequestContext | null {
  const eventPath = env['GITHUB_EVENT_PATH']?.trim();
  if (!eventPath || !existsSync(eventPath)) {
    return null;
  }

  const raw = JSON.parse(readFileSync(eventPath, 'utf8')) as RawPullRequestPayload;
  const pr = raw.pull_request;
  if (!pr) {
    return null;
  }

  const repoFromEvent =
    typeof raw.repository?.full_name === 'string' ? raw.repository.full_name : undefined;
  const fullName = env['GITHUB_REPOSITORY']?.trim() ?? repoFromEvent;
  if (!fullName?.includes('/')) {
    throw new Error(
      'Unable to determine repository slug (expected GITHUB_REPOSITORY="owner/name").',
    );
  }
  const [owner, repo] = fullName.split('/', 2);
  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY value: "${fullName}".`);
  }

  if (typeof pr.number !== 'number' || !Number.isInteger(pr.number) || pr.number < 1) {
    throw new Error('GitHub event payload is missing a valid pull_request.number.');
  }
  if (typeof pr.base?.sha !== 'string' || typeof pr.head?.sha !== 'string') {
    throw new Error('GitHub event payload is missing pull_request base/head commit SHAs.');
  }

  const baseSha = validateSafeGitRef(pr.base.sha, 'baseSha');
  const headSha = validateSafeGitRef(pr.head.sha, 'headSha');
  const baseRef = typeof pr.base.ref === 'string' ? pr.base.ref : baseSha;
  const headRef = typeof pr.head.ref === 'string' ? pr.head.ref : headSha;
  const apiUrl = (env['GITHUB_API_URL']?.trim() ?? 'https://api.github.com').replace(/\/+$/, '');

  return {
    owner,
    repo,
    fullName,
    prNumber: pr.number,
    baseSha,
    headSha,
    baseRef,
    headRef,
    isDraft: Boolean(pr.draft),
    apiUrl,
  };
}

async function hasGitObject(cwd: string, sha: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensures both `baseSha` and `headSha` exist locally (GitHub's default `actions/checkout`
 * uses `fetch-depth: 1`, which omits the PR base commit).
 */
export async function ensureGitRefsAvailable(
  cwd: string,
  baseSha: string,
  headSha: string,
): Promise<void> {
  const safeBase = validateSafeGitRef(baseSha, 'baseSha');
  const safeHead = validateSafeGitRef(headSha, 'headSha');

  const missing: string[] = [];
  if (!(await hasGitObject(cwd, safeBase))) {
    missing.push(safeBase);
  }
  if (!(await hasGitObject(cwd, safeHead))) {
    missing.push(safeHead);
  }

  if (missing.length === 0) {
    return;
  }

  try {
    await execFileAsync('git', ['fetch', '--no-tags', '--depth=1', 'origin', ...missing], {
      cwd,
    });
  } catch {
    // Some remotes disallow fetching raw SHAs with --depth=1; retry unshallowed fetch.
    await execFileAsync('git', ['fetch', '--no-tags', 'origin', ...missing], { cwd });
  }
}

/**
 * Collects the three-dot unified diff matching GitHub's pull request diff hunks (3 context lines).
 */
export async function collectGitHubDiffFiles(
  cwd: string,
  baseRef: string,
  headRef: string,
): Promise<DiffFile[]> {
  const safeBase = validateSafeGitRef(baseRef, 'baseRef');
  const safeHead = validateSafeGitRef(headRef, 'headRef');
  const { stdout } = await execFileAsync(
    'git',
    ['diff', '--unified=3', '--no-color', `${safeBase}...${safeHead}`],
    { cwd, maxBuffer: 32 * 1024 * 1024 },
  );
  return parseUnifiedDiff(stdout);
}

export function writeGitHubOutputs(
  outputs: Record<string, string | number>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const outputPath = env['GITHUB_OUTPUT']?.trim();
  if (!outputPath) {
    return;
  }

  const lines: string[] = [];
  for (const [key, rawValue] of Object.entries(outputs)) {
    const value = String(rawValue);
    if (value.includes('\n') || value.includes('\r')) {
      const delimiter = `DETEKTIVE_EOF_${Date.now()}`;
      lines.push(`${key}<<${delimiter}`, value, delimiter);
    } else {
      lines.push(`${key}=${value}`);
    }
  }
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

export function writeGitHubStepSummary(
  markdown: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const summaryPath = env['GITHUB_STEP_SUMMARY']?.trim();
  if (!summaryPath) {
    return;
  }
  appendFileSync(summaryPath, `${markdown.trimEnd()}\n\n`, 'utf8');
}
