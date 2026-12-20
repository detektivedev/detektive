import { z } from 'zod';

/** How broadly a learned suppression applies. */
export const SuppressionScope = z.enum(['finding', 'path', 'repo']);
export type SuppressionScope = z.infer<typeof SuppressionScope>;

/**
 * A learned suppression — the persisted result of a developer disputing a finding
 * (`@detektive wrong: <reason>`). The backend is the source of truth when connected;
 * standalone, the equivalent is an inline `// detektive-disable` comment.
 */
export const Suppression = z.object({
  id: z.string(),
  repoId: z.string(),
  fingerprint: z.string(),
  rule: z.string(),
  reason: z.string(),
  author: z.string(),
  prUrl: z.string().optional(),
  scope: SuppressionScope.default('finding'),
  /** When scope is "path": the glob the suppression covers. */
  pathGlob: z.string().optional(),
  createdAt: z.string(),
  /** Optional review date; null means no expiry. */
  expiresAt: z.string().nullable().default(null),
});
export type Suppression = z.infer<typeof Suppression>;

/* ---- API contract: open tool <-> backend ---- */

/** POST /suppressions — recorded when a finding is disputed. */
export const CreateSuppressionRequest = Suppression.omit({
  id: true,
  createdAt: true,
});
export type CreateSuppressionRequest = z.infer<typeof CreateSuppressionRequest>;

/** POST /suppressions/lookup — batch-checked at review time before posting. */
export const SuppressionLookupRequest = z.object({
  repoId: z.string(),
  fingerprints: z.array(z.string()),
});
export type SuppressionLookupRequest = z.infer<typeof SuppressionLookupRequest>;

export const SuppressionLookupResponse = z.object({
  /** Subset of the requested fingerprints that are currently suppressed. */
  suppressed: z.array(z.string()),
});
export type SuppressionLookupResponse = z.infer<typeof SuppressionLookupResponse>;
