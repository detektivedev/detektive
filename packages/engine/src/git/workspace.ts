import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { simpleGit } from 'simple-git';

const REPO_SLUG_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const SCP_REMOTE_PATTERN = /^(?:[^@/\s]+@)?[^:/\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/;
const SUPPORTED_URL_PROTOCOLS = new Set(['https:', 'http:', 'ssh:', 'git:']);

export interface ResolvedGitRefs {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBase: string;
  readonly repoSlug?: string;
}

export interface PrepareReviewWorkspaceOptions {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
}

export interface ReviewWorkspace extends AsyncDisposable {
  readonly repoRoot: string;
  readonly reviewCwd: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBase: string;
  readonly repoSlug?: string;
  readonly isEphemeralWorktree: boolean;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Extract an "owner/name" repository slug from a Git remote URL.
 * Supports SCP-style SSH (`git@github.com:owner/repo.git`) and
 * `https://`, `http://`, `ssh://`, and `git://` URLs.
 */
export function parseRepoSlug(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (trimmed.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }

    if (!SUPPORTED_URL_PROTOCOLS.has(parsed.protocol)) {
      return undefined;
    }

    const cleanedPath = parsed.pathname
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '');

    const segments = cleanedPath.split('/').filter((segment) => segment.length > 0);
    if (segments.length < 2) {
      return undefined;
    }

    const owner = segments[segments.length - 2];
    const repo = segments[segments.length - 1];
    if (owner === undefined || repo === undefined) {
      return undefined;
    }

    const slug = `${owner}/${repo}`;
    return REPO_SLUG_PATTERN.test(slug) ? slug : undefined;
  }

  const scpMatch = SCP_REMOTE_PATTERN.exec(trimmed);
  const candidate = scpMatch?.[1];
  if (candidate === undefined) {
    return undefined;
  }

  return REPO_SLUG_PATTERN.test(candidate) ? candidate : undefined;
}

/**
 * Resolve repository root, base/head commit SHAs, three-dot merge base,
 * and optional origin repository slug.
 */
export async function resolveGitRefs(
  cwd: string,
  base: string,
  head: string,
): Promise<ResolvedGitRefs> {
  const git = simpleGit({ baseDir: cwd });

  const repoRootRaw = await git.revparse(['--show-toplevel']);
  const repoRoot = path.resolve(repoRootRaw.trim());

  const repoGit = simpleGit({ baseDir: repoRoot });

  const [baseShaRaw, headShaRaw] = await Promise.all([
    repoGit.revparse(['--verify', `${base}^{commit}`]),
    repoGit.revparse(['--verify', `${head}^{commit}`]),
  ]);

  const baseSha = baseShaRaw.trim();
  const headSha = headShaRaw.trim();

  let mergeBase = baseSha;
  try {
    const mergeBaseRaw = await repoGit.raw(['merge-base', baseSha, headSha]);
    const trimmedMergeBase = mergeBaseRaw.trim();
    if (trimmedMergeBase.length > 0) {
      mergeBase = trimmedMergeBase;
    }
  } catch {
    // Disjoint histories or shallow clone without common ancestor: fall back to baseSha.
    mergeBase = baseSha;
  }

  let repoSlug: string | undefined;
  try {
    const originUrl = await repoGit.raw(['remote', 'get-url', 'origin']);
    repoSlug = parseRepoSlug(originUrl);
  } catch {
    repoSlug = undefined;
  }

  return {
    repoRoot,
    baseSha,
    headSha,
    mergeBase,
    ...(repoSlug !== undefined ? { repoSlug } : {}),
  };
}

async function hasTrackedWorkingTreeModifications(repoRoot: string): Promise<boolean> {
  const git = simpleGit({ baseDir: repoRoot });
  const porcelain = await git.raw(['status', '--porcelain']);
  const lines = porcelain.split(/\r?\n/);

  return lines.some((line) => {
    if (line.trim().length === 0) {
      return false;
    }
    return !line.startsWith('??') && !line.startsWith('!!');
  });
}

async function resolveCurrentHeadSha(repoRoot: string): Promise<string | undefined> {
  const git = simpleGit({ baseDir: repoRoot });
  try {
    const headRaw = await git.revparse(['--verify', 'HEAD']);
    const trimmed = headRaw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Prepare a revision-safe working directory for reviewing `headSha`.
 *
 * Reuses `repoRoot` when `headSha` matches the checked-out `HEAD` and there are
 * no tracked working-tree modifications; otherwise creates a detached ephemeral
 * git worktree under `os.tmpdir()` and cleans it up in `dispose()`.
 */
export async function prepareReviewWorkspace(
  options: PrepareReviewWorkspaceOptions,
): Promise<ReviewWorkspace> {
  const refs = await resolveGitRefs(options.cwd, options.base, options.head);

  const [currentHeadSha, hasTrackedChanges] = await Promise.all([
    resolveCurrentHeadSha(refs.repoRoot),
    hasTrackedWorkingTreeModifications(refs.repoRoot),
  ]);

  const canReuseRepoRoot = currentHeadSha === refs.headSha && !hasTrackedChanges;

  if (canReuseRepoRoot) {
    const dispose = async (): Promise<void> => {
      await Promise.resolve();
    };

    return {
      repoRoot: refs.repoRoot,
      reviewCwd: refs.repoRoot,
      baseSha: refs.baseSha,
      headSha: refs.headSha,
      mergeBase: refs.mergeBase,
      ...(refs.repoSlug !== undefined ? { repoSlug: refs.repoSlug } : {}),
      isEphemeralWorktree: false,
      dispose,
      [Symbol.asyncDispose]: dispose,
    };
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'detektive-wt-'));
  const git = simpleGit({ baseDir: refs.repoRoot });

  try {
    await git.raw(['worktree', 'add', '--detach', tmpDir, refs.headSha]);
  } catch (error) {
    await rm(tmpDir, { recursive: true, force: true });
    throw error;
  }

  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;

    try {
      await git.raw(['worktree', 'remove', '--force', tmpDir]);
    } catch {
      // Worktree may already be removed externally; ensure directory cleanup below.
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  };

  return {
    repoRoot: refs.repoRoot,
    reviewCwd: tmpDir,
    baseSha: refs.baseSha,
    headSha: refs.headSha,
    mergeBase: refs.mergeBase,
    ...(refs.repoSlug !== undefined ? { repoSlug: refs.repoSlug } : {}),
    isEphemeralWorktree: true,
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}
