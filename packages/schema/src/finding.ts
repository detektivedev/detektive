import { z } from 'zod';

/** Top-level severity buckets shown in the PR. */
export const Severity = z.enum(['bug', 'security', 'maintainability', 'nit']);
export type Severity = z.infer<typeof Severity>;

/** Finer-grained classification, optional. */
export const Category = z.enum([
  'correctness',
  'security',
  'performance',
  'maintainability',
  'style',
  'test',
  'docs',
  'other',
]);
export type Category = z.infer<typeof Category>;

/** Record of running a suggested fix against the project's tests/build. */
export const FixVerification = z.object({
  /** The command that was run, e.g. "pnpm test". */
  command: z.string(),
  passed: z.boolean(),
  durationMs: z.number().int().nonnegative().optional(),
  /** Truncated output, for display. */
  output: z.string().optional(),
});
export type FixVerification = z.infer<typeof FixVerification>;

/** A suggested fix. `verified` is Detektive's headline: it ran and tests passed. */
export const Fix = z.object({
  /** Unified diff / suggestion patch. */
  diff: z.string(),
  verified: z.boolean(),
  verification: FixVerification.optional(),
});
export type Fix = z.infer<typeof Fix>;

/** A single review finding. */
export const Finding = z.object({
  id: z.string(),
  /** Namespaced rule id, e.g. "security/sql-injection". */
  rule: z.string(),
  severity: Severity,
  category: Category.optional(),
  /** 0..1; findings below the configured floor are dropped, not posted. */
  confidence: z.number().min(0).max(1),
  path: z.string(),
  line: z.number().int().positive(),
  endLine: z.number().int().positive().optional(),
  message: z.string(),
  rationale: z.string().optional(),
  /** Stable id used to match disputes/suppressions across PRs (not line-based). */
  fingerprint: z.string(),
  fix: Fix.optional(),
  /** True when a learned suppression muted this finding (still reported, collapsed). */
  suppressed: z.boolean().default(false),
  suppressedReason: z.string().optional(),
});
export type Finding = z.infer<typeof Finding>;
