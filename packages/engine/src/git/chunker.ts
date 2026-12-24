import type { CommitIntent } from './context.js';
import {
  renderNumberedDiff,
  renderNumberedFileDiff,
  type CollectedDiff,
  type DiffFile,
  type FileStatus,
} from './diff.js';
import type { OmitReason } from './filter.js';

export type ReviewTier = 'small' | 'medium' | 'large';

export interface ReviewSlice {
  readonly index: number;
  readonly total: number;
  readonly label: string;
  readonly files: readonly DiffFile[];
  readonly estimatedTokens: number;
  readonly riskScore: number;
}

export interface PrManifestFileEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: FileStatus | 'omitted';
  readonly additions: number;
  readonly deletions: number;
  readonly omittedReason?: OmitReason;
}

export interface PrManifest {
  readonly tier: ReviewTier;
  readonly totalFiles: number;
  readonly reviewableFiles: number;
  readonly omittedCount: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly estimatedTokens: number;
  readonly files: readonly PrManifestFileEntry[];
  readonly commits: readonly CommitIntent[];
  readonly sliceCount: number;
  readonly truncatedSlices: number;
}

export interface ReviewPlan {
  readonly tier: ReviewTier;
  readonly totalEstimatedTokens: number;
  readonly slices: readonly ReviewSlice[];
  readonly truncatedSlices: number;
  readonly manifest: PrManifest;
}

export interface PlanReviewSlicesOptions {
  readonly smallThresholdTokens?: number;
  readonly mediumThresholdTokens?: number;
  readonly targetSliceTokens?: number;
  readonly maxSlices?: number;
}

const DEFAULT_SMALL_THRESHOLD_TOKENS = 12_000;
const DEFAULT_MEDIUM_THRESHOLD_TOKENS = 45_000;
const DEFAULT_TARGET_SLICE_TOKENS = 10_000;
const DEFAULT_MAX_SLICES = 8;

const WORKSPACE_ROOT_SEGMENTS = new Set(['packages', 'apps', 'services', 'libs', 'ee', 'modules']);

const TEST_FILE_SUFFIX_PATTERN = /^(.+?)(?:\.(?:test|spec|e2e)|_(?:test|spec))\.[^./]+$/i;
const TEST_FILE_PREFIX_PATTERN = /^test_(.+?)\.[^./]+$/i;
const TEST_FILE_CAMEL_PATTERN = /^(.+?)(?:Test|Spec)\.(?:java|kt|scala|cs|swift)$/;
const TEST_DIR_PATTERN = /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)/i;

const SECURITY_RISK_PATTERN =
  /(?:^|\/)(?:auth|authn|authz|security|crypto|cipher|jwt|oauth|session|token|rbac|acl|permissions?|secrets?|middleware|guards?)(?:\/|\.|_|-|$)/i;
const DB_RISK_PATTERN =
  /(?:^|\/)(?:sql|db|database|queries|query|schemas?|migrations?|prisma|drizzle|repositories|repository|stores?|models?)(?:\/|\.|_|-|$)/i;
const API_RISK_PATTERN =
  /(?:^|\/)(?:api|routes?|router|controllers?|handlers?|endpoints?|server|webhooks?|rpc|graphql)(?:\/|\.|_|-|$)/i;
const BILLING_RISK_PATTERN =
  /(?:^|\/)(?:payments?|billing|checkout|stripe|invoices?|ledger)(?:\/|\.|_|-|$)/i;
const CORE_SRC_PATTERN = /(?:^|\/)(?:src|lib|core|engine)(?:\/|$)/i;

const DOCS_LOW_RISK_PATTERN = /(?:^|\/)(?:docs?|documentation)(?:\/|$)|\.(?:md|mdx|txt|rst)$/i;
const FIXTURE_LOW_RISK_PATTERN =
  /(?:^|\/)(?:fixtures?|mocks?|__mocks__|stories|examples?|samples?|testdata)(?:\/|$)|\.stories\.[^/]+$/i;
const STYLE_CONFIG_LOW_RISK_PATTERN = /\.(?:css|scss|less|svg|json|ya?ml|toml)$/i;

/**
 * Rough token estimate (`Math.ceil(text.length / 3.5)`).
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / 3.5);
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function splitDirAndBase(filePath: string): { readonly dir: string; readonly base: string } {
  const normalized = normalizePath(filePath);
  const slash = normalized.lastIndexOf('/');
  if (slash === -1) {
    return { dir: '', base: normalized };
  }
  return {
    dir: normalized.slice(0, slash),
    base: normalized.slice(slash + 1),
  };
}

function getTestStem(filePath: string): string | undefined {
  const { base } = splitDirAndBase(filePath);

  const suffixMatch = TEST_FILE_SUFFIX_PATTERN.exec(base);
  if (suffixMatch?.[1] !== undefined) {
    return suffixMatch[1].toLowerCase();
  }

  const prefixMatch = TEST_FILE_PREFIX_PATTERN.exec(base);
  if (prefixMatch?.[1] !== undefined) {
    return prefixMatch[1].toLowerCase();
  }

  const camelMatch = TEST_FILE_CAMEL_PATTERN.exec(base);
  if (camelMatch?.[1] !== undefined) {
    return camelMatch[1].toLowerCase();
  }

  return undefined;
}

function isTestFilePath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  return getTestStem(normalized) !== undefined || TEST_DIR_PATTERN.test(normalized);
}

function getSourceStem(filePath: string): string {
  const { base } = splitDirAndBase(filePath);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem.toLowerCase();
}

function getGroupKey(filePath: string): string {
  const normalized = normalizePath(filePath);
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length <= 1) {
    return 'root';
  }

  const first = segments[0] ?? 'root';
  const second = segments[1];

  if (WORKSPACE_ROOT_SEGMENTS.has(first) && second !== undefined && segments.length >= 3) {
    return `${first}/${second}`;
  }

  if (first === 'src' && second !== undefined && segments.length >= 3) {
    return `${first}/${second}`;
  }

  if (segments.length >= 3 && second !== undefined) {
    return `${first}/${second}`;
  }

  return first;
}

/**
 * Compute a risk score (1..100) for a single diff file.
 * Higher scores prioritize security/auth/crypto/db/schema/api/migrations/core source;
 * lower scores deprioritize fixtures, docs, and tests.
 */
export function computeFileRiskScore(file: DiffFile): number {
  const normalized = normalizePath(file.path);
  let score = 50;

  if (SECURITY_RISK_PATTERN.test(normalized)) {
    score += 40;
  }
  if (DB_RISK_PATTERN.test(normalized)) {
    score += 30;
  }
  if (API_RISK_PATTERN.test(normalized)) {
    score += 25;
  }
  if (BILLING_RISK_PATTERN.test(normalized)) {
    score += 25;
  }
  if (CORE_SRC_PATTERN.test(normalized)) {
    score += 10;
  }

  if (DOCS_LOW_RISK_PATTERN.test(normalized)) {
    score -= 35;
  }
  if (FIXTURE_LOW_RISK_PATTERN.test(normalized)) {
    score -= 30;
  }
  if (isTestFilePath(normalized)) {
    score -= 25;
  }
  if (STYLE_CONFIG_LOW_RISK_PATTERN.test(normalized)) {
    score -= 15;
  }

  return Math.max(1, Math.min(100, score));
}

function computeSliceRiskScore(files: readonly DiffFile[]): number {
  if (files.length === 0) {
    return 0;
  }

  let maxRisk = 0;
  let totalRisk = 0;

  for (const file of files) {
    const score = computeFileRiskScore(file);
    if (score > maxRisk) {
      maxRisk = score;
    }
    totalRisk += score;
  }

  const avgRisk = totalRisk / files.length;
  return Math.round(maxRisk * 0.7 + avgRisk * 0.3);
}

interface FileUnit {
  readonly groupKey: string;
  readonly files: DiffFile[];
  estimatedTokens: number;
}

function buildPairedUnits(
  files: readonly DiffFile[],
  tokensByPath: ReadonlyMap<string, number>,
): readonly FileUnit[] {
  const sources: DiffFile[] = [];
  const tests: DiffFile[] = [];

  for (const file of files) {
    if (getTestStem(file.path) !== undefined) {
      tests.push(file);
    } else {
      sources.push(file);
    }
  }

  const sourceUnits: FileUnit[] = sources.map((file) => ({
    groupKey: getGroupKey(file.path),
    files: [file],
    estimatedTokens: tokensByPath.get(file.path) ?? 0,
  }));

  const byDirStem = new Map<string, FileUnit[]>();
  const byGroupStem = new Map<string, FileUnit[]>();
  const byStem = new Map<string, FileUnit[]>();

  for (const unit of sourceUnits) {
    const primary = unit.files[0];
    if (primary === undefined) {
      continue;
    }
    const { dir } = splitDirAndBase(primary.path);
    const stem = getSourceStem(primary.path);

    const dirKey = `${dir}::${stem}`;
    const dirList = byDirStem.get(dirKey) ?? [];
    dirList.push(unit);
    byDirStem.set(dirKey, dirList);

    const groupKey = `${unit.groupKey}::${stem}`;
    const groupList = byGroupStem.get(groupKey) ?? [];
    groupList.push(unit);
    byGroupStem.set(groupKey, groupList);

    const stemList = byStem.get(stem) ?? [];
    stemList.push(unit);
    byStem.set(stem, stemList);
  }

  const unpairedTestUnits: FileUnit[] = [];

  for (const testFile of tests) {
    const stem = getTestStem(testFile.path);
    const { dir } = splitDirAndBase(testFile.path);
    const testGroup = getGroupKey(testFile.path);
    const testTokens = tokensByPath.get(testFile.path) ?? 0;

    let targetUnit: FileUnit | undefined;

    if (stem !== undefined) {
      const sameDir = byDirStem.get(`${dir}::${stem}`);
      if (sameDir?.length === 1) {
        targetUnit = sameDir[0];
      }

      if (targetUnit === undefined) {
        const sameGroup = byGroupStem.get(`${testGroup}::${stem}`);
        if (sameGroup?.length === 1) {
          targetUnit = sameGroup[0];
        }
      }

      if (targetUnit === undefined) {
        const globalMatch = byStem.get(stem);
        if (globalMatch?.length === 1) {
          targetUnit = globalMatch[0];
        }
      }
    }

    if (targetUnit !== undefined) {
      targetUnit.files.push(testFile);
      targetUnit.estimatedTokens += testTokens;
    } else {
      unpairedTestUnits.push({
        groupKey: testGroup,
        files: [testFile],
        estimatedTokens: testTokens,
      });
    }
  }

  return [...sourceUnits, ...unpairedTestUnits];
}

interface DraftSlice {
  label: string;
  readonly files: DiffFile[];
  estimatedTokens: number;
}

function packGroupedUnits(units: readonly FileUnit[], targetSliceTokens: number): DraftSlice[] {
  const groups = new Map<string, FileUnit[]>();

  for (const unit of units) {
    const existing = groups.get(unit.groupKey);
    if (existing !== undefined) {
      existing.push(unit);
    } else {
      groups.set(unit.groupKey, [unit]);
    }
  }

  const slices: DraftSlice[] = [];

  for (const [groupKey, groupUnits] of groups) {
    const groupBins: DraftSlice[] = [];

    for (const unit of groupUnits) {
      const lastBin = groupBins[groupBins.length - 1];
      if (
        lastBin !== undefined &&
        lastBin.estimatedTokens + unit.estimatedTokens <= targetSliceTokens
      ) {
        lastBin.files.push(...unit.files);
        lastBin.estimatedTokens += unit.estimatedTokens;
      } else {
        groupBins.push({
          label: groupKey,
          files: [...unit.files],
          estimatedTokens: unit.estimatedTokens,
        });
      }
    }

    if (groupBins.length > 1) {
      for (let i = 0; i < groupBins.length; i += 1) {
        const bin = groupBins[i];
        if (bin !== undefined) {
          bin.label = `${groupKey} (${i + 1}/${groupBins.length})`;
        }
      }
    }

    slices.push(...groupBins);
  }

  return slices;
}

function buildPrManifest(
  diff: CollectedDiff,
  commits: readonly CommitIntent[],
  tier: ReviewTier,
  estimatedTokens: number,
  sliceCount: number,
  truncatedSlices: number,
): PrManifest {
  const files: PrManifestFileEntry[] = [];

  for (const file of diff.files) {
    files.push({
      path: file.path,
      ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
    });
  }

  for (const omitted of diff.omittedFiles) {
    files.push({
      path: omitted.path,
      status: 'omitted',
      additions: omitted.additions,
      deletions: omitted.deletions,
      omittedReason: omitted.reason,
    });
  }

  let allAdditions = diff.totalAdditions;
  let allDeletions = diff.totalDeletions;
  for (const omitted of diff.omittedFiles) {
    allAdditions += omitted.additions;
    allDeletions += omitted.deletions;
  }

  return {
    tier,
    totalFiles: diff.files.length + diff.omittedFiles.length,
    reviewableFiles: diff.files.length,
    omittedCount: diff.omittedFiles.length,
    totalAdditions: allAdditions,
    totalDeletions: allDeletions,
    estimatedTokens,
    files,
    commits,
    sliceCount,
    truncatedSlices,
  };
}

/**
 * Render a compact, human- and LLM-readable PR manifest summarizing all changed
 * files (including omitted files), totals, slice coverage, and commit intents.
 */
export function renderPrManifest(manifest: PrManifest): string {
  const lines: string[] = [
    `PR Manifest (tier: ${manifest.tier})`,
    `Files: ${manifest.totalFiles} total (${manifest.reviewableFiles} reviewable, ${manifest.omittedCount} omitted) | Diff: +${manifest.totalAdditions} -${manifest.totalDeletions} | Est. tokens: ${manifest.estimatedTokens} | Slices: ${manifest.sliceCount}`,
  ];

  if (manifest.truncatedSlices > 0) {
    lines.push(
      `Note: ${manifest.truncatedSlices} lower-risk slice${manifest.truncatedSlices === 1 ? '' : 's'} omitted due to slice cap.`,
    );
  }

  if (manifest.commits.length > 0) {
    lines.push('');
    lines.push(`Commits (${manifest.commits.length}):`);
    for (const commit of manifest.commits) {
      const mechanicalTag = commit.likelyMechanical ? ' [mechanical]' : '';
      lines.push(
        `- ${commit.shortSha} ${commit.subject}${mechanicalTag} (${commit.filesChanged} files, +${commit.insertions} -${commit.deletions})`,
      );
    }
  }

  if (manifest.files.length > 0) {
    lines.push('');
    lines.push(`Changed Files (${manifest.files.length}):`);
    for (const entry of manifest.files) {
      if (entry.status === 'omitted') {
        const reason = entry.omittedReason ?? 'ignored';
        lines.push(`- [omitted:${reason}] ${entry.path} (+${entry.additions} -${entry.deletions})`);
      } else {
        const renameNote = entry.oldPath !== undefined ? ` (from ${entry.oldPath})` : '';
        lines.push(
          `- [${entry.status}] ${entry.path}${renameNote} (+${entry.additions} -${entry.deletions})`,
        );
      }
    }
  }

  return lines.join('\n');
}

/**
 * Plan review slices according to diff size tier:
 * - Empty diff -> `slices: []`
 * - Small (<= `smallThresholdTokens`, default 12,000) -> 1 slice containing all files
 * - Medium (<= `mediumThresholdTokens`, default 45,000) -> source+test pairing, directory grouping, packed to `targetSliceTokens`
 * - Large (> `mediumThresholdTokens`) -> same grouping, risk-ranked descending, capped at `maxSlices`
 */
export function planReviewSlices(
  diff: CollectedDiff,
  commits: readonly CommitIntent[],
  options?: PlanReviewSlicesOptions,
): ReviewPlan {
  const smallThreshold = options?.smallThresholdTokens ?? DEFAULT_SMALL_THRESHOLD_TOKENS;
  const mediumThreshold = options?.mediumThresholdTokens ?? DEFAULT_MEDIUM_THRESHOLD_TOKENS;
  const targetSliceTokens = options?.targetSliceTokens ?? DEFAULT_TARGET_SLICE_TOKENS;
  const maxSlices = options?.maxSlices ?? DEFAULT_MAX_SLICES;

  if (diff.files.length === 0) {
    const manifest = buildPrManifest(diff, commits, 'small', 0, 0, 0);
    return {
      tier: 'small',
      totalEstimatedTokens: 0,
      slices: [],
      truncatedSlices: 0,
      manifest,
    };
  }

  const tokensByPath = new Map<string, number>();
  for (const file of diff.files) {
    tokensByPath.set(file.path, estimateTokens(renderNumberedFileDiff(file)));
  }

  const totalEstimatedTokens = estimateTokens(renderNumberedDiff(diff.files));

  if (totalEstimatedTokens <= smallThreshold) {
    const singleSlice: ReviewSlice = {
      index: 0,
      total: 1,
      label: 'all-changes',
      files: [...diff.files],
      estimatedTokens: totalEstimatedTokens,
      riskScore: computeSliceRiskScore(diff.files),
    };
    const manifest = buildPrManifest(diff, commits, 'small', totalEstimatedTokens, 1, 0);
    return {
      tier: 'small',
      totalEstimatedTokens,
      slices: [singleSlice],
      truncatedSlices: 0,
      manifest,
    };
  }

  const tier: ReviewTier = totalEstimatedTokens <= mediumThreshold ? 'medium' : 'large';
  const units = buildPairedUnits(diff.files, tokensByPath);
  const packed = packGroupedUnits(units, targetSliceTokens);

  const scored = packed.map((draft) => ({
    ...draft,
    riskScore: computeSliceRiskScore(draft.files),
  }));

  let selected = scored;
  let truncatedSlices = 0;

  if (tier === 'large') {
    const ranked = [...scored].sort((a, b) => {
      if (b.riskScore !== a.riskScore) {
        return b.riskScore - a.riskScore;
      }
      if (b.estimatedTokens !== a.estimatedTokens) {
        return b.estimatedTokens - a.estimatedTokens;
      }
      return a.label.localeCompare(b.label);
    });

    if (ranked.length > maxSlices) {
      truncatedSlices = ranked.length - maxSlices;
      selected = ranked.slice(0, maxSlices);
    } else {
      selected = ranked;
    }
  }

  const totalSlices = selected.length;
  const slices: ReviewSlice[] = selected.map((draft, index) => ({
    index,
    total: totalSlices,
    label: draft.label,
    files: draft.files,
    estimatedTokens: draft.estimatedTokens,
    riskScore: draft.riskScore,
  }));

  const manifest = buildPrManifest(
    diff,
    commits,
    tier,
    totalEstimatedTokens,
    slices.length,
    truncatedSlices,
  );

  return {
    tier,
    totalEstimatedTokens,
    slices,
    truncatedSlices,
    manifest,
  };
}
