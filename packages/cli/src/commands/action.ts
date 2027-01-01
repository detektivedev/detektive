import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Command } from 'commander';
import pc from 'picocolors';
import { isReviewMode, REVIEW_MODES, runReviewEngine, type ReviewMode } from '@detektive/engine';
import { listHarnesses } from '@detektive/llm';
import { SCHEMA_VERSION, type ReviewResult } from '@detektive/schema';
import {
  createPullRequestReview,
  listPullRequestReviewCommentBodies,
  type FetchLike,
} from '../github/api.js';
import { ingestReviewToBackend, lookupBackendSuppressions } from '../github/backend.js';
import {
  collectGitHubDiffFiles,
  ensureGitRefsAvailable,
  parseGitHubContext,
  writeGitHubOutputs,
  writeGitHubStepSummary,
  type GitHubPullRequestContext,
} from '../github/context.js';
import { requestGitHubOidcToken } from '../github/oidc.js';
import {
  buildDiffLineIndex,
  countBlockingFindings,
  extractPostedFingerprints,
  FAIL_ON_MODES,
  formatReviewSummaryBody,
  formatStepSummaryMarkdown,
  isFailOnMode,
  isGitHubReviewEvent,
  partitionReviewFindings,
  REVIEW_EVENTS,
  shouldFailBuild,
  type FailOnMode,
  type GitHubReviewEvent,
} from '../github/format.js';
import {
  createReviewHarness,
  DEFAULT_DETEKTIVE_MODEL,
  OPENCODE_MODES,
  PERMISSION_MODES,
  type HarnessCliOptions,
} from '../harness.js';

export interface ActionCliOptions extends Partial<HarnessCliOptions> {
  base?: string;
  head?: string;
  repo?: string;
  pr?: string;
  mode?: string;
  budget?: string;
  confidence?: string;
  reviewEvent?: string;
  failOn?: string;
  skipDraft?: boolean;
  commentOnClean?: boolean;
  githubToken?: string;
  detektiveUrl?: string;
  detektiveToken?: string;
  useOidc?: boolean;
  strictBackend?: boolean;
  resultPath?: string;
  cwd?: string;
  dryRun?: boolean;
}

export interface ActionExecutionDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  runEngine?: typeof runReviewEngine;
  collectDiffFilesImpl?: typeof collectGitHubDiffFiles;
  ensureRefsImpl?: typeof ensureGitRefsAvailable;
}

export interface ActionExecutionOutcome {
  skippedDraft: boolean;
  result: ReviewResult | null;
  postedNew: number;
  skippedDuplicates: number;
  blockingCount: number;
  failedGate: boolean;
  resultPath: string | null;
}

const DEFAULT_DETEKTIVE_URL = 'https://api.detektive.dev';
const DEFAULT_RESULT_PATH = '.detektive/review-result.json';

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

function parseReviewMode(raw: string): ReviewMode {
  if (isReviewMode(raw)) {
    return raw;
  }
  throw new Error(`Invalid mode "${raw}". Expected one of: ${REVIEW_MODES.join(', ')}.`);
}

function parseFailOn(raw: string): FailOnMode {
  const normalized = raw.trim().toLowerCase();
  if (isFailOnMode(normalized)) {
    return normalized;
  }
  throw new Error(`Invalid fail-on "${raw}". Expected one of: ${FAIL_ON_MODES.join(', ')}.`);
}

function parseReviewEvent(raw: string): GitHubReviewEvent {
  const normalized = raw.trim().toUpperCase();
  if (isGitHubReviewEvent(normalized)) {
    return normalized;
  }
  throw new Error(`Invalid review-event "${raw}". Expected one of: ${REVIEW_EVENTS.join(', ')}.`);
}

function buildFallbackContext(
  options: ActionCliOptions,
  env: NodeJS.ProcessEnv,
): GitHubPullRequestContext {
  const repoSlug = firstNonEmpty(options.repo, env['GITHUB_REPOSITORY']) ?? 'unknown/unknown';
  const [owner = 'unknown', repo = 'unknown'] = repoSlug.split('/', 2);
  const prNumber = options.pr ? Number.parseInt(options.pr, 10) : 1;
  const baseSha = firstNonEmpty(options.base) ?? 'origin/main';
  const headSha = firstNonEmpty(options.head) ?? 'HEAD';

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    prNumber: Number.isInteger(prNumber) && prNumber >= 1 ? prNumber : 1,
    baseSha,
    headSha,
    baseRef: baseSha,
    headRef: headSha,
    isDraft: false,
    apiUrl: (firstNonEmpty(env['GITHUB_API_URL']) ?? 'https://api.github.com').replace(/\/+$/, ''),
  };
}

export async function runGitHubAction(
  rawOptions: ActionCliOptions,
  deps: ActionExecutionDeps = {},
): Promise<ActionExecutionOutcome> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const runEngine = deps.runEngine ?? runReviewEngine;
  const collectDiffFilesImpl = deps.collectDiffFilesImpl ?? collectGitHubDiffFiles;
  const ensureRefsImpl = deps.ensureRefsImpl ?? ensureGitRefsAvailable;

  const cwd = resolve(
    firstNonEmpty(rawOptions.cwd, env['DETEKTIVE_WORKING_DIRECTORY']) ?? process.cwd(),
  );
  const mode = parseReviewMode(firstNonEmpty(rawOptions.mode, env['DETEKTIVE_MODE']) ?? 'strict');
  const failOn = parseFailOn(firstNonEmpty(rawOptions.failOn, env['DETEKTIVE_FAIL_ON']) ?? 'none');
  const reviewEvent = parseReviewEvent(
    firstNonEmpty(rawOptions.reviewEvent, env['DETEKTIVE_REVIEW_EVENT']) ?? 'COMMENT',
  );
  const skipDraft = rawOptions.skipDraft ?? parseBoolEnv(env['DETEKTIVE_SKIP_DRAFT'], true);
  const commentOnClean =
    rawOptions.commentOnClean ?? parseBoolEnv(env['DETEKTIVE_COMMENT_ON_CLEAN'], false);
  const dryRun = rawOptions.dryRun ?? parseBoolEnv(env['DETEKTIVE_DRY_RUN'], false);
  const strictBackend =
    rawOptions.strictBackend ?? parseBoolEnv(env['DETEKTIVE_STRICT_BACKEND'], false);

  const githubToken = firstNonEmpty(rawOptions.githubToken, env['GITHUB_TOKEN']);
  const detektiveUrl =
    firstNonEmpty(rawOptions.detektiveUrl, env['DETEKTIVE_URL']) ?? DEFAULT_DETEKTIVE_URL;
  const detektiveToken = firstNonEmpty(rawOptions.detektiveToken, env['DETEKTIVE_TOKEN']);
  const useOidc = rawOptions.useOidc ?? parseBoolEnv(env['DETEKTIVE_USE_OIDC'], false);
  const resultPathRaw =
    firstNonEmpty(rawOptions.resultPath, env['DETEKTIVE_RESULT_PATH']) ?? DEFAULT_RESULT_PATH;
  const resultPath = resolve(cwd, resultPathRaw);

  const resolveBackendBearerToken = async (): Promise<string | null> => {
    if (detektiveToken) {
      return detektiveToken;
    }
    if (!useOidc) {
      return null;
    }
    return requestGitHubOidcToken({
      audience: detektiveUrl,
      env,
      fetchImpl,
    });
  };

  const parsedContext = parseGitHubContext(env);
  if (!parsedContext && !dryRun && !rawOptions.base) {
    throw new Error(
      'Not running inside a GitHub pull_request event (GITHUB_EVENT_PATH missing or has no pull_request payload). Pass --dry-run with --base/--head to run locally.',
    );
  }
  const prCtx = parsedContext ?? buildFallbackContext(rawOptions, env);

  if (prCtx.isDraft && skipDraft) {
    console.log(pc.dim(`Detektive: skipping draft PR #${prCtx.prNumber} (${prCtx.fullName}).`));
    const emptyResult: ReviewResult = {
      schemaVersion: SCHEMA_VERSION,
      repo: prCtx.fullName,
      pr: prCtx.prNumber,
      commit: prCtx.headSha,
      baseCommit: prCtx.baseSha,
      createdAt: new Date().toISOString(),
      findings: [],
      metrics: { posted: 0, suppressed: 0, budget: 0, confidenceFloor: 0.7 },
    };
    writeGitHubStepSummary(
      formatStepSummaryMarkdown(emptyResult, {
        mode,
        harness: firstNonEmpty(rawOptions.harness, env['DETEKTIVE_HARNESS']) ?? 'detektive',
        postedNew: 0,
        skippedDuplicates: 0,
        skippedDraft: true,
      }),
      env,
    );
    writeGitHubOutputs(
      {
        'findings-count': 0,
        'posted-count': 0,
        'suppressed-count': 0,
        'blocking-count': 0,
        'result-path': '',
      },
      env,
    );
    return {
      skippedDraft: true,
      result: null,
      postedNew: 0,
      skippedDuplicates: 0,
      blockingCount: 0,
      failedGate: false,
      resultPath: null,
    };
  }

  if (!dryRun && !githubToken) {
    throw new Error(
      'GITHUB_TOKEN (or --github-token) is required to post pull request reviews. Pass --dry-run to preview without posting.',
    );
  }

  const baseRef = firstNonEmpty(rawOptions.base) ?? prCtx.baseSha;
  const headRef = firstNonEmpty(rawOptions.head) ?? prCtx.headSha;
  if (parsedContext) {
    await ensureRefsImpl(cwd, baseRef, headRef);
  }

  const provider = firstNonEmpty(rawOptions.provider, env['DETEKTIVE_PROVIDER']);
  const model = firstNonEmpty(rawOptions.model, env['DETEKTIVE_MODEL']);
  const baseUrl = firstNonEmpty(rawOptions.baseUrl, env['DETEKTIVE_BASE_URL']);
  const maxTurnsRaw = firstNonEmpty(rawOptions.maxTurns, env['DETEKTIVE_MAX_TURNS']);
  const opencodeUrl = firstNonEmpty(rawOptions.opencodeUrl, env['DETEKTIVE_OPENCODE_URL']);

  const harnessOptions: HarnessCliOptions = {
    harness: firstNonEmpty(rawOptions.harness, env['DETEKTIVE_HARNESS']) ?? 'detektive',
    permissionMode:
      firstNonEmpty(rawOptions.permissionMode, env['DETEKTIVE_PERMISSION_MODE']) ?? 'read-only',
    opencodeMode: firstNonEmpty(rawOptions.opencodeMode, env['DETEKTIVE_OPENCODE_MODE']) ?? 'auto',
    agentic: true,
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(maxTurnsRaw !== undefined ? { maxTurns: maxTurnsRaw } : {}),
    ...(opencodeUrl !== undefined ? { opencodeUrl } : {}),
  };

  const budgetRaw = firstNonEmpty(rawOptions.budget, env['DETEKTIVE_BUDGET']);
  const confidenceRaw = firstNonEmpty(rawOptions.confidence, env['DETEKTIVE_CONFIDENCE']);
  const budget = budgetRaw !== undefined ? Number.parseInt(budgetRaw, 10) : undefined;
  const confidenceFloor =
    confidenceRaw !== undefined ? Number.parseFloat(confidenceRaw) : undefined;
  const maxTurns = maxTurnsRaw !== undefined ? Number.parseInt(maxTurnsRaw, 10) : undefined;

  const harness = createReviewHarness(harnessOptions, cwd);

  try {
    const output = await runEngine({
      cwd,
      base: baseRef,
      head: headRef,
      harness,
      mode,
      repo: prCtx.fullName,
      pr: prCtx.prNumber,
      ...(budget !== undefined && Number.isFinite(budget) ? { budget } : {}),
      ...(confidenceFloor !== undefined && Number.isFinite(confidenceFloor)
        ? { confidenceFloor }
        : {}),
      ...(maxTurns !== undefined && Number.isFinite(maxTurns) ? { maxTurns } : {}),
    });

    const result: ReviewResult = {
      ...output.result,
      findings: output.result.findings.map((finding) => ({ ...finding })),
      metrics: { ...output.result.metrics },
    };

    // Optional backend learned-suppression lookup before posting PR comments.
    if (detektiveToken || useOidc) {
      const candidateFingerprints = result.findings
        .filter((finding) => !finding.suppressed)
        .map((finding) => finding.fingerprint);
      if (candidateFingerprints.length > 0) {
        try {
          const bearerToken = await resolveBackendBearerToken();
          if (bearerToken) {
            const backendSuppressed = await lookupBackendSuppressions({
              baseUrl: detektiveUrl,
              token: bearerToken,
              repoId: prCtx.fullName,
              fingerprints: candidateFingerprints,
              fetchImpl,
            });
            let newlySuppressed = 0;
            for (const finding of result.findings) {
              if (!finding.suppressed && backendSuppressed.has(finding.fingerprint.toLowerCase())) {
                finding.suppressed = true;
                finding.suppressedReason = 'Suppressed via Detektive backend';
                newlySuppressed += 1;
              }
            }
            if (newlySuppressed > 0) {
              result.metrics.suppressed += newlySuppressed;
              result.metrics.posted = result.findings.filter((f) => !f.suppressed).length;
            }
          }
        } catch (error: unknown) {
          if (strictBackend) {
            throw error;
          }
          const msg = error instanceof Error ? error.message : String(error);
          console.warn(pc.yellow(`[detektive] Backend suppression lookup skipped: ${msg}`));
        }
      }
    }

    const diffFiles = await collectDiffFilesImpl(cwd, baseRef, headRef);
    const diffLineIndex = buildDiffLineIndex(diffFiles);

    let alreadyPosted = new Set<string>();
    if (!dryRun && githubToken) {
      const existingBodies = await listPullRequestReviewCommentBodies(
        prCtx,
        githubToken,
        fetchImpl,
      );
      alreadyPosted = extractPostedFingerprints(existingBodies);
    }

    const partitioned = partitionReviewFindings(result.findings, diffLineIndex, alreadyPosted);
    const totalNewToPost = partitioned.inlineComments.length + partitioned.bodyFindings.length;
    const shouldPostReview = totalNewToPost > 0 || commentOnClean;

    let postedNew = 0;
    if (!dryRun && githubToken && shouldPostReview) {
      const effectiveEvent: GitHubReviewEvent = totalNewToPost > 0 ? reviewEvent : 'COMMENT';
      const body = formatReviewSummaryBody(result, {
        inlineCount: partitioned.inlineComments.length,
        bodyFindings: partitioned.bodyFindings,
        mode,
      });

      await createPullRequestReview(
        prCtx,
        githubToken,
        {
          commitId: prCtx.headSha,
          body,
          event: effectiveEvent,
          comments: partitioned.inlineComments,
        },
        fetchImpl,
      );
      postedNew = totalNewToPost;
    }

    // Optional backend review ingestion.
    if ((detektiveToken || useOidc) && !dryRun) {
      try {
        const bearerToken = await resolveBackendBearerToken();
        if (bearerToken) {
          await ingestReviewToBackend({
            baseUrl: detektiveUrl,
            token: bearerToken,
            result,
            fetchImpl,
          });
        }
      } catch (error: unknown) {
        if (strictBackend) {
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(pc.yellow(`[detektive] Backend review ingest skipped: ${msg}`));
      }
    }

    // Persist ReviewResult JSON artifact for downstream workflow steps.
    mkdirSync(dirname(resultPath), { recursive: true });
    writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

    const activeFindingsCount = result.findings.filter((f) => !f.suppressed).length;
    const blockingCount = countBlockingFindings(result.findings);
    const failedGate = shouldFailBuild(result.findings, failOn);

    writeGitHubStepSummary(
      formatStepSummaryMarkdown(result, {
        mode,
        harness: harness.info.name,
        postedNew,
        skippedDuplicates: partitioned.skippedDuplicateCount,
        tokens: output.usage.totalTokens,
        durationMs: output.durationMs,
      }),
      env,
    );

    writeGitHubOutputs(
      {
        'findings-count': activeFindingsCount,
        'posted-count': postedNew,
        'suppressed-count': result.metrics.suppressed,
        'blocking-count': blockingCount,
        'result-path': resultPath,
      },
      env,
    );

    console.log(
      pc.bold('Detektive Action'),
      pc.dim(
        `repo=${prCtx.fullName} pr=#${prCtx.prNumber} active=${activeFindingsCount} ` +
          `posted=${postedNew} suppressed=${result.metrics.suppressed} ` +
          `deduped=${partitioned.skippedDuplicateCount} dryRun=${String(dryRun)}`,
      ),
    );

    if (failedGate) {
      console.error(
        pc.red(`Detektive failed CI gate (fail-on=${failOn}, blocking=${blockingCount}).`),
      );
      process.exitCode = 1;
    }

    return {
      skippedDraft: false,
      result,
      postedNew,
      skippedDuplicates: partitioned.skippedDuplicateCount,
      blockingCount,
      failedGate,
      resultPath,
    };
  } finally {
    await harness.dispose?.();
  }
}

export function registerActionCommand(program: Command): void {
  program
    .command('action')
    .description(
      'Run Detektive in GitHub Actions: review a pull request, post inline comments, and optionally sync with @detektive/server.',
    )
    .option('--base <ref>', 'override base git ref (defaults to PR base SHA)')
    .option('--head <ref>', 'override head git ref (defaults to PR head SHA)')
    .option('--repo <owner/name>', 'override repository slug (defaults to GITHUB_REPOSITORY)')
    .option('--pr <number>', 'override pull request number')
    .option('--mode <mode>', `output strictness mode (${REVIEW_MODES.join('|')})`)
    .option('--harness <name>', `LLM harness (${listHarnesses().join('|')})`)
    .option('--provider <name>', 'LLM provider (anthropic|openai|google|openrouter|custom)')
    .option('--model <id>', `model id (defaults to ${DEFAULT_DETEKTIVE_MODEL} for detektive)`)
    .option('--base-url <url>', 'custom/override LLM API base URL')
    .option('--permission-mode <mode>', `tool permission mode (${PERMISSION_MODES.join('|')})`)
    .option('--max-turns <n>', 'max agentic turns per pass')
    .option('--opencode-url <url>', 'explicit OpenCode server URL')
    .option('--opencode-mode <mode>', `OpenCode backend mode (${OPENCODE_MODES.join('|')})`)
    .option('--budget <n>', 'max comments to post this run')
    .option('--confidence <n>', 'confidence floor 0..1')
    .option('--review-event <event>', `GitHub PR review event (${REVIEW_EVENTS.join('|')})`)
    .option('--fail-on <severity>', `fail exit code threshold (${FAIL_ON_MODES.join('|')})`)
    .option('--skip-draft', 'skip reviewing draft pull requests (default: true)')
    .option('--no-skip-draft', 'review draft pull requests instead of skipping them')
    .option('--comment-on-clean', 'post a summary review comment even when 0 findings are reported')
    .option('--github-token <token>', 'GitHub token (defaults to GITHUB_TOKEN env)')
    .option(
      '--detektive-url <url>',
      'Detektive backend API URL (defaults to https://api.detektive.dev)',
    )
    .option(
      '--detektive-token <token>',
      'Detektive API key (dtk_...) for suppressions & review ingest',
    )
    .option('--use-oidc', 'authenticate to @detektive/server using GitHub Actions OIDC JWT')
    .option('--no-use-oidc', 'disable GitHub Actions OIDC backend authentication')
    .option('--strict-backend', 'fail the run if Detektive backend calls fail')
    .option('--result-path <path>', 'file path to write ReviewResult JSON')
    .option('--cwd <path>', 'repository directory (defaults to current directory)')
    .option('--dry-run', 'run review and write summary/JSON without posting to GitHub or backend')
    .action(async (options: ActionCliOptions) => {
      await runGitHubAction(options);
    });
}
