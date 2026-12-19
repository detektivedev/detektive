/**
 * Inline suppression grammar — the free, offline, zero-backend floor.
 *
 *   // detektive-disable <rule>: <reason>            (suppresses this line)
 *   // detektive-disable-next-line <rule>: <reason>  (suppresses the next line)
 *
 * A reason is mandatory (unlike early ESLint) so suppressions are self-documenting.
 */
export interface InlineDisable {
  rule: string;
  reason: string;
  /** true for disable-next-line, false for disable (current line). */
  nextLine: boolean;
}

const DISABLE_RE =
  /detektive-(disable-next-line|disable)\s+([^\s:]+)\s*:\s*(\S.*?)\s*$/;

/** Parse a single source line; returns null if it carries no Detektive directive. */
export function parseInlineDisable(line: string): InlineDisable | null {
  const match = DISABLE_RE.exec(line);
  if (!match) return null;
  const [, kind, rule, reason] = match;
  if (!kind || !rule || !reason) return null;
  return {
    nextLine: kind === "disable-next-line",
    rule,
    reason,
  };
}
