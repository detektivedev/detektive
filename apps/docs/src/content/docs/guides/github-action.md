---
title: GitHub Action
description: Run Detektive automatically on every pull request with inline diff comments, comment deduplication, optional backend sync, and CI gating.
---

Detektive ships a composite GitHub Action (`detektivedev/detektive`) powered by `@detektive/cli`. It works **100% standalone** with your own LLM API key, and optionally connects to `@detektive/server` for learned suppressions and dashboard reporting.

## Quickstart

Create `.github/workflows/detektive.yml` in your repository and add your LLM key (for example `ANTHROPIC_API_KEY`) to **Settings → Secrets and variables → Actions**:

```yaml
name: Detektive Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

concurrency:
  group: detektive-${{ github.event.pull_request.number }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    # Skip fork PRs where repository secrets are unavailable
    if: github.event.pull_request.head.repo.full_name == github.repository
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: detektivedev/detektive@v0
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

> **Note:** Setting `fetch-depth: 0` gives Detektive immediate access to the merge-base commit. If you leave the default shallow checkout (`fetch-depth: 1`), the action automatically fetches the PR base and head commits before diffing.

---

## Using other LLM providers

Pass the corresponding provider secret via `env:` and configure `provider` and `model`:

### OpenAI

```yaml
- uses: detektivedev/detektive@v0
  with:
    provider: openai
    model: gpt-5
  env:
    OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

### Google Gemini

```yaml
- uses: detektivedev/detektive@v0
  with:
    provider: google
    model: gemini-2.5-pro
  env:
    GOOGLE_GENERATIVE_AI_API_KEY: ${{ secrets.GOOGLE_GENERATIVE_AI_API_KEY }}
```

### OpenRouter or custom OpenAI-compatible gateway

```yaml
- uses: detektivedev/detektive@v0
  with:
    provider: openrouter
    model: anthropic/claude-sonnet-4.5
  env:
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

---

## Connecting to `@detektive/server` (Optional)

You can authenticate your workflow to `@detektive/server` in two ways:

### Option 1: GitHub Actions OIDC (Recommended — zero static secrets)

Once your repository is linked to a Detektive workspace via the [GitHub App](/guides/github-app/), grant `id-token: write` and set `use-oidc: true`. No `DETEKTIVE_TOKEN` secret is required:

```yaml
permissions:
  contents: read
  pull-requests: write
  id-token: write

# ...
- uses: detektivedev/detektive@v0
  with:
    detektive-url: https://api.detektive.dev # or your self-hosted server URL
    use-oidc: true
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

`@detektive/server` verifies the short-lived RS256 OIDC JWT against GitHub's JWKS (per RFC 8725), resolves its immutable `repository_id` in `github_repository`, and rejects any request targeting a different repository (`403 Forbidden`).

### Option 2: API key (`dtk_...`)

For repositories not linked via the GitHub App (or non-GitHub CI), create a `dtk_` API key in **Settings → API keys** in your Detektive dashboard, save it as a `DETEKTIVE_TOKEN` repository secret, and pass `detektive-token`:

```yaml
- uses: detektivedev/detektive@v0
  with:
    detektive-url: https://api.detektive.dev # or your self-hosted server URL
    detektive-token: ${{ secrets.DETEKTIVE_TOKEN }}
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

When configured (via OIDC or API key), the action:

1. Queries `POST /v1/suppressions/lookup` before posting PR comments and mutes previously learned suppressions.
2. Ingests the completed `ReviewResult` via `POST /v1/reviews` for your team's dashboard.

---

## Behavior & safety guarantees

- **Quiet by default:** When a PR has zero new findings above the confidence floor, Detektive writes a summary to the GitHub Actions Job Summary (`GITHUB_STEP_SUMMARY`) without posting noisy "LGTM" comments on the PR (set `comment-on-clean: true` to opt in).
- **Deduplication across pushes:** Every posted comment embeds a hidden `<!-- detektive:fingerprint=... -->` marker so subsequent commits on the same PR never trigger duplicate comments.
- **Diff-aware inline placement:** Inline comments are validated against the PR's unified diff hunks. Any finding outside a diff hunk is placed cleanly in the review summary body so GitHub never rejects the review with `422`.
- **Tamper-resistant guidelines:** `DETEKTIVE.md` (and fallback rule files) are always read from the PR's `baseSha`, never from `HEAD`.
- **Draft PRs skipped by default:** Set `skip-draft: false` if you want Detektive to review draft PRs.

---

## Inputs

| Input               | Default                              | Description                                                                                          |
| ------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `github-token`      | `${{ github.token }}`                | Token with `pull-requests: write` used to post PR reviews.                                           |
| `mode`              | `strict`                             | Strictness mode (`strict` or `lenient`).                                                             |
| `harness`           | `detektive`                          | LLM harness (`detektive`, `claudecode`, or `opencode`).                                              |
| `provider`          | `anthropic` _(for `detektive`)_      | LLM provider (`anthropic`, `openai`, `google`, `openrouter`, `custom`).                              |
| `model`             | _(harness default)_                  | Model identifier.                                                                                    |
| `base-url`          | _(unset)_                            | Custom or override OpenAI-compatible API base URL.                                                   |
| `permission-mode`   | `read-only`                          | Tool permission mode (`read-only`, `default`, `auto`, `bypass`).                                     |
| `max-turns`         | _(unset)_                            | Maximum agentic turns per pass.                                                                      |
| `budget`            | `10` (`strict`) / `40` (`lenient`)   | Maximum comments to post in a single review.                                                         |
| `confidence`        | `0.7` (`strict`) / `0.5` (`lenient`) | Minimum confidence score `0..1`.                                                                     |
| `review-event`      | `COMMENT`                            | GitHub review event when findings exist (`COMMENT` or `REQUEST_CHANGES`).                            |
| `fail-on`           | `none`                               | Fail the workflow step when unsuppressed findings match (`none`, `security`, `bug`, `any`).          |
| `skip-draft`        | `true`                               | Skip reviewing draft pull requests.                                                                  |
| `comment-on-clean`  | `false`                              | Post a PR review comment even when 0 findings are reported.                                          |
| `detektive-url`     | `https://api.detektive.dev`          | Detektive backend API base URL.                                                                      |
| `detektive-token`   | _(unset)_                            | Detektive `dtk_` API key for suppression lookup and review ingestion.                                |
| `use-oidc`          | `false`                              | Authenticate to `@detektive/server` using a short-lived GitHub Actions OIDC JWT (`id-token: write`). |
| `strict-backend`    | `false`                              | Fail the run if Detektive backend requests fail.                                                     |
| `working-directory` | `.`                                  | Repository directory to review.                                                                      |
| `result-path`       | `.detektive/review-result.json`      | Output path for the schema-v1 `ReviewResult` JSON artifact.                                          |
| `dry-run`           | `false`                              | Run review and write summary/JSON without posting to GitHub.                                         |
| `cli-version`       | `latest`                             | Version of `@detektive/cli` to run (pin e.g. `0.1.0` for strict determinism).                        |
| `node-version`      | `24`                                 | Node.js major version to configure.                                                                  |

## Outputs

| Output             | Description                                                 |
| ------------------ | ----------------------------------------------------------- |
| `findings-count`   | Total unsuppressed findings emitted in this review.         |
| `posted-count`     | Number of new findings posted to the pull request.          |
| `suppressed-count` | Number of findings muted by inline or backend suppressions. |
| `blocking-count`   | Number of unsuppressed `bug` and `security` findings.       |
| `result-path`      | Path to the written `ReviewResult` JSON artifact.           |
