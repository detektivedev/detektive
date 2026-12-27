# @detektive/schema

Shared Zod v4 review-result contract for [Detektive](https://github.com/detektivedev/detektive): findings, verified fixes, RFC 9457 problem details, inline suppressions, and stable SHA-256 fingerprints.

## Installation

```bash
npm install @detektive/schema zod
```

## Subpaths

- `@detektive/schema` — browser-safe Zod v4 schemas, TypeScript types, and inline suppression parsing (`parseInlineDisable`).
- `@detektive/schema/node` — Node.js-only helpers (`computeFingerprint`, `normalizeCode`).

## Usage

```ts
import { ReviewResult, parseInlineDisable } from '@detektive/schema';
import { computeFingerprint } from '@detektive/schema/node';

const fingerprint = computeFingerprint({
  rule: 'security/sql-injection',
  path: 'src/db.ts',
  code: 'db.query(`SELECT * FROM ${table}`)',
});

const parsed = ReviewResult.parse(payload);
```

## License

Apache-2.0. See [`LICENSE`](./LICENSE).
