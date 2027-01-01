/**
 * @detektive/engine — Detektive's harness-agnostic code review engine.
 *
 * Core pipeline (Stages 1–4):
 * - Stage 1: Git workspace, 3-dot merge-base diff, noise filtering, base-revision
 *   guidelines, touched package manifests, commit intent, and semantic chunking.
 * - Stage 2: Parallel Dual-Seat agentic discovery (`High-Impact 2-Hop` ∥ `Thorough 12-Lens`)
 *   followed by a Second-Look pass over unopened and quiet changed files.
 * - Stage 3: 3-state agentic verifier (`confirmed` | `uncertain` | `rejected`) with
 *   independent recheck on rejected bug/security findings.
 * - Stage 4: Deterministic post-processing (`codeQuote` line snapping, lexical dedup,
 *   SHA-256 fingerprinting, inline suppressions, confidence gating, severity budget).
 *
 * Archived experimental strategies from ReviewBench ablation runs live under
 * `packages/engine/src/prototypes/` in the source repository.
 */
export {
  computeFileRiskScore,
  estimateTokens,
  planReviewSlices,
  renderPrManifest,
  type PlanReviewSlicesOptions,
  type PrManifest,
  type PrManifestFileEntry,
  type ReviewPlan,
  type ReviewSlice,
  type ReviewTier,
} from './git/chunker.js';
export {
  collectCommitIntents,
  collectRepoGuidelines,
  collectTouchedManifests,
  isLikelyMechanicalCommit,
  type CollectCommitIntentsOptions,
  type CollectRepoGuidelinesOptions,
  type CollectTouchedManifestsOptions,
  type CommitIntent,
  type GuidelineDoc,
  type ManifestDoc,
} from './git/context.js';
export {
  collectDiff,
  parseUnifiedDiff,
  renderNumberedDiff,
  renderNumberedFileDiff,
  type CollectDiffOptions,
  type CollectedDiff,
  type DiffFile,
  type DiffHunk,
  type DiffLine,
  type DiffLineKind,
  type FileStatus,
} from './git/diff.js';
export {
  DEFAULT_LOCKFILE_NAMES,
  classifyOmittedFile,
  filterDiffFiles,
  hasGeneratedHeader,
  loadDetektiveIgnore,
  matchesIgnorePatterns,
  parseDetektiveIgnore,
  type ClassifyOmittedFileInput,
  type FilterDiffFilesOptions,
  type FilterDiffFilesResult,
  type FilterableDiffEntry,
  type OmitReason,
  type OmittedFile,
} from './git/filter.js';
export {
  parseRepoSlug,
  prepareReviewWorkspace,
  resolveGitRefs,
  type PrepareReviewWorkspaceOptions,
  type ResolvedGitRefs,
  type ReviewWorkspace,
} from './git/workspace.js';
export {
  postProcessCandidates,
  sanitizeRuleId,
  type PostProcessOptions,
  type PostProcessResult,
} from './review/postprocess.js';
export {
  buildHighImpactAgenticPrompt,
  buildSecondLookAgenticPrompt,
  buildThoroughAgenticFinderPrompt,
  buildVerifierPrompt,
  renderPrContextBlocks,
  renderSliceDiff,
} from './review/prompts.js';
export { runReviewEngine } from './review/run.js';
export {
  CANONICAL_RULE_IDS,
  CODEGRAPH_MODES,
  CandidateFindingSchema,
  CandidateListResponseSchema,
  isCodeGraphMode,
  isReviewMode,
  REVIEW_MODES,
  VerifierResponseSchema,
  VerifierVerdictSchema,
  type CandidateFinding,
  type CandidateListResponse,
  type CodeGraphMode,
  type ReviewCodeGraphSummary,
  type ReviewMode,
  type ReviewRunOptions,
  type ReviewRunOutput,
  type ReviewUsage,
  type VerifierResponse,
  type VerifierVerdict,
} from './review/types.js';
export {
  toReviewBenchOutput,
  type ReviewBenchCandidateOutput,
  type ReviewBenchFinding,
  type ReviewBenchPrMetadata,
  type ReviewBenchUsage,
  type ToReviewBenchOutputOptions,
} from './bench/reviewbench.js';
