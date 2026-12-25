import type { HarnessEvent } from '@detektive/llm';
import { ReviewResult, SCHEMA_VERSION } from '@detektive/schema';
import { z } from 'zod';
import { planReviewSlices, type ReviewSlice } from '../git/chunker.js';
import {
  collectCommitIntents,
  collectRepoGuidelines,
  collectTouchedManifests,
} from '../git/context.js';
import { collectDiff, renderNumberedFileDiff } from '../git/diff.js';
import { prepareReviewWorkspace } from '../git/workspace.js';
import { postProcessCandidates } from '../review/postprocess.js';
import { renderPrContextBlocks } from '../review/prompts.js';
import {
  CandidateListResponseSchema,
  type CandidateFinding,
  type ReviewRunOptions,
  type ReviewRunOutput,
  type ReviewUsage,
} from '../review/types.js';
import { buildDeterministicContextPack, type DeterministicContextPack } from './context-pack.js';
import {
  buildAdversarialVerifierPrompt,
  buildAgenticFinderPrompt,
  buildBehavioralDiffPrompt,
  buildContextPackedFinderPrompt,
  buildFactCheckVerifierPrompt,
  buildGlobalRerankPrompt,
  buildInvariantLensPrompt,
  buildSinglePassPrompt,
  buildSpecialistPrompt,
  type SpecialistLens,
} from './prompts.js';

/** Experimental review strategies archived from ReviewBench ablation studies. */
export const PROTOTYPE_STRATEGIES = [
  'diff-single-pass',
  'context-packed',
  'packed-fact-check',
  'packed-adversarial',
  'invariant-behavioral-adversarial',
  'multi-specialist-global-rerank',
  'agentic-adversarial',
  'agentic-fact-check',
] as const;

export type PrototypeStrategyName = (typeof PROTOTYPE_STRATEGIES)[number];

export function isPrototypeStrategy(value: string): value is PrototypeStrategyName {
  return (PROTOTYPE_STRATEGIES as readonly string[]).includes(value);
}

/** Zod schema for prototype keep/drop verifier verdicts. */
export const PrototypeVerifierVerdictSchema = z.object({
  candidateIndex: z.number().describe('0-based integer candidate index.'),
  keep: z.boolean().describe('True to keep finding, false to drop.'),
  confidence: z.number().describe('Calibrated confidence from 0 to 1.'),
  reason: z.string().describe('Brief justification for keeping or dropping.'),
  refinedMessage: z.string().optional().describe('Optional sharper finding message.'),
});

export type PrototypeVerifierVerdict = z.infer<typeof PrototypeVerifierVerdictSchema>;

export const PrototypeVerifierResponseSchema = z.object({
  verdicts: z.array(PrototypeVerifierVerdictSchema),
});

export type PrototypeVerifierResponse = z.infer<typeof PrototypeVerifierResponseSchema>;

export interface PrototypeReviewOptions extends ReviewRunOptions {
  readonly strategy: PrototypeStrategyName;
}

export interface PrototypeReviewOutput extends ReviewRunOutput {
  readonly strategy: PrototypeStrategyName;
}

const DEFAULT_BUDGET = 10;
const DEFAULT_CONFIDENCE_FLOOR = 0.7;
const DEFAULT_AGENTIC_MAX_TURNS = 10;
const DEFAULT_VERIFIER_BATCH_SIZE = 12;

class PrototypeUsageTracker {
  inputTokens = 0;
  outputTokens = 0;
  llmCalls = 0;
  toolCalls = 0;
  costUsd = 0;
  hasCost = false;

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
      ...(this.hasCost ? { costUsd: this.costUsd } : {}),
    };
  }
}

async function runFinderCall(
  options: PrototypeReviewOptions,
  tracker: PrototypeUsageTracker,
  promptPair: { system: string; prompt: string },
  opts: { reviewCwd: string; agentic: boolean },
): Promise<CandidateFinding[]> {
  tracker.llmCalls += 1;
  const response = await options.harness.object({
    system: promptPair.system,
    prompt: promptPair.prompt,
    schema: CandidateListResponseSchema,
    cwd: opts.reviewCwd,
    permissionMode: 'read-only',
    ...(opts.agentic
      ? { maxTurns: options.maxTurns ?? DEFAULT_AGENTIC_MAX_TURNS }
      : { allowedTools: [] }),
    onEvent: tracker.handleEvent,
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

function applyVerdicts(
  candidates: readonly CandidateFinding[],
  verdicts: readonly PrototypeVerifierVerdict[],
): CandidateFinding[] {
  const byIdx = new Map(verdicts.map((v) => [Math.round(v.candidateIndex), v]));
  const kept: CandidateFinding[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    if (!c) continue;
    const v = byIdx.get(i);
    if (!v?.keep) continue;
    kept.push({
      ...c,
      confidence: Math.min(1, Math.max(0, v.confidence)),
      ...(v.refinedMessage !== undefined && v.refinedMessage.trim().length > 0
        ? { message: v.refinedMessage.trim() }
        : {}),
    });
  }
  return kept;
}

async function runPrototypeVerifier(opts: {
  readonly mode: 'fact-check' | 'adversarial' | 'global-rerank';
  readonly candidates: readonly CandidateFinding[];
  readonly prBlocks: string;
  readonly diffText: string;
  readonly contextPack?: DeterministicContextPack;
  readonly reviewCwd: string;
  readonly agentic: boolean;
  readonly budget: number;
  readonly runOptions: PrototypeReviewOptions;
  readonly tracker: PrototypeUsageTracker;
}): Promise<CandidateFinding[]> {
  if (opts.candidates.length === 0) return [];

  if (opts.mode === 'global-rerank') {
    opts.tracker.llmCalls += 1;
    const promptPair = buildGlobalRerankPrompt({
      candidates: opts.candidates,
      prBlocks: opts.prBlocks,
      diffText: opts.diffText,
      ...(opts.contextPack !== undefined ? { contextPack: opts.contextPack } : {}),
      budget: opts.budget,
    });
    const res = await opts.runOptions.harness.object({
      system: promptPair.system,
      prompt: promptPair.prompt,
      schema: PrototypeVerifierResponseSchema,
      cwd: opts.reviewCwd,
      permissionMode: 'read-only',
      allowedTools: [],
      onEvent: opts.tracker.handleEvent,
      ...(opts.runOptions.signal !== undefined ? { signal: opts.runOptions.signal } : {}),
    });
    return applyVerdicts(opts.candidates, res.verdicts);
  }

  const kept: CandidateFinding[] = [];
  for (let offset = 0; offset < opts.candidates.length; offset += DEFAULT_VERIFIER_BATCH_SIZE) {
    const batch = opts.candidates.slice(offset, offset + DEFAULT_VERIFIER_BATCH_SIZE);
    const promptPair =
      opts.mode === 'fact-check'
        ? buildFactCheckVerifierPrompt({
            candidates: batch,
            prBlocks: opts.prBlocks,
            diffText: opts.diffText,
            ...(opts.contextPack !== undefined ? { contextPack: opts.contextPack } : {}),
            agentic: opts.agentic,
          })
        : buildAdversarialVerifierPrompt({
            candidates: batch,
            prBlocks: opts.prBlocks,
            diffText: opts.diffText,
            ...(opts.contextPack !== undefined ? { contextPack: opts.contextPack } : {}),
            agentic: opts.agentic,
          });

    opts.tracker.llmCalls += 1;
    const res = await opts.runOptions.harness.object({
      system: promptPair.system,
      prompt: promptPair.prompt,
      schema: PrototypeVerifierResponseSchema,
      cwd: opts.reviewCwd,
      permissionMode: 'read-only',
      ...(opts.agentic
        ? { maxTurns: Math.min(opts.runOptions.maxTurns ?? DEFAULT_AGENTIC_MAX_TURNS, 8) }
        : { allowedTools: [] }),
      onEvent: opts.tracker.handleEvent,
      ...(opts.runOptions.signal !== undefined ? { signal: opts.runOptions.signal } : {}),
    });
    kept.push(...applyVerdicts(batch, res.verdicts));
  }
  return kept;
}

function renderAllSliceDiffs(slices: readonly ReviewSlice[]): string {
  return slices
    .flatMap((s) => s.files)
    .map((f) => renderNumberedFileDiff(f))
    .join('\n\n');
}

/**
 * Run one of the archived experimental review strategies from `prototypes/`.
 * For production reviews, use `runReviewEngine()` from `@detektive/engine`.
 */
export async function runPrototypeStrategy(
  options: PrototypeReviewOptions,
): Promise<PrototypeReviewOutput> {
  const startedAt = Date.now();
  const { strategy } = options;
  const budget = options.budget ?? DEFAULT_BUDGET;
  const confidenceFloor = options.confidenceFloor ?? DEFAULT_CONFIDENCE_FLOOR;
  const tracker = new PrototypeUsageTracker(options.onEvent);

  const workspace = await prepareReviewWorkspace({
    cwd: options.cwd,
    base: options.base,
    head: options.head,
  });

  try {
    const repoSlug = options.repo ?? workspace.repoSlug ?? 'unknown/unknown';
    const prNumber = options.pr ?? 1;
    const modelLabel = options.harness.info.model;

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
        strategy,
        candidatesGenerated: 0,
        candidatesKeptByVerifier: 0,
        usage: tracker.snapshot(),
        durationMs,
        sliceCount: 0,
        omittedFilesCount: collectedDiff.omittedFiles.length,
      };
    }

    const prBlocks = renderPrContextBlocks({
      ...(options.prTitle !== undefined ? { prTitle: options.prTitle } : {}),
      ...(options.prBody !== undefined ? { prBody: options.prBody } : {}),
      commits,
      guidelines,
      manifests,
      plan,
    });

    const isAgenticStrategy =
      strategy === 'agentic-adversarial' || strategy === 'agentic-fact-check';
    const needsContextPack = strategy !== 'diff-single-pass' && !isAgenticStrategy;

    const sliceContextPacks = new Map<number, DeterministicContextPack>();
    if (needsContextPack) {
      for (const slice of plan.slices) {
        sliceContextPacks.set(
          slice.index,
          await buildDeterministicContextPack(workspace.reviewCwd, slice.files),
        );
      }
    }

    const rawCandidates: CandidateFinding[] = [];
    for (const slice of plan.slices) {
      const contextPack = sliceContextPacks.get(slice.index) ?? {
        fileExcerpts: [],
        symbolReferences: [],
      };
      switch (strategy) {
        case 'diff-single-pass':
          rawCandidates.push(
            ...(await runFinderCall(options, tracker, buildSinglePassPrompt(slice), {
              reviewCwd: workspace.reviewCwd,
              agentic: false,
            })),
          );
          break;
        case 'context-packed':
          rawCandidates.push(
            ...(await runFinderCall(
              options,
              tracker,
              buildContextPackedFinderPrompt({
                slice,
                prBlocks,
                contextPack,
                recallOriented: false,
              }),
              { reviewCwd: workspace.reviewCwd, agentic: false },
            )),
          );
          break;
        case 'packed-fact-check':
        case 'packed-adversarial':
          rawCandidates.push(
            ...(await runFinderCall(
              options,
              tracker,
              buildContextPackedFinderPrompt({
                slice,
                prBlocks,
                contextPack,
                recallOriented: true,
              }),
              { reviewCwd: workspace.reviewCwd, agentic: false },
            )),
          );
          break;
        case 'invariant-behavioral-adversarial': {
          const [inv, beh] = await Promise.all([
            runFinderCall(
              options,
              tracker,
              buildInvariantLensPrompt({ slice, prBlocks, contextPack }),
              { reviewCwd: workspace.reviewCwd, agentic: false },
            ),
            runFinderCall(
              options,
              tracker,
              buildBehavioralDiffPrompt({ slice, prBlocks, contextPack }),
              { reviewCwd: workspace.reviewCwd, agentic: false },
            ),
          ]);
          rawCandidates.push(...inv, ...beh);
          break;
        }
        case 'multi-specialist-global-rerank': {
          const lenses: readonly SpecialistLens[] = ['correctness', 'security', 'contracts'];
          const all = await Promise.all(
            lenses.map((specialist) =>
              runFinderCall(
                options,
                tracker,
                buildSpecialistPrompt({ specialist, slice, prBlocks, contextPack }),
                { reviewCwd: workspace.reviewCwd, agentic: false },
              ),
            ),
          );
          for (const list of all) rawCandidates.push(...list);
          break;
        }
        case 'agentic-adversarial':
        case 'agentic-fact-check':
          rawCandidates.push(
            ...(await runFinderCall(
              options,
              tracker,
              buildAgenticFinderPrompt({
                slice,
                prBlocks,
                baseSha: workspace.baseSha,
                headSha: workspace.headSha,
              }),
              { reviewCwd: workspace.reviewCwd, agentic: true },
            )),
          );
          break;
      }
    }

    const allDiffText = `<untrusted_diff>\n${renderAllSliceDiffs(plan.slices)}\n</untrusted_diff>`;
    const mergedContextPack: DeterministicContextPack | undefined = needsContextPack
      ? {
          fileExcerpts: [...sliceContextPacks.values()].flatMap((p) => p.fileExcerpts),
          symbolReferences: [...sliceContextPacks.values()].flatMap((p) => p.symbolReferences),
        }
      : undefined;

    let verifiedCandidates: CandidateFinding[];
    switch (strategy) {
      case 'diff-single-pass':
      case 'context-packed':
        verifiedCandidates = rawCandidates;
        break;
      case 'packed-fact-check':
        verifiedCandidates = await runPrototypeVerifier({
          mode: 'fact-check',
          candidates: rawCandidates,
          prBlocks,
          diffText: allDiffText,
          ...(mergedContextPack !== undefined ? { contextPack: mergedContextPack } : {}),
          reviewCwd: workspace.reviewCwd,
          agentic: false,
          budget,
          runOptions: options,
          tracker,
        });
        break;
      case 'packed-adversarial':
      case 'invariant-behavioral-adversarial':
        verifiedCandidates = await runPrototypeVerifier({
          mode: 'adversarial',
          candidates: rawCandidates,
          prBlocks,
          diffText: allDiffText,
          ...(mergedContextPack !== undefined ? { contextPack: mergedContextPack } : {}),
          reviewCwd: workspace.reviewCwd,
          agentic: false,
          budget,
          runOptions: options,
          tracker,
        });
        break;
      case 'multi-specialist-global-rerank':
        verifiedCandidates = await runPrototypeVerifier({
          mode: 'global-rerank',
          candidates: rawCandidates,
          prBlocks,
          diffText: allDiffText,
          ...(mergedContextPack !== undefined ? { contextPack: mergedContextPack } : {}),
          reviewCwd: workspace.reviewCwd,
          agentic: false,
          budget,
          runOptions: options,
          tracker,
        });
        break;
      case 'agentic-adversarial':
        verifiedCandidates = await runPrototypeVerifier({
          mode: 'adversarial',
          candidates: rawCandidates,
          prBlocks,
          diffText: allDiffText,
          reviewCwd: workspace.reviewCwd,
          agentic: true,
          budget,
          runOptions: options,
          tracker,
        });
        break;
      case 'agentic-fact-check':
        verifiedCandidates = await runPrototypeVerifier({
          mode: 'fact-check',
          candidates: rawCandidates,
          prBlocks,
          diffText: allDiffText,
          reviewCwd: workspace.reviewCwd,
          agentic: true,
          budget,
          runOptions: options,
          tracker,
        });
        break;
    }

    const isNaiveBaseline = strategy === 'diff-single-pass';
    const postProcessed = await postProcessCandidates(verifiedCandidates, {
      reviewCwd: workspace.reviewCwd,
      diffFiles: collectedDiff.files,
      budget,
      confidenceFloor: isNaiveBaseline ? 0 : confidenceFloor,
      strictQuoteSnapping: !isNaiveBaseline,
      enforceHunkProximity: !isNaiveBaseline,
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
        confidenceFloor: isNaiveBaseline ? 0 : confidenceFloor,
        durationMs,
        ...(modelLabel !== undefined ? { model: modelLabel } : {}),
      },
    });

    return {
      result,
      strategy,
      candidatesGenerated: rawCandidates.length,
      candidatesKeptByVerifier: verifiedCandidates.length,
      usage: tracker.snapshot(),
      durationMs,
      sliceCount: plan.slices.length,
      omittedFilesCount: collectedDiff.omittedFiles.length,
    };
  } finally {
    await workspace.dispose();
  }
}
