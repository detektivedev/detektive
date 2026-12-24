---
title: CLI Reference
description: Complete command and flag reference for the Detektive CLI (review, bench, and suppressions).
---

The `@detektive/cli` package provides the `detektive` command for reviewing git diffs, managing learned suppressions, and benchmarking accuracy on your own repository history.

## Running the CLI

During local development in the monorepo, run `detektive` through pnpm:

```bash
pnpm --filter @detektive/cli dev -- --help
```

Or run the built binary after `pnpm build`:

```bash
pnpm --filter @detektive/cli exec detektive --help
```

---

## `detektive review`

Review the diff between two git refs and emit confidence-gated, comment-budgeted findings.

```bash
detektive review [options]
```

### Options

| Flag                       | Default                               | Description                                                                                                                    |
| -------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `--base <ref>`             | `origin/main`                         | Base git ref to diff against.                                                                                                  |
| `--head <ref>`             | `HEAD`                                | Head git ref to review.                                                                                                        |
| `--harness <name>`         | `detektive`                           | LLM harness to run (`detektive`, `claudecode`, `opencode`, or any registered custom harness).                                  |
| `--provider <name>`        | `anthropic` _(for `detektive`)_       | LLM provider (`anthropic`, `openai`, or `google` for `detektive`; or an OpenCode provider ID when using `--harness opencode`). |
| `--model <id>`             | `claude-opus-5-6` _(for `detektive`)_ | Model identifier. Defaults to `claude-opus-5-6` for `detektive`, and to the underlying harness's default otherwise.            |
| `--permission-mode <mode>` | `read-only`                           | Tool permission policy for agentic harnesses: `read-only`, `default`, `auto`, or `bypass`.                                     |
| `--max-turns <n>`          | _(unset)_                             | Maximum number of agentic turns (positive integer) for agent harnesses such as `claudecode`.                                   |
| `--opencode-url <url>`     | _(unset)_                             | Explicit OpenCode server URL when using `--harness opencode` (bypasses local service discovery).                               |
| `--opencode-mode <mode>`   | `auto`                                | OpenCode backend resolution strategy: `auto`, `client`, or `sdk`.                                                              |
| `--budget <n>`             | `10`                                  | Maximum number of review comments to post in this run.                                                                         |
| `--confidence <n>`         | `0.7`                                 | Confidence floor in `0..1`; findings scored below this threshold are dropped.                                                  |
| `--repo <owner/name>`      | _(unset)_                             | Repository slug embedded in the emitted `ReviewResult` (falls back to `unknown/unknown`).                                      |
| `--pr <number>`            | _(unset)_                             | Pull request number embedded in the emitted `ReviewResult` (falls back to `1`).                                                |
| `--json`                   | `false`                               | Emit the raw schema-v1 `ReviewResult` JSON document to `stdout`.                                                               |

### Examples

Review the current branch against `origin/main` using the default BYO-key `detektive` harness:

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
detektive review --base origin/main --head HEAD --repo acme/api --pr 42
```

Use OpenAI or Google with the built-in `detektive` harness:

```bash
export OPENAI_API_KEY="sk-..."
detektive review --provider openai --model gpt-5 --budget 5 --confidence 0.8

export GOOGLE_GENERATIVE_AI_API_KEY="..."
detektive review --provider google --model gemini-2.5-pro --json
```

Run a read-only agentic review via Claude Code:

```bash
detektive review \
  --harness claudecode \
  --permission-mode read-only \
  --max-turns 12 \
  --json
```

Run an agentic review via OpenCode (auto-connecting to a local service or falling back to an embedded SDK server):

```bash
detektive review \
  --harness opencode \
  --opencode-mode auto \
  --provider anthropic \
  --model claude-sonnet-4-5 \
  --permission-mode read-only
```

Connect directly to a running OpenCode server:

```bash
detektive review \
  --harness opencode \
  --opencode-mode client \
  --opencode-url http://127.0.0.1:4096
```

### JSON Output Contract (`--json`)

When `--json` is passed, `detektive review` writes a `ReviewResult` object (defined in `@detektive/schema`, `SCHEMA_VERSION = 1`) to `stdout`:

```json
{
  "schemaVersion": 1,
  "repo": "acme/api",
  "pr": 42,
  "commit": "HEAD",
  "baseCommit": "origin/main",
  "createdAt": "2026-12-24T12:00:00.000Z",
  "findings": [],
  "metrics": {
    "posted": 0,
    "suppressed": 0,
    "budget": 10,
    "confidenceFloor": 0.7,
    "model": "claude-opus-5-6"
  }
}
```

> **Note:** Review orchestration is actively being built according to the [Review Engine Architecture RFC](/architecture/review-engine/). Today, `detektive review` validates harness configuration and credentials fail-fast, then emits a schema-valid empty `ReviewResult` envelope.

---

## `detektive bench`

Measure Detektive's precision and recall directly on your repository's recently merged pull requests.

```bash
detektive bench [options]
```

### Options

| Flag              | Default | Description                                        |
| ----------------- | ------- | -------------------------------------------------- |
| `-n, --count <n>` | `20`    | Number of recently merged pull requests to sample. |

### Example

```bash
detektive bench --count 25
```

> **Status:** Command scaffolded; full benchmark replay is scheduled for Phase 5 of the Review Engine rollout.

---

## `detektive suppressions`

List or inspect learned suppressions for the current repository.

```bash
detektive suppressions [action]
```

### Arguments

| Argument   | Default | Description                                       |
| ---------- | ------- | ------------------------------------------------- |
| `[action]` | `list`  | Action to perform: `list` or `why <fingerprint>`. |

### Inline Suppressions (Offline Floor)

Even without connecting to `@detektive/server`, you can suppress any finding directly in source code using Detektive's mandatory-reason inline directives (parsed by `parseInlineDisable()` in `@detektive/schema`):

```ts
// detektive-disable-next-line security/sql-injection: table name comes from static allowlist
const rows = db.query(`SELECT * FROM ${safeTable}`);

const raw = legacyParse(input); // detektive-disable correctness/unchecked-error: handled by outer boundary
```

A non-empty reason after `:` is required so every suppression documents _why_ the finding was dismissed.

> **Status:** Command scaffolded; backend suppression lookup (`list` and `why <fingerprint>`) is scheduled for Phase 4 of the Review Engine rollout.
