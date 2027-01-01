import type { Harness, HarnessEvent } from '@detektive/llm';
import type { ReviewResult } from '@detektive/schema';
import { z } from 'zod';

/**
 * Output strictness mode for Detektive's review pipeline:
 * - `'strict'`: concise developer PR review — strict verification (`confirmed` only),
 *   tighter comment budget (default 10) and confidence floor (default 0.7).
 * - `'lenient'`: exhaustive agent/benchmark review — lenient verification (`confirmed`
 *   and `uncertain` survive, only `rejected` is dropped), higher budget (default 40)
 *   and lower confidence floor (default 0.5).
 */
export const REVIEW_MODES = ['strict', 'lenient'] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

export function isReviewMode(value: string): value is ReviewMode {
  return (REVIEW_MODES as readonly string[]).includes(value);
}

/**
 * CodeGraph static code-intelligence mode for `@detektive/engine`:
 * - `'auto'` (default): enable CodeGraph automatically when the harness supports
 *   injected `extraTools` (e.g. the built-in agentic `detektive` harness), falling
 *   back to standard workspace tools if indexing fails.
 * - `'on'`: require CodeGraph; fail fast if the harness does not support `extraTools`
 *   or if indexing fails.
 * - `'off'`: disable CodeGraph and use standard read-only workspace tools only.
 */
export const CODEGRAPH_MODES = ['auto', 'on', 'off'] as const;
export type CodeGraphMode = (typeof CODEGRAPH_MODES)[number];

export function isCodeGraphMode(value: string): value is CodeGraphMode {
  return (CODEGRAPH_MODES as readonly string[]).includes(value);
}

/** Canonical rule IDs used across prompts and SHA-256 fingerprinting. */
export const CANONICAL_RULE_IDS = [
  'correctness/null-deref',
  'correctness/unchecked-error',
  'correctness/off-by-one',
  'correctness/logic-error',
  'correctness/type-mismatch',
  'correctness/edge-case',
  'correctness/state-corruption',
  'correctness/api-contract',
  'security/sql-injection',
  'security/command-injection',
  'security/auth-bypass',
  'security/path-traversal',
  'security/secret-leak',
  'security/xss',
  'security/unsafe-deserialization',
  'concurrency/race-condition',
  'concurrency/missing-await',
  'concurrency/deadlock',
  'performance/unbounded-query',
  'performance/n-plus-one',
  'performance/memory-leak',
  'performance/inefficient-loop',
  'maintainability/resource-leak',
  'maintainability/dead-branch',
  'maintainability/missing-cleanup',
  'test/missing-coverage',
  'docs/misleading-contract',
] as const;

/**
 * Zod schema for candidate findings emitted by Stage 2 finders.
 * Intentionally omits string/array length limits and numeric range bounds so
 * grammar-based structured-output compilers (e.g. Google Gemini) stay compact;
 * Stage 4 post-processing deterministically clamps and validates every field.
 */
export const CandidateFindingSchema = z.object({
  rule: z.string().describe('Canonical rule ID, e.g. correctness/logic-error.'),
  severity: z.enum(['bug', 'security', 'maintainability', 'nit']),
  category: z
    .enum([
      'correctness',
      'security',
      'performance',
      'maintainability',
      'style',
      'test',
      'docs',
      'other',
    ])
    .optional(),
  path: z.string().describe('Repo-relative file path at HEAD.'),
  line: z.number().describe('1-based integer start line at HEAD.'),
  endLine: z.number().optional().describe('1-based integer inclusive end line at HEAD.'),
  codeQuote: z.string().describe('Verbatim code snippet from HEAD.'),
  message: z.string().describe('What is wrong and why it fails or matters.'),
  rationale: z.string().optional().describe('Trigger path or supporting evidence.'),
  confidence: z.number().describe('Confidence score from 0 to 1.'),
  fixDiff: z
    .string()
    .optional()
    .describe(
      'Optional verbatim replacement code for lines `line`..`endLine` (preserving exact leading indentation, no +/- diff markers or markdown fences) for a GitHub commit suggestion. Omit if the fix spans multiple non-contiguous locations.',
    ),
});

export type CandidateFinding = z.infer<typeof CandidateFindingSchema>;

export const CandidateListResponseSchema = z.object({
  findings: z.array(CandidateFindingSchema),
});

export type CandidateListResponse = z.infer<typeof CandidateListResponseSchema>;

/** 3-state Stage 3 verifier verdict schema (kept grammar-compact for all providers). */
export const VerifierVerdictSchema = z.object({
  candidateIndex: z.number().describe('0-based integer candidate index.'),
  verdict: z
    .enum(['confirmed', 'rejected', 'uncertain'])
    .describe(
      'confirmed if code shows the issue, rejected if false/already handled/pure style, uncertain if unsettled.',
    ),
  duplicateOf: z
    .number()
    .optional()
    .describe(
      '0-based index of an earlier finding describing the exact same issue at the same place.',
    ),
  confidence: z.number().describe('Calibrated confidence from 0 to 1.'),
  reason: z.string().describe('One sentence naming the code that settles it.'),
  refinedMessage: z.string().optional().describe('Optional sharper finding message.'),
});

export type VerifierVerdict = z.infer<typeof VerifierVerdictSchema>;

export const VerifierResponseSchema = z.object({
  verdicts: z.array(VerifierVerdictSchema),
});

export type VerifierResponse = z.infer<typeof VerifierResponseSchema>;

export interface ReviewUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly llmCalls: number;
  readonly toolCalls: number;
  readonly graphToolCalls?: number;
  readonly costUsd?: number;
}

export interface ReviewCodeGraphSummary {
  readonly enabled: boolean;
  readonly buildMs: number;
  readonly toolCalls: number;
}

export interface ReviewRunOptions {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  readonly harness: Harness;
  /** Output strictness mode: `'strict'` (concise, confirmed-only) or `'lenient'` (exhaustive, keeps uncertain). Defaults to `'lenient'`. */
  readonly mode?: ReviewMode;
  /** CodeGraph static analysis mode (`'auto'` | `'on'` | `'off'`). Defaults to `'auto'`. */
  readonly codeGraph?: CodeGraphMode;
  readonly repo?: string;
  readonly pr?: number;
  readonly prTitle?: string;
  readonly prBody?: string;
  readonly budget?: number;
  readonly confidenceFloor?: number;
  readonly maxTurns?: number;
  readonly onEvent?: (event: HarnessEvent) => void;
  readonly signal?: AbortSignal;
}

export interface ReviewRunOutput {
  readonly result: ReviewResult;
  readonly mode?: ReviewMode;
  readonly candidatesGenerated: number;
  readonly candidatesKeptByVerifier: number;
  readonly usage: ReviewUsage;
  readonly durationMs: number;
  readonly sliceCount: number;
  readonly omittedFilesCount: number;
  readonly openedFiles?: readonly string[];
  readonly codeGraph?: ReviewCodeGraphSummary;
}
