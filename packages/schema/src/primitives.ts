import { z } from 'zod';

/** RFC 3339 / ISO 8601 UTC timestamp string. */
export const IsoDateTime = z.iso.datetime().max(64).describe('RFC 3339 / ISO 8601 UTC timestamp.');
export type IsoDateTime = z.infer<typeof IsoDateTime>;

/** Repository slug in "owner/name" format. */
export const RepoSlug = z
  .string()
  .min(3)
  .max(200)
  .regex(/^[^/\s]+\/[^/\s]+$/, 'Expected "owner/name" repository slug.')
  .describe('Repository slug in "owner/name" format.');
export type RepoSlug = z.infer<typeof RepoSlug>;

/** Stable 32-character lowercase hex SHA-256 prefix for finding suppression matching. */
export const Fingerprint = z
  .string()
  .length(32)
  .regex(/^[a-f0-9]{32}$/, 'Expected 32-character lowercase hex fingerprint.')
  .describe('Stable 32-character lowercase hex fingerprint (not line-based).');
export type Fingerprint = z.infer<typeof Fingerprint>;

/** Namespaced rule identifier, e.g. "security/sql-injection". */
export const RuleId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9._/-]*$/, 'Expected lowercase namespaced rule id.')
  .describe('Namespaced rule id, e.g. "security/sql-injection".');
export type RuleId = z.infer<typeof RuleId>;

/** Git commit SHA or ref. */
export const GitRef = z.string().min(1).max(256).describe('Git commit SHA or ref.');
export type GitRef = z.infer<typeof GitRef>;

/** Non-empty bounded resource identifier. */
export const EntityId = z.string().min(1).max(128).describe('Unique resource identifier.');
export type EntityId = z.infer<typeof EntityId>;
