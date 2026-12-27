# @detektive/engine

Harness-agnostic code review engine powering [Detektive](https://github.com/detektivedev/detektive).

## Pipeline

1. **Deterministic Git & Diff Prep** — 3-dot `merge-base` diffing, revision-safe detached worktrees, noise filtering, line-numbered diffs, base-revision guidelines (`DETEKTIVE.md`), touched manifest discovery, and semantic chunking.
2. **Parallel Dual-Seat Agentic Discovery + Second-Look** — concurrent High-Impact 2-Hop and Thorough 12-Lens audits followed by a coverage sweep over unopened/quiet files.
3. **3-State Agentic Verifier + Recheck** — verifies candidates against repository code (`confirmed` | `uncertain` | `rejected`) with independent rechecks for rejected bug/security findings.
4. **Deterministic Post-Processing** — `codeQuote` line snapping, lexical Jaccard deduplication, SHA-256 fingerprinting, inline suppression filtering, confidence gating, and severity-weighted commenting budgets.

## Installation

```bash
npm install @detektive/engine @detektive/llm @detektive/schema
```

## Usage

```ts
import { runReviewEngine } from '@detektive/engine';
import { createHarness } from '@detektive/llm';

const harness = createHarness({
  harness: 'detektive',
  provider: 'anthropic',
  model: 'claude-opus-5-6',
  agentic: true,
  cwd: process.cwd(),
});

const { result } = await runReviewEngine({
  cwd: process.cwd(),
  base: 'origin/main',
  head: 'HEAD',
  harness,
  mode: 'strict',
});
```

See the [Review Engine Architecture](https://docs.detektive.dev/architecture/review-engine/) for details.

## License

Apache-2.0. See [`LICENSE`](./LICENSE).
