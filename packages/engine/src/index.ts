/**
 * @detektive/engine — Detektive's harness-agnostic code review engine.
 *
 * Phase 1 provides the git workspace, unified diff parsing/collection,
 * noise filtering, repository context collection, and risk-aware chunking pipeline.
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
  isLikelyMechanicalCommit,
  type CollectCommitIntentsOptions,
  type CollectRepoGuidelinesOptions,
  type CommitIntent,
  type GuidelineDoc,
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
