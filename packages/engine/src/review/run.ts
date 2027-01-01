import {
  CODEGRAPH_TOOL_NAMES,
  createCodeGraphPrepareStep,
  createCodeGraphSession,
  type CodeGraphSession,
  type HarnessEvent,
} from '@detektive/llm';
import { ReviewResult, SCHEMA_VERSION } from '@detektive/schema';
import { planReviewSlices, type ReviewSlice } from '../git/chunker.js';
import {
  collectCommitIntents,
  collectRepoGuidelines,
  collectTouchedManifests,
} from '../git/context.js';
import { collectDiff, renderNumberedFileDiff } from '../git/diff.js';
import { prepareReviewWorkspace } from '../git/workspace.js';
import { postProcessCandidates } from './postprocess.js';
import {
  buildHighImpactAgenticPrompt,
  buildSecondLookAgenticPrompt,
  buildThoroughAgenticFinderPrompt,
  buildVerifierPrompt,
  renderPrContextBlocks,
} from './prompts.js';
import {
  CandidateListResponseSchema,
  VerifierResponseSchema,
  type CandidateFinding,
  type CodeGraphMode,
  type ReviewMode,
  type ReviewRunOptions,
  type ReviewRunOutput,
  type ReviewUsage,
  type VerifierVerdict,
} from './types.js';

const DEFAULT_BUDGET_BY_MODE: Record<ReviewMode, number> = {
  strict: 10,
  lenient: 40,
};

const DEFAULT_CONFIDENCE_BY_MODE: Record<ReviewMode, number> = {
  strict: 0.7,
  lenient: 0.5,
};

const DEFAULT_MAX_TURNS = 12;
const VERIFIER_BATCH_SIZE = 20;

const CODEGRAPH_TOOL_SET: ReadonlySet<string> = new Set(CODEGRAPH_TOOL_NAMES);

class UsageTracker {
  inputTokens = 0;
  outputTokens = 0;
  llmCalls = 0;
  toolCalls = 0;
  graphToolCalls = 0;
  costUsd = 0;
  hasCost = false;
  readonly openedFiles = new Set<string>();

  readonly handleEvent: (event: HarnessEvent) => void;

  constructor(forward?: (event: HarnessEvent) => void) {
    this.handleEvent = (event: HarnessEvent) => {
      if (event.type === 'usage') {
        this.inputTokens += event.inputTokens ?? 0;
        this.outputTokens += event.outputTokens ?? 0;
        if (event.costUsd !== undefined) {
          this.costUsd += event.costUsd;
          this.hasCost = true;
        }
      } else if (event.type === 'tool-start') {
        this.toolCalls += 1;
        if (CODEGRAPH_TOOL_SET.has(event.tool)) {
          this.graphToolCalls += 1;
        }
        if (
          (event.tool === 'read_file' || event.tool === 'git_show') &&
          event.input !== null &&
          typeof event.input === 'object' &&
          'path' in event.input &&
          typeof (event.input as { path?: unknown }).path === 'string'
        ) {
          const normalized = (event.input as { path: string }).path
            .trim()
            .replace(/\\/g, '/')
            .replace(/^\.\/+/, '');
          if (normalized.length > 0) {
            this.openedFiles.add(normalized);
          }
        }
      }
      forward?.(event);
    };
  }

  snapshot(): ReviewUsage {
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.inputTokens + this.outputTokens,
      llmCalls: this.llmCalls,
      toolCalls: this.toolCalls,
      ...(this.graphToolCalls > 0 ? { graphToolCalls: this.graphToolCalls } : {}),
      ...(this.hasCost ? { costUsd: this.costUsd } : {}),
    };
  }
}

function candidateWords(c: CandidateFinding): Set<string> {
  return new Set(`${c.message} ${c.rationale ?? ''}`.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
}

function preDedupeCandidates(candidates: readonly CandidateFinding[]): CandidateFinding[] {
  const kept: { c: CandidateFinding; words: Set<string>; normPath: string }[] = [];
  for (const c of candidates) {
    const normPath = c.path
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '');
    const words = candidateWords(c);
    const cEnd = c.endLine ?? c.line;
    const dupIdx = kept.findIndex((other) => {
      if (other.normPath !== normPath) return false;
      const oEnd = other.c.endLine ?? other.c.line;
      if (c.line > oEnd + 3 || other.c.line > cEnd + 3) return false;
      if (words.size === 0 || other.words.size === 0) return false;
      let shared = 0;
      for (const w of words) {
        if (other.words.has(w)) shared += 1;
      }
      return shared / (words.size + other.words.size - shared) >= 0.45;
    });
    if (dupIdx === -1) {
      kept.push({ c, words, normPath });
    } else if (c.confidence > (kept[dupIdx]?.c.confidence ?? 0)) {
      kept[dupIdx] = { c, words, normPath };
    }
  }
  return kept.map((k) => k.c);
}

function buildCodeGraphCallHooks(
  session: CodeGraphSession | undefined,
  phase: 'finder' | 'verifier',
) {
  if (!session) {
    return {};
  }
  return {
    extraTools: ({ onEvent }: { readonly onEvent?: ReviewRunOptions['onEvent'] }) =>
      session.createTools(onEvent !== undefined ? { onEvent } : {}),
    prepareStep: createCodeGraphPrepareStep(phase),
  };
}

async function runFinderCall(
  options: ReviewRunOptions,
  tracker: UsageTracker,
  promptPair: { system: string; prompt: string },
  opts: {
    reviewCwd: string;
    maxTurns: number;
    codeGraphSession?: CodeGraphSession | undefined;
  },
): Promise<CandidateFinding[]> {
  tracker.llmCalls += 1;
  const response = await options.harness.object({
    system: promptPair.system,
    prompt: promptPair.prompt,
    schema: CandidateListResponseSchema,
    cwd: opts.reviewCwd,
    permissionMode: 'read-only',
    maxTurns: opts.maxTurns,
    onEvent: tracker.handleEvent,
    ...buildCodeGraphCallHooks(opts.codeGraphSession, 'finder'),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  return response.findings
    .filter((f) => f.path.trim().length > 0 && f.message.trim().length > 0)
    .map((f) => ({
      ...f,
      line: Math.max(1, Math.round(f.line)),
      ...(f.endLine !== undefined ? { endLine: Math.max(1, Math.round(f.endLine)) } : {}),
    }))
    .slice(0, 40);
}

function applyVerifierVerdicts(
  candidates: readonly CandidateFinding[],
  verdicts: readonly VerifierVerdict[],
  strict: boolean,
): CandidateFinding[] {
  const byIndex = new Map<number, VerifierVerdict>();
  for (const v of verdicts) {
    byIndex.set(Math.round(v.candidateIndex), v);
  }

  const survives = (idx: number): boolean => {
    const v = byIndex.get(idx);
    if (!v) return !strict;
    if (v.verdict === 'confirmed') return true;
    if (v.verdict === 'uncertain') return !strict;
    return false;
  };

  const kept: CandidateFinding[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!candidate || !survives(i)) continue;

    const verdict = byIndex.get(i);
    const dupTarget =
      verdict?.duplicateOf !== undefined ? Math.round(verdict.duplicateOf) : undefined;
    if (
      dupTarget !== undefined &&
      dupTarget >= 0 &&
      dupTarget < candidates.length &&
      dupTarget !== i &&
      survives(dupTarget)
    ) {
      const targetDup = byIndex.get(dupTarget)?.duplicateOf;
      const isMutual = targetDup !== undefined && Math.round(targetDup) === i;
      if (!isMutual || i > dupTarget) {
        continue;
      }
    }

    const calibratedConfidence =
      verdict !== undefined
        ? Math.min(1, Math.max(0, verdict.confidence))
        : Math.max(0.55, candidate.confidence);

    kept.push({
      ...candidate,
      confidence:
        verdict?.verdict === 'uncertain'
          ? Math.max(0.55, calibratedConfidence)
          : calibratedConfidence,
      ...(verdict?.refinedMessage !== undefined && verdict.refinedMessage.trim().length > 0
        ? { message: verdict.refinedMessage.trim() }
        : {}),
    });
  }

  return kept;
}

async function runAgenticVerifier(opts: {
  readonly candidates: readonly CandidateFinding[];
  readonly prBlocks: string;
  readonly diffText: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewCwd: string;
  readonly strict: boolean;
  readonly maxTurns: number;
  readonly codeGraphSession?: CodeGraphSession | undefined;
  readonly runOptions: ReviewRunOptions;
  readonly tracker: UsageTracker;
}): Promise<CandidateFinding[]> {
  if (opts.candidates.length === 0) return [];

  const codeGraphEnabled = opts.codeGraphSession !== undefined;
  const verifierHooks = buildCodeGraphCallHooks(opts.codeGraphSession, 'verifier');
  const allVerdicts: VerifierVerdict[] = [];

  for (let offset = 0; offset < opts.candidates.length; offset += VERIFIER_BATCH_SIZE) {
    const batch = opts.candidates.slice(offset, offset + VERIFIER_BATCH_SIZE);
    opts.tracker.handleEvent({
      type: 'status',
      message: `Pass 3/3 (Verifier): checking ${batch.length} candidate(s) (${offset + 1}-${offset + batch.length}/${opts.candidates.length})`,
    });

    const promptPair = buildVerifierPrompt({
      candidates: batch,
      prBlocks: opts.prBlocks,
      diffText: opts.diffText,
      baseSha: opts.baseSha,
      headSha: opts.headSha,
      codeGraph: codeGraphEnabled,
    });

    opts.tracker.llmCalls += 1;
    const res = await opts.runOptions.harness.object({
      system: promptPair.system,
      prompt: promptPair.prompt,
      schema: VerifierResponseSchema,
      cwd: opts.reviewCwd,
      permissionMode: 'read-only',
      maxTurns: Math.min(opts.maxTurns, 5),
      onEvent: opts.tracker.handleEvent,
      ...verifierHooks,
      ...(opts.runOptions.signal !== undefined ? { signal: opts.runOptions.signal } : {}),
    });

    const batchVerdictMap = new Map<number, VerifierVerdict>();
    for (const v of res.verdicts) {
      batchVerdictMap.set(Math.round(v.candidateIndex), v);
    }

    // Independent recheck for rejected high-impact findings (security/bug):
    // a finding stays rejected only if BOTH verifiers independently reject it.
    const doubtedIndices: number[] = [];
    for (let i = 0; i < batch.length; i += 1) {
      const cand = batch[i];
      const v = batchVerdictMap.get(i);
      if (
        cand &&
        v?.verdict === 'rejected' &&
        (cand.severity === 'security' || cand.severity === 'bug')
      ) {
        doubtedIndices.push(i);
      }
    }

    if (doubtedIndices.length > 0) {
      opts.tracker.handleEvent({
        type: 'status',
        message: `Pass 3b (Recheck): independently re-verifying ${doubtedIndices.length} rejected bug/security finding(s)`,
      });
      const doubtedCandidates = doubtedIndices
        .map((idx) => batch[idx])
        .filter((c): c is CandidateFinding => c !== undefined);
      const recheckPrompt = buildVerifierPrompt({
        candidates: doubtedCandidates,
        prBlocks: opts.prBlocks,
        diffText: opts.diffText,
        baseSha: opts.baseSha,
        headSha: opts.headSha,
        codeGraph: codeGraphEnabled,
      });
      opts.tracker.llmCalls += 1;
      const recheckRes = await opts.runOptions.harness.object({
        system: recheckPrompt.system,
        prompt: recheckPrompt.prompt,
        schema: VerifierResponseSchema,
        cwd: opts.reviewCwd,
        permissionMode: 'read-only',
        maxTurns: Math.min(opts.maxTurns, 4),
        onEvent: opts.tracker.handleEvent,
        ...verifierHooks,
        ...(opts.runOptions.signal !== undefined ? { signal: opts.runOptions.signal } : {}),
      });
      for (const rv of recheckRes.verdicts) {
        const localIdx = doubtedIndices[Math.round(rv.candidateIndex)];
        if (localIdx !== undefined && rv.verdict !== 'rejected') {
          batchVerdictMap.set(localIdx, {
            ...rv,
            candidateIndex: localIdx,
          });
        }
      }
    }

    for (let i = 0; i < batch.length; i += 1) {
      const v = batchVerdictMap.get(i);
      if (v) {
        allVerdicts.push({
          ...v,
          candidateIndex: offset + i,
          ...(v.duplicateOf !== undefined
            ? { duplicateOf: offset + Math.round(v.duplicateOf) }
            : {}),
        });
      }
    }
  }

  return applyVerifierVerdicts(opts.candidates, allVerdicts, opts.strict);
}

function renderAllSliceDiffs(slices: readonly ReviewSlice[]): string {
  return slices
    .flatMap((s) => s.files)
    .map((f) => renderNumberedFileDiff(f))
    .join('\n\n');
}

/**
 * Run Detektive's canonical review engine (Stages 1–4):
 *
 * 1. Deterministic Git & Diff Prep (3-dot merge-base, detached worktree, noise filter,
 *    base-revision guidelines, touched package manifests, semantic chunking).
 * 2. Parallel Dual-Seat Agentic Finder (`High-Impact 2-Hop` ∥ `Thorough 12-Lens`)
 *    followed by a Second-Look pass over unopened & quiet changed files.
 * 3. 3-State Agentic Verifier (`confirmed` | `uncertain` | `rejected`) with independent
 *    recheck on rejected bug/security findings.
 * 4. Deterministic Post-Processing (`codeQuote` line snapping, lexical deduplication,
 *    SHA-256 fingerprinting, inline suppressions, confidence gating, severity budget).
 */
export async function runReviewEngine(options: ReviewRunOptions): Promise<ReviewRunOutput> {
  const startedAt = Date.now();
  const mode: ReviewMode = options.mode ?? 'lenient';
  const codeGraphMode: CodeGraphMode = options.codeGraph ?? 'auto';
  const budget = options.budget ?? DEFAULT_BUDGET_BY_MODE[mode];
  const confidenceFloor = options.confidenceFloor ?? DEFAULT_CONFIDENCE_BY_MODE[mode];
  const baseMaxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const tracker = new UsageTracker(options.onEvent);

  const supportsExtraTools = options.harness.info.capabilities?.extraTools === true;
  if (codeGraphMode === 'on' && !supportsExtraTools) {
    throw new Error(
      `CodeGraph was explicitly enabled (codeGraph="on"), but harness "${options.harness.info.name}" does not support injected agent tools (requires an agentic harness with capabilities.extraTools, such as "detektive").`,
    );
  }

  const workspace = await prepareReviewWorkspace({
    cwd: options.cwd,
    base: options.base,
    head: options.head,
  });

  let codeGraphSession: CodeGraphSession | undefined;

  try {
    const repoSlug = options.repo ?? workspace.repoSlug ?? 'unknown/unknown';
    const prNumber = options.pr ?? 1;
    const modelLabel = options.harness.info.model;

    // Stage 1: Deterministic diff, commits, base-revision guidelines, touched manifests, chunking
    const collectedDiff = await collectDiff(workspace);
    const commits = await collectCommitIntents(
      workspace.repoRoot,
      workspace.mergeBase,
      workspace.headSha,
    );
    const touchedPaths = collectedDiff.files.map((f) => f.path);
    const guidelines = await collectRepoGuidelines(workspace.reviewCwd, touchedPaths, {
      baseRef: workspace.baseSha,
    });
    const manifests = await collectTouchedManifests(workspace.reviewCwd, touchedPaths);
    const plan = planReviewSlices(collectedDiff, commits);

    if (plan.slices.length === 0) {
      const durationMs = Date.now() - startedAt;
      const emptyResult = ReviewResult.parse({
        schemaVersion: SCHEMA_VERSION,
        repo: repoSlug,
        pr: prNumber,
        commit: workspace.headSha,
        baseCommit: workspace.baseSha,
        createdAt: new Date().toISOString(),
        findings: [],
        metrics: {
          posted: 0,
          suppressed: 0,
          budget,
          confidenceFloor,
          durationMs,
          ...(modelLabel !== undefined ? { model: modelLabel } : {}),
        },
      });
      return {
        result: emptyResult,
        mode,
        candidatesGenerated: 0,
        candidatesKeptByVerifier: 0,
        usage: tracker.snapshot(),
        durationMs,
        sliceCount: 0,
        omittedFilesCount: collectedDiff.omittedFiles.length,
        openedFiles: [],
        codeGraph: { enabled: false, buildMs: 0, toolCalls: 0 },
      };
    }

    if (codeGraphMode !== 'off' && supportsExtraTools) {
      const candidateSession = createCodeGraphSession({
        cwd: workspace.reviewCwd,
        baseSha: workspace.mergeBase,
        changedFiles: collectedDiff.files.filter((f) => f.status !== 'deleted').map((f) => f.path),
      });
      tracker.handleEvent({
        type: 'status',
        message: 'Stage 1 (CodeGraph): indexing repository structure...',
      });
      try {
        await candidateSession.ensureIndexed(options.signal);
        codeGraphSession = candidateSession;
        tracker.handleEvent({
          type: 'status',
          message: `Stage 1 (CodeGraph): indexed repository in ${candidateSession.buildMs}ms`,
        });
      } catch (error: unknown) {
        await candidateSession.dispose();
        if (codeGraphMode === 'on' || options.signal?.aborted) {
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        tracker.handleEvent({
          type: 'status',
          message: `Stage 1 (CodeGraph): unavailable (${msg}); falling back to standard workspace tools`,
        });
      }
    }

    const codeGraphEnabled = codeGraphSession !== undefined;

    const prBlocks = renderPrContextBlocks({
      ...(options.prTitle !== undefined ? { prTitle: options.prTitle } : {}),
      ...(options.prBody !== undefined ? { prBody: options.prBody } : {}),
      commits,
      guidelines,
      manifests,
      plan,
    });

    // Stage 2: Parallel Dual-Seat Finder + Second-Look Pass
    const rawCandidates: CandidateFinding[] = [];

    for (const slice of plan.slices) {
      tracker.handleEvent({
        type: 'status',
        message: `Pass 1/3 (Parallel Seats: High-Impact 2-Hop || 12-Lens Thorough): slice ${slice.index + 1}/${slice.total}`,
      });

      const [seatHighImpact, seatThorough] = await Promise.all([
        runFinderCall(
          options,
          tracker,
          buildHighImpactAgenticPrompt({
            slice,
            prBlocks,
            baseSha: workspace.baseSha,
            headSha: workspace.headSha,
            codeGraph: codeGraphEnabled,
          }),
          {
            reviewCwd: workspace.reviewCwd,
            maxTurns: Math.max(baseMaxTurns, 14),
            codeGraphSession,
          },
        ),
        runFinderCall(
          options,
          tracker,
          buildThoroughAgenticFinderPrompt({
            slice,
            prBlocks,
            baseSha: workspace.baseSha,
            headSha: workspace.headSha,
            codeGraph: codeGraphEnabled,
          }),
          {
            reviewCwd: workspace.reviewCwd,
            maxTurns: Math.max(baseMaxTurns, 12),
            codeGraphSession,
          },
        ),
      ]);

      const pass1Merged = preDedupeCandidates([...seatHighImpact, ...seatThorough]);
      rawCandidates.push(...pass1Merged);

      const slicePaths = slice.files
        .filter((f) => f.status !== 'deleted' && !f.isBinary && !f.isSubmodule)
        .map((f) => f.path.replace(/\\/g, '/').replace(/^\.\/+/, ''));
      const citedPaths = new Set(
        pass1Merged.map((c) => c.path.replace(/\\/g, '/').replace(/^\.\/+/, '')),
      );
      const unopenedFiles = slicePaths.filter((p) => !tracker.openedFiles.has(p));
      const quietFiles = slicePaths.filter((p) => !citedPaths.has(p));

      tracker.handleEvent({
        type: 'status',
        message: `Pass 2/3 (Second-Look): seatA=${seatHighImpact.length}, seatB=${seatThorough.length}, merged=${pass1Merged.length}, unopened=${unopenedFiles.length}, quiet=${quietFiles.length}`,
      });

      const pass2 = await runFinderCall(
        options,
        tracker,
        buildSecondLookAgenticPrompt({
          slice,
          prBlocks,
          baseSha: workspace.baseSha,
          headSha: workspace.headSha,
          existingFindings: pass1Merged,
          unopenedFiles,
          quietFiles,
          codeGraph: codeGraphEnabled,
        }),
        {
          reviewCwd: workspace.reviewCwd,
          maxTurns: Math.max(baseMaxTurns, 10),
          codeGraphSession,
        },
      );
      rawCandidates.push(...pass2);
    }

    // Stage 3: 3-State Agentic Verifier (+ Rejected Recheck)
    const dedupedCandidates = preDedupeCandidates(rawCandidates);
    const allDiffText = `<untrusted_diff>\n${renderAllSliceDiffs(plan.slices)}\n</untrusted_diff>`;
    const verifiedCandidates = await runAgenticVerifier({
      candidates: dedupedCandidates,
      prBlocks,
      diffText: allDiffText,
      baseSha: workspace.baseSha,
      headSha: workspace.headSha,
      reviewCwd: workspace.reviewCwd,
      strict: mode === 'strict',
      maxTurns: baseMaxTurns,
      codeGraphSession,
      runOptions: options,
      tracker,
    });

    // Stage 4: Deterministic Post-Processing
    const postProcessed = await postProcessCandidates(verifiedCandidates, {
      reviewCwd: workspace.reviewCwd,
      diffFiles: collectedDiff.files,
      budget,
      confidenceFloor,
      strictQuoteSnapping: true,
      // Verified agentic findings may legitimately anchor on untouched manifests/handlers 1-2 hops outside the diff.
      enforceHunkProximity: false,
    });

    const durationMs = Date.now() - startedAt;
    const result = ReviewResult.parse({
      schemaVersion: SCHEMA_VERSION,
      repo: repoSlug,
      pr: prNumber,
      commit: workspace.headSha,
      baseCommit: workspace.baseSha,
      createdAt: new Date().toISOString(),
      findings: [...postProcessed.findings],
      metrics: {
        posted: postProcessed.postedCount,
        suppressed: postProcessed.suppressedCount,
        budget,
        confidenceFloor,
        durationMs,
        ...(modelLabel !== undefined ? { model: modelLabel } : {}),
      },
    });

    return {
      result,
      mode,
      candidatesGenerated: rawCandidates.length,
      candidatesKeptByVerifier: verifiedCandidates.length,
      usage: tracker.snapshot(),
      durationMs,
      sliceCount: plan.slices.length,
      omittedFilesCount: collectedDiff.omittedFiles.length,
      openedFiles: [...tracker.openedFiles],
      codeGraph: {
        enabled: codeGraphEnabled,
        buildMs: codeGraphSession?.buildMs ?? 0,
        toolCalls: codeGraphSession?.graphToolCalls ?? 0,
      },
    };
  } finally {
    await codeGraphSession?.dispose();
    await workspace.dispose();
  }
}
