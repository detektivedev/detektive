import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import * as schemas from '../dist/index.js';
import { computeFingerprint } from '../dist/node/index.js';

interface JsonSchemaNode {
  $ref?: string;
  $defs?: Record<string, JsonSchemaNode>;
  type?: string | string[];
  description?: string;
  format?: string;
  enum?: unknown[];
  const?: unknown;
  maxLength?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean | JsonSchemaNode;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
  oneOf?: JsonSchemaNode[];
  allOf?: JsonSchemaNode[];
}

function resolveNode(node: JsonSchemaNode, defs: Record<string, JsonSchemaNode>): JsonSchemaNode {
  if (node.$ref?.startsWith('#/$defs/')) {
    const key = node.$ref.slice('#/$defs/'.length);
    const target = defs[key];
    assert.ok(target, `Unresolved $ref ${node.$ref}`);
    // Preserve sibling description/metadata on the ref if any (JSON Schema 2020-12).
    return { ...target, ...(node.description ? { description: node.description } : {}) };
  }
  return node;
}

function isZodSchema(value: unknown): value is z.ZodType {
  return (
    typeof value === 'object' &&
    value !== null &&
    'safeParse' in value &&
    typeof (value as { safeParse?: unknown }).safeParse === 'function'
  );
}

/**
 * Walk a generated JSON Schema node and verify Detektive's schema standards:
 * - Every object is strict (`additionalProperties: false`)
 * - Every property has a description
 * - Every non-enum/non-const string has `maxLength`
 * - Every array has `maxItems`
 * - Every non-const integer has `minimum` and `maximum`
 * - `*At` properties use `date-time`, `*Url` properties use `uri`
 */
function auditJsonSchema(
  rawNode: JsonSchemaNode,
  defs: Record<string, JsonSchemaNode>,
  path: string,
  propName?: string,
): void {
  const node = resolveNode(rawNode, defs);

  const branches = node.anyOf ?? node.oneOf ?? node.allOf;
  if (branches) {
    const nonNull = branches.filter((b) => resolveNode(b, defs).type !== 'null');
    for (const branch of nonNull) {
      auditJsonSchema(branch, defs, path, propName);
    }
    return;
  }

  if (node.type === 'object') {
    assert.equal(
      node.additionalProperties,
      false,
      `${path}: object schema must be strict (.strict())`,
    );
    if (node.properties) {
      for (const [key, prop] of Object.entries(node.properties)) {
        const childPath = `${path}.${key}`;
        const resolvedProp = resolveNode(prop, defs);
        assert.ok(
          typeof resolvedProp.description === 'string' &&
            resolvedProp.description.trim().length > 0,
          `${childPath}: property must have a .describe() description`,
        );
        auditJsonSchema(resolvedProp, defs, childPath, key);
      }
    }
    return;
  }

  if (node.type === 'array') {
    assert.equal(
      typeof node.maxItems,
      'number',
      `${path}: array schema must declare .max(...) bounds`,
    );
    if (node.items) {
      auditJsonSchema(node.items, defs, `${path}[]`);
    }
    return;
  }

  if (node.type === 'string' && node.enum === undefined && node.const === undefined) {
    assert.equal(
      typeof node.maxLength,
      'number',
      `${path}: string schema must declare .max(...) bounds`,
    );
    if (propName?.endsWith('At')) {
      assert.equal(
        node.format,
        'date-time',
        `${path}: timestamp field ending in "At" must use z.iso.datetime()`,
      );
    }
    if (propName?.endsWith('Url')) {
      assert.equal(node.format, 'uri', `${path}: URL field ending in "Url" must use z.url()`);
    }
    return;
  }

  if (node.type === 'integer' && node.const === undefined) {
    assert.equal(typeof node.minimum, 'number', `${path}: integer schema must declare .min(...)`);
    assert.equal(typeof node.maximum, 'number', `${path}: integer schema must declare .max(...)`);
  }
}

void describe('@detektive/schema programmatic standards audit', () => {
  const exportedSchemas = Object.entries(schemas as Record<string, unknown>).filter(
    (entry): entry is [string, z.ZodType] => isZodSchema(entry[1]),
  );

  void it('exports at least one Zod schema', () => {
    assert.ok(exportedSchemas.length > 0);
  });

  for (const [name, schema] of exportedSchemas) {
    void it(`${name} converts cleanly to JSON Schema 2020-12 and meets API standards`, () => {
      const jsonSchema = z.toJSONSchema(schema, {
        target: 'draft-2020-12',
      }) as JsonSchemaNode;
      const defs = jsonSchema.$defs ?? {};
      const resolvedRoot = resolveNode(jsonSchema, defs);
      assert.ok(
        typeof resolvedRoot.description === 'string' && resolvedRoot.description.trim().length > 0,
        `${name}: exported schema must have a top-level .describe()/.meta({ description }) description`,
      );
      auditJsonSchema(resolvedRoot, defs, name);
    });
  }
});

void describe('@detektive/schema invariants', () => {
  const validFingerprint = computeFingerprint({
    rule: 'security/sql-injection',
    path: 'src/db.ts',
    code: 'db.query(`SELECT * FROM users WHERE id = ${id}`)',
  });

  void it('computeFingerprint emits a valid 32-char lowercase hex Fingerprint', () => {
    assert.equal(schemas.Fingerprint.safeParse(validFingerprint).success, true);
    const reformatted = computeFingerprint({
      rule: 'security/sql-injection',
      path: 'src/db.ts',
      code: '  db.query(`SELECT *   FROM users\nWHERE id = ${id}`)  ',
    });
    assert.equal(reformatted, validFingerprint);
  });

  void it('Fix enforces that verified=true requires a passing verification record', () => {
    assert.equal(
      schemas.Fix.safeParse({
        diff: '--- a/x.ts\n+++ b/x.ts',
        verified: true,
      }).success,
      false,
    );
    assert.equal(
      schemas.Fix.safeParse({
        diff: '--- a/x.ts\n+++ b/x.ts',
        verified: true,
        verification: { command: 'pnpm test', passed: false },
      }).success,
      false,
    );
    assert.equal(
      schemas.Fix.safeParse({
        diff: '--- a/x.ts\n+++ b/x.ts',
        verified: true,
        verification: { command: 'pnpm test', passed: true, durationMs: 1200 },
      }).success,
      true,
    );
  });

  void it('Finding enforces endLine >= line and rejects unknown properties', () => {
    const baseFinding = {
      id: 'fnd_1',
      rule: 'security/sql-injection',
      severity: 'security' as const,
      confidence: 0.92,
      path: 'src/db.ts',
      line: 10,
      message: 'Avoid string interpolation in SQL queries.',
      fingerprint: validFingerprint,
    };

    assert.equal(schemas.Finding.safeParse({ ...baseFinding, endLine: 9 }).success, false);
    assert.equal(schemas.Finding.safeParse({ ...baseFinding, endLine: 10 }).success, true);
    assert.equal(schemas.Finding.safeParse({ ...baseFinding, extra: true }).success, false);
  });

  void it('Suppression and CreateSuppressionRequest enforce pathGlob iff scope === "path"', () => {
    const base = {
      repoId: 'repo_123',
      fingerprint: validFingerprint,
      rule: 'maintainability/long-fn',
      reason: 'Generated parser file',
      author: 'alice',
    };

    assert.equal(
      schemas.CreateSuppressionRequest.safeParse({ ...base, scope: 'path' }).success,
      false,
    );
    assert.equal(
      schemas.CreateSuppressionRequest.safeParse({
        ...base,
        scope: 'path',
        pathGlob: 'src/generated/**',
      }).success,
      true,
    );
    assert.equal(
      schemas.CreateSuppressionRequest.safeParse({
        ...base,
        scope: 'finding',
        pathGlob: 'src/generated/**',
      }).success,
      false,
    );
  });

  void it('ReviewResult validates realistic payload and rejects malformed dates/slugs', () => {
    const valid = {
      schemaVersion: schemas.SCHEMA_VERSION,
      repo: 'detektive/detektive',
      pr: 42,
      commit: 'abc1234',
      createdAt: '2026-12-22T00:00:00Z',
      findings: [],
      metrics: {
        posted: 0,
        suppressed: 0,
        budget: 10,
        confidenceFloor: 0.7,
      },
    };

    assert.equal(schemas.ReviewResult.safeParse(valid).success, true);
    assert.equal(
      schemas.ReviewResult.safeParse({ ...valid, createdAt: 'not-a-date' }).success,
      false,
    );
    assert.equal(schemas.ReviewResult.safeParse({ ...valid, repo: 'invalid-slug' }).success, false);
  });

  void it('ProblemDetails validates RFC 9457 error objects', () => {
    assert.equal(
      schemas.ProblemDetails.safeParse({
        type: 'https://detektive.dev/problems/validation-error',
        title: 'Validation Failed',
        status: 422,
        detail: 'Request body failed validation.',
        instance: '/v1/reviews',
        errors: [{ path: 'pr', message: 'Expected positive integer' }],
      }).success,
      true,
    );
    assert.equal(
      schemas.ProblemDetails.safeParse({
        type: 'https://detektive.dev/problems/ok',
        title: 'Not an error',
        status: 200,
      }).success,
      false,
    );
  });
});
