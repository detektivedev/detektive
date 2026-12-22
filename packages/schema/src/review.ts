import { z } from 'zod';
import { Finding } from './finding.js';
import { GitRef, IsoDateTime, RepoSlug } from './primitives.js';

export const SCHEMA_VERSION = 1 as const;

/** Per-review counters surfaced in the PR and the dashboard. */
export const ReviewMetrics = z
  .object({
    posted: z.int32().min(0).max(10_000).describe('Findings actually posted to the pull request.'),
    suppressed: z.int32().min(0).max(10_000).describe('Findings muted by learned suppressions.'),
    budget: z
      .int32()
      .min(0)
      .max(10_000)
      .describe('Maximum number of comments allowed for this pull request.'),
    confidenceFloor: z
      .number()
      .min(0)
      .max(1)
      .describe('Confidence gate applied during this review run.'),
    durationMs: z
      .int32()
      .min(0)
      .max(86_400_000)
      .optional()
      .describe('Total review duration in milliseconds.'),
    model: z.string().min(1).max(128).optional().describe('LLM model identifier used.'),
  })
  .strict()
  .meta({
    id: 'ReviewMetrics',
    description: 'Per-review summary counters and configuration.',
  });
export type ReviewMetrics = z.infer<typeof ReviewMetrics>;

/**
 * The contract between the open tool and the backend. The CLI/Action emits this,
 * posts it to the PR, and (opt-in) POSTs it to the backend; the dashboard renders it.
 */
export const ReviewResult = z
  .object({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .describe('Contract schema version for offline artifact compatibility.'),
    repo: RepoSlug,
    pr: z.int32().min(1).max(2_147_483_647).describe('Pull request number.'),
    commit: GitRef.describe('Head commit SHA reviewed.'),
    baseCommit: GitRef.optional().describe('Base commit SHA diffed against.'),
    createdAt: IsoDateTime,
    findings: z.array(Finding).max(1000).describe('Findings produced for this review.'),
    metrics: ReviewMetrics,
  })
  .strict()
  .meta({
    id: 'ReviewResult',
    description: 'Complete result emitted by a Detektive pull request review.',
  });
export type ReviewResult = z.infer<typeof ReviewResult>;

/** Response returned by POST /v1/reviews after ingesting a review result. */
export const CreateReviewResponse = z
  .object({
    received: z.literal(true).describe('Confirms the review payload was accepted.'),
    findings: z
      .int32()
      .min(0)
      .max(10_000)
      .describe('Number of findings accepted from the review payload.'),
  })
  .strict()
  .meta({
    id: 'CreateReviewResponse',
    description: 'Acknowledgement returned after ingesting a review result.',
  });
export type CreateReviewResponse = z.infer<typeof CreateReviewResponse>;

/** Response returned by GET /health. */
export const HealthResponse = z
  .object({
    status: z.literal('ok').describe('Service liveness status.'),
  })
  .strict()
  .meta({
    id: 'HealthResponse',
    description: 'Service health check response.',
  });
export type HealthResponse = z.infer<typeof HealthResponse>;
