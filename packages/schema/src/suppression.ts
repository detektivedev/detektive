import { z } from 'zod';
import { EntityId, Fingerprint, IsoDateTime, RuleId } from './primitives.js';

/** How broadly a learned suppression applies. */
export const SuppressionScope = z
  .enum(['finding', 'path', 'repo'])
  .describe('Scope at which a learned suppression applies.');
export type SuppressionScope = z.infer<typeof SuppressionScope>;

function validateSuppressionScope(
  value: { scope: SuppressionScope; pathGlob?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.scope === 'path' && !value.pathGlob) {
    ctx.addIssue({
      code: 'custom',
      message: 'pathGlob is required when scope is "path".',
      path: ['pathGlob'],
    });
  }
  if (value.scope !== 'path' && value.pathGlob !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'pathGlob is only allowed when scope is "path".',
      path: ['pathGlob'],
    });
  }
}

const SuppressionBase = z
  .object({
    id: EntityId,
    repoId: EntityId.describe('Repository identifier owning this suppression.'),
    fingerprint: Fingerprint,
    rule: RuleId,
    reason: z
      .string()
      .min(1)
      .max(1024)
      .describe('Developer explanation for why the finding was disputed.'),
    author: z.string().min(1).max(128).describe('Author who created the suppression.'),
    prUrl: z
      .url()
      .max(2048)
      .optional()
      .describe('Pull request URL where the finding was disputed.'),
    scope: SuppressionScope.default('finding'),
    pathGlob: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Glob pattern covered when scope is "path".'),
    createdAt: IsoDateTime,
    expiresAt: IsoDateTime.nullable()
      .default(null)
      .describe('Optional RFC 3339 expiry timestamp; null means no expiry.'),
  })
  .strict();

/**
 * A learned suppression — the persisted result of a developer disputing a finding
 * (`@detektive wrong: <reason>`). The backend is the source of truth when connected;
 * standalone, the equivalent is an inline `// detektive-disable` comment.
 */
export const Suppression = SuppressionBase.superRefine(validateSuppressionScope).meta({
  id: 'Suppression',
  description: 'Persisted learned suppression created from a developer dispute.',
});
export type Suppression = z.infer<typeof Suppression>;

/* ---- API contract: open tool <-> backend ---- */

/** POST /v1/suppressions — recorded when a finding is disputed. */
export const CreateSuppressionRequest = SuppressionBase.omit({
  id: true,
  createdAt: true,
})
  .superRefine(validateSuppressionScope)
  .meta({
    id: 'CreateSuppressionRequest',
    description: 'Request payload to create a learned suppression.',
  });
export type CreateSuppressionRequest = z.infer<typeof CreateSuppressionRequest>;

/** QUERY /v1/suppressions (and POST /v1/suppressions/lookup fallback) — batch-checked at review time before posting. */
export const SuppressionLookupRequest = z
  .object({
    repoId: EntityId.describe('Repository identifier to check suppressions against.'),
    fingerprints: z
      .array(Fingerprint)
      .min(1)
      .max(500)
      .describe('Candidate finding fingerprints to check.'),
  })
  .strict()
  .meta({
    id: 'SuppressionLookupRequest',
    description: 'Batch request to check which fingerprints are currently suppressed.',
  });
export type SuppressionLookupRequest = z.infer<typeof SuppressionLookupRequest>;

export const SuppressionLookupResponse = z
  .object({
    suppressed: z
      .array(Fingerprint)
      .max(500)
      .describe('Subset of requested fingerprints that are currently suppressed.'),
  })
  .strict()
  .meta({
    id: 'SuppressionLookupResponse',
    description: 'Batch lookup result listing currently suppressed fingerprints.',
  });
export type SuppressionLookupResponse = z.infer<typeof SuppressionLookupResponse>;
