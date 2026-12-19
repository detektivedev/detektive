import { createHash } from "node:crypto";

/** Collapse whitespace so trivial reformatting doesn't change the fingerprint. */
export function normalizeCode(code: string): string {
  return code.replace(/\s+/g, " ").trim();
}

export interface FingerprintInput {
  /** Namespaced rule id. */
  rule: string;
  /** File path the finding is in. */
  path: string;
  /** The offending code snippet. */
  code: string;
}

/**
 * Stable fingerprint for dispute/suppression matching. It identifies
 * "this kind of finding, in this place" — deliberately NOT tied to a line
 * number, so a suppression survives edits that move the code around.
 */
export function computeFingerprint(input: FingerprintInput): string {
  return createHash("sha256")
    .update(input.rule)
    .update("\u0000")
    .update(input.path)
    .update("\u0000")
    .update(normalizeCode(input.code))
    .digest("hex")
    .slice(0, 32);
}
