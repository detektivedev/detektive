import { z } from 'zod';
import { EntityId, Fingerprint, RuleId } from './primitives.js';

/** Top-level severity buckets shown in the PR. */
export const Severity = z
  .enum(['bug', 'security', 'maintainability', 'nit'])
  .describe('Top-level severity bucket shown in the pull request.');
export type Severity = z.infer<typeof Severity>;

/** Finer-grained classification, optional. */
export const Category = z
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
  .describe('Finer-grained finding classification.');
export type Category = z.infer<typeof Category>;

/** Record of running a suggested fix against the project's tests/build. */
export const FixVerification = z
  .object({
    command: z.string().min(1).max(1024).describe('The command that was run, e.g. "pnpm test".'),
    passed: z.boolean().describe('Whether the verification command exited cleanly.'),
    durationMs: z
      .int32()
      .min(0)
      .max(86_400_000)
      .optional()
      .describe('Wall-clock duration of the verification run in milliseconds.'),
    output: z.string().max(32_768).optional().describe('Truncated command output for display.'),
  })
  .strict()
  .meta({
    id: 'FixVerification',
    description: 'Record of running a suggested fix against the project tests or build.',
  });
export type FixVerification = z.infer<typeof FixVerification>;

/** A suggested fix. `verified` is Detektive's headline: it ran and tests passed. */
export const Fix = z
  .object({
    diff: z.string().min(1).max(131_072).describe('Unified diff or suggestion patch.'),
    verified: z
      .boolean()
      .describe('True only when the fix was executed against tests/build and passed.'),
    verification: FixVerification.optional().describe(
      'Verification record produced when running the fix.',
    ),
  })
  .strict()
  .refine((fix) => !fix.verified || fix.verification?.passed === true, {
    error: 'Verified fixes must include a passing verification record.',
    path: ['verification'],
  })
  .meta({
    id: 'Fix',
    description: 'Suggested code fix and optional test verification.',
  });
export type Fix = z.infer<typeof Fix>;

/** A single review finding. */
export const Finding = z
  .object({
    id: EntityId,
    rule: RuleId,
    severity: Severity,
    category: Category.optional(),
    confidence: z
      .number()
      .min(0)
      .max(1)
      .describe('Confidence score in 0..1; findings below the configured floor are dropped.'),
    path: z.string().min(1).max(1024).describe('Repository-relative file path.'),
    line: z.int32().min(1).max(10_000_000).describe('1-based starting line number.'),
    endLine: z
      .int32()
      .min(1)
      .max(10_000_000)
      .optional()
      .describe('Optional 1-based inclusive ending line number.'),
    message: z.string().min(1).max(4096).describe('Concise finding message shown in the PR.'),
    rationale: z
      .string()
      .min(1)
      .max(8192)
      .optional()
      .describe('Optional deeper explanation of why the finding matters.'),
    fingerprint: Fingerprint,
    fix: Fix.optional(),
    suppressed: z
      .boolean()
      .default(false)
      .describe('True when a learned suppression muted this finding.'),
    suppressedReason: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe('Reason recorded on the matching suppression, if suppressed.'),
  })
  .strict()
  .refine((finding) => finding.endLine === undefined || finding.endLine >= finding.line, {
    error: 'endLine must be greater than or equal to line.',
    path: ['endLine'],
  })
  .meta({
    id: 'Finding',
    description: 'A single code review finding.',
  });
export type Finding = z.infer<typeof Finding>;
