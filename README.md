# Detektive

[![CI](https://github.com/detektivedev/detektive/actions/workflows/ci.yml/badge.svg)](https://github.com/detektivedev/detektive/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

**The open, high-signal AI code reviewer.** Detektive reviews pull requests
quietly — confidence-gated and comment-budgeted — using a dual-seat agentic
pipeline and 3-state verifier. Bring your own LLM key (Anthropic, OpenAI,
Google) or delegate to read-only coding agent harnesses (Claude Code, OpenCode,
or your own custom harness).

Documentation: **[docs.detektive.dev](https://docs.detektive.dev)**

## Why Detektive

Developers dismiss a large share of AI review comments, and false positives are
the top reason teams turn reviewers off. Detektive is designed around **earned
trust**:

- **Dual-seat discovery + 3-state verification** — pairs a High-Impact 2-Hop
  audit (catching cross-file, wiring, and packaging regressions) with a Thorough
  12-Lens audit, a Second-Look sweep, and an independent verifier before
  emitting findings.
- **Structural quiet** — confidence gating, lexical deduplication, and a
  severity-weighted per-PR comment budget so you get signal, not noise.
- **Mandatory-reason suppressions** — dismiss false positives offline via
  `// detektive-disable-next-line <rule>: <reason>` directives with
  line-independent SHA-256 fingerprints (backend suppression sync coming next).
- **Verified fixes & self-measured accuracy (roadmap)** — isolated worktree
  test verification for proposed patches (`Fix.verified`) and `detektive bench`
  on your own merged PRs.

## Current Status (`v0.1.0`)

| Area                                                                                                     | Status      |
| -------------------------------------------------------------------------------------------------------- | ----------- |
| `@detektive/schema` — Zod v4 review contract, fingerprints, inline suppressions                          | Ready       |
| `@detektive/llm` — BYO-key (`detektive`), Claude Code, OpenCode, and custom harnesses                    | Ready       |
| `@detektive/engine` — Stages 1–4 (git/diff prep, dual-seat discovery, 3-state verifier, post-processing) | Ready       |
| `@detektive/cli` — `detektive review` & `detektive action` (human, JSON, & GitHub Action)                | Ready       |
| GitHub Action (`action.yml`) — PR inline comments, dedup, job summary, optional backend sync             | Ready       |
| Stage 5 execution-backed fix verification (`Fix.verified`)                                               | Planned     |
| `@detektive/server` & `@detektive/web` — Better Auth (email/GitHub/orgs/API keys), Drizzle + Postgres    | In progress |
| `detektive bench` & `detektive suppressions` CLI subcommands                                             | Scaffolded  |

See the [Review Engine Architecture](https://docs.detektive.dev/architecture/review-engine/) for the full 5-stage design and rollout plan.

## Quickstart

Requires **Node.js >= 20**.

```bash
# Run with npx (or install globally with `npm install -g @detektive/cli`)
export ANTHROPIC_API_KEY="sk-ant-..."
npx @detektive/cli review --base origin/main --head HEAD

# Emit machine-readable ReviewResult JSON (schema v1)
npx @detektive/cli review --base origin/main --head HEAD --json

# Use OpenAI or Google with the built-in BYO-key harness
export OPENAI_API_KEY="sk-..."
npx @detektive/cli review --provider openai --model gpt-5

export GOOGLE_GENERATIVE_AI_API_KEY="..."
npx @detektive/cli review --provider google --model gemini-2.5-pro

# Use OpenRouter
export OPENROUTER_API_KEY="sk-or-..."
npx @detektive/cli review --provider openrouter --model anthropic/claude-sonnet-4.5

# Use any OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, internal gateway)
npx @detektive/cli review --provider custom --base-url http://localhost:11434/v1 --model qwen2.5-coder:32b

# Delegate to read-only Claude Code or OpenCode harnesses
npx @detektive/cli review --harness claudecode --permission-mode read-only
npx @detektive/cli review --harness opencode --opencode-mode auto
```

Add repo-specific review rules in a root `DETEKTIVE.md` (read from `baseSha` so
a PR cannot weaken its own review guidelines). See [`DETEKTIVE.md`](./DETEKTIVE.md)
for an example.

### GitHub Action

Run Detektive automatically on pull requests with [`action.yml`](./action.yml):

```yaml
name: Detektive Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    if: github.event.pull_request.head.repo.full_name == github.repository
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: detektivedev/detektive@v0
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

See the [GitHub Action Guide](https://docs.detektive.dev/guides/github-action/) for all inputs, outputs, other LLM providers, and optional `@detektive/server` suppression/dashboard sync.

## Repository layout

This is a pnpm + Turborepo monorepo. The core is **Apache-2.0**; the `ee/`
directory is licensed separately (see [`ee/LICENSE`](./ee/LICENSE)).

```text
packages/
  schema/     @detektive/schema — browser-safe Zod v4 review-result contract & Node fingerprints
  llm/        @detektive/llm — extensible LLM harness (detektive BYO-key, claudecode, opencode, custom)
  engine/     @detektive/engine — harness-agnostic review engine (git/diff, dual-seat, verifier, postprocess)
  cli/        @detektive/cli — the `detektive` CLI
  ui/         @detektive/ui — brand theme (daisyUI), fonts, and logos for docs and web
apps/
  server/     @detektive/server — Hono + OpenAPI 3.2 backend scaffold (review ingest, suppressions API)
  web/        @detektive/web — Angular dashboard scaffold
  docs/       @detektive/docs — Starlight documentation site
prototypes/   Research & ReviewBench evaluation scripts (not published to npm)
ee/           Enterprise Edition placeholder (commercial license)
```

## Develop

```bash
pnpm install
pnpm dev           # run server, web, docs, and package watchers together
pnpm build         # build all packages and apps
pnpm lint          # run type-aware ESLint + OpenAPI linting (Redocly & Spectral)
pnpm typecheck     # typecheck all workspaces
pnpm test          # run test suites
pnpm --filter @detektive/cli dev -- review --help
```

## Contributing & Community

- Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`DETEKTIVE.md`](./DETEKTIVE.md) before opening a pull request.
- Review [`SECURITY.md`](./SECURITY.md) for reporting security vulnerabilities privately.
- Follow our [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md).
- Track releases in [`CHANGELOG.md`](./CHANGELOG.md).

## License

Apache-2.0 for the core (see [`LICENSE`](./LICENSE)). The `ee/` directory is
licensed separately (see [`ee/LICENSE`](./ee/LICENSE)).
