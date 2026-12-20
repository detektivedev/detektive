import { z } from 'zod';
import { Finding } from './finding.js';

export const SCHEMA_VERSION = 1 as const;

/** Per-review counters surfaced in the PR and the dashboard. */
export const ReviewMetrics = z.object({
  /** Findings actually posted to the PR. */
  posted: z.number().int().nonnegative(),
  /** Findings muted by learned suppressions. */
  suppressed: z.number().int().nonnegative(),
  /** Max comments allowed this PR (the comment budget). */
  budget: z.number().int().nonnegative(),
  /** Confidence gate applied this run. */
  confidenceFloor: z.number().min(0).max(1),
  durationMs: z.number().int().nonnegative().optional(),
  model: z.string().optional(),
});
export type ReviewMetrics = z.infer<typeof ReviewMetrics>;

/**
 * The contract between the open tool and the backend. The CLI/Action emits this,
 * posts it to the PR, and (opt-in) POSTs it to the backend; the dashboard renders it.
 */
export const ReviewResult = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** "owner/name". */
  repo: z.string(),
  pr: z.number().int().positive(),
  /** Head sha reviewed. */
  commit: z.string(),
  baseCommit: z.string().optional(),
  /** ISO 8601. */
  createdAt: z.string(),
  findings: z.array(Finding),
  metrics: ReviewMetrics,
});
export type ReviewResult = z.infer<typeof ReviewResult>;
