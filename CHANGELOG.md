# Changelog

All notable changes to Detektive will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-27

Initial public release of Detektive's open-source core packages (`@detektive/schema`, `@detektive/llm`, `@detektive/engine`, and `@detektive/cli`).

### Added

- **`@detektive/schema`**: Browser-safe Zod v4 contracts (`ReviewResult`, `Finding`, `Fix`, `FixVerification`, `Suppression`, RFC 9457 `ProblemDetails`), mandatory-reason inline disable parser (`parseInlineDisable`), and Node-only SHA-256 fingerprinting under `@detektive/schema/node`.
- **`@detektive/llm`**: Extensible `Harness` interface and registry (`defineHarness`, `registerHarness`, `createHarness`), built-in BYO-key `detektive` harness (Anthropic, OpenAI, Google, OpenRouter, and OpenAI-compatible `custom` endpoints via `--base-url` / `baseUrl`) with sandboxed read-only workspace tools (`read_file`, `list_files`, `grep_search`, `git_show`), plus `claudecode` (`@anthropic-ai/claude-agent-sdk`) and `opencode` (`@opencode/client` + `@opencode/sdk`) adapters.
- **`@detektive/engine`**: End-to-end 4-stage review pipeline:
  - Stage 1: 3-dot `merge-base` diffing, detached worktrees, noise filtering, `.detektiveignore`, line-numbered diffs, base-revision guideline discovery, touched package manifests, and semantic chunking.
  - Stage 2: Parallel Dual-Seat agentic discovery (`High-Impact 2-Hop` + `Thorough 12-Lens`) and Second-Look coverage sweep over unopened/quiet files.
  - Stage 3: 3-state agentic verifier (`confirmed` | `uncertain` | `rejected`) with independent recheck for rejected bug/security findings and `strict` / `lenient` output modes.
  - Stage 4: Deterministic `codeQuote` line snapping, lexical Jaccard deduplication, SHA-256 fingerprinting, inline suppression filtering, confidence gating, and severity-weighted commenting budgets.
- **`@detektive/cli`**: `detektive review` command supporting BYO-key providers, Claude Code, OpenCode, `--mode strict|lenient`, `--budget`, `--confidence`, and `--json` output, plus scaffolded `suppressions` and `bench` subcommands.
- **Apps & Docs**: OpenAPI 3.2.0 Hono backend scaffold (`apps/server`), Angular dashboard scaffold (`apps/web`), shared daisyUI brand package (`packages/ui`), and Starlight documentation site (`apps/docs`).
