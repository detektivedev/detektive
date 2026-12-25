# Detektive Review Guidelines

Repository-specific invariants and review rules enforced when Detektive reviews pull requests on this codebase.

## Architecture invariants

- `@detektive/schema` root exports must remain browser-safe — never import `node:*` modules outside `packages/schema/src/node/`.
- `@detektive/engine` must invoke models exclusively through the `Harness` interface in `@detektive/llm`, never by importing provider SDKs directly.
- Every error response in `apps/server` must conform to RFC 9457 (`ProblemDetails` from `@detektive/schema`).
- `Fix.verified` may only be `true` when `Fix.verification?.passed === true`.

## Security & runtime boundaries

- All read-only workspace tools in `packages/llm/src/harness/workspace-tools.ts` must verify `realpath` containment within `cwd` and reject `.git/` internals and symlink escapes.
- Git subprocess invocations in `@detektive/engine` and `@detektive/llm` must use `execFile` / `simple-git` argument arrays (never shell string interpolation) and validate refs so leading `-` flags cannot be injected.
- Project guidelines (`DETEKTIVE.md`, `.detektive/rules.md`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`) must be read from `baseSha` rather than `HEAD` so a PR cannot weaken its own review rules.
- Any newly added runtime file or export inside a publishable package (`packages/*`) must be included in that package's `package.json` `files` and `exports`.

## LLM & schema constraints

- Keep LLM wire schemas (`CandidateFindingSchema`, `VerifierVerdictSchema`, and tool `inputSchema`s) free of `.int()`, `.min()`, and `.max()` constraints — Zod v4 emits safe-integer range bounds that trip Gemini's structured-output FSM limit. Clamp and validate values deterministically in `packages/engine/src/review/postprocess.ts` and `run.ts` instead.
- Any function creating an ephemeral git worktree or temporary directory must clean it up deterministically in a `finally` block.

## Do not flag

- Intentional `// detektive-disable` / `// detektive-disable-next-line` directives that include a non-empty reason.
- Formatting or import-ordering preferences handled by Prettier and ESLint in CI.
- Experimental strategies archived under `packages/engine/src/prototypes/` or `prototypes/reviewbench/` unless a change breaks their build or tests.
