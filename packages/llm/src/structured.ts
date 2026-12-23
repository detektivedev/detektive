import { z } from 'zod';

/** Convert a Zod schema to a JSON Schema 2020-12 object. */
export function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' });
}

/**
 * Augment a prompt with explicit instructions to emit a single JSON value
 * conforming to `jsonSchema`. Used by harnesses that do not have a native
 * structured-output protocol.
 */
export function buildStructuredPrompt(prompt: string, jsonSchema: Record<string, unknown>): string {
  return [
    prompt,
    '',
    'Respond with ONLY a valid JSON value (no prose, no markdown fences) that strictly conforms to this JSON Schema:',
    '```json',
    JSON.stringify(jsonSchema, null, 2),
    '```',
  ].join('\n');
}

function findBalancedJsonCandidates(input: string): string[] {
  const candidates: string[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (ch !== '{' && ch !== '[') {
      i += 1;
      continue;
    }

    const stack: string[] = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    let j = i + 1;

    while (j < input.length && stack.length > 0) {
      const c = input[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
      } else if (c === '"') {
        inString = true;
      } else if (c === '{') {
        stack.push('}');
      } else if (c === '[') {
        stack.push(']');
      } else if (c === stack[stack.length - 1]) {
        stack.pop();
      }
      j += 1;
    }

    if (stack.length === 0) {
      candidates.push(input.slice(i, j));
      i = j;
    } else {
      i += 1;
    }
  }

  return candidates;
}

/**
 * Extract and parse a JSON value from free-form model/agent output.
 *
 * Handles raw JSON, markdown fenced code blocks (```` ```json ... ``` ````),
 * and prose-wrapped JSON payloads.
 */
export function extractJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error('Model returned empty output when JSON was expected.');
  }

  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Fall through to fenced and balanced JSON extraction.
  }

  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fencedBlocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fencePattern.exec(trimmed)) !== null) {
    const block = match[1]?.trim();
    if (block) {
      fencedBlocks.push(block);
    }
  }

  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const block = fencedBlocks[i];
    if (!block) continue;
    try {
      return JSON.parse(block) as unknown;
    } catch {
      // Try earlier block.
    }
  }

  const balanced = findBalancedJsonCandidates(trimmed);
  for (let i = balanced.length - 1; i >= 0; i -= 1) {
    const candidate = balanced[i];
    if (!candidate) continue;
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try earlier candidate.
    }
  }

  throw new Error('Could not extract valid JSON from harness output.');
}

/**
 * Parse and validate structured output (either already-decoded data or a raw
 * text response) against a Zod schema.
 */
export function parseStructuredOutput<T>(
  raw: unknown,
  schema: z.ZodType<T>,
  harnessName: string,
): T {
  const value = typeof raw === 'string' ? extractJson(raw) : raw;
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(
      `Harness "${harnessName}" returned output that failed schema validation: ${issues}`,
    );
  }
  return parsed.data;
}
