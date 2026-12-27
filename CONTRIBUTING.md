# Contributing to Detektive

Thank you for your interest in contributing to Detektive! We welcome bug reports, documentation improvements, new harness adapters, tests, and pull requests.

## Prerequisites

- **Node.js** `>= 20` (CI runs Node 24)
- **pnpm** `11.x` (`corepack enable` or install via [pnpm.io](https://pnpm.io))

## Getting Started

```bash
git clone https://github.com/detektivedev/detektive.git
cd detektive
pnpm install
pnpm build
```

## Workspace Commands

| Command                                             | Description                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| `pnpm dev`                                          | Run server, web dashboard, docs, and package watchers together   |
| `pnpm build`                                        | Build all packages and apps via Turborepo                        |
| `pnpm typecheck`                                    | Typecheck every workspace package                                |
| `pnpm lint`                                         | Run ESLint (type-aware) and OpenAPI linting (Redocly + Spectral) |
| `pnpm test`                                         | Run test suites across packages                                  |
| `pnpm format`                                       | Format files with Prettier                                       |
| `pnpm format:check`                                 | Check Prettier formatting without modifying files                |
| `pnpm --filter @detektive/cli dev -- review --help` | Run the CLI from source                                          |

## Architecture Invariants

Before opening a pull request, please review [`DETEKTIVE.md`](./DETEKTIVE.md). Key invariants enforced across the codebase:

- **`@detektive/schema` browser safety**: Never import `node:*` modules outside `packages/schema/src/node/`.
- **Harness isolation**: `@detektive/engine` must invoke LLMs exclusively through the `Harness` interface in `@detektive/llm`.
- **RFC 9457 errors**: Every error response in `apps/server` must conform to `ProblemDetails`.
- **Verified fix integrity**: `Fix.verified` may only be `true` when `Fix.verification?.passed === true`.
- **Workspace tool containment**: Read-only tools in `packages/llm/src/harness/workspace-tools.ts` must verify `realpath` containment inside `cwd` and reject `.git/` internals and symlink escapes.
- **Safe git invocations**: Always pass argument arrays to `execFile` / `simple-git` (never shell string interpolation) and validate refs against leading `-` option injection.

## Pull Request Checklist

1. Keep changes focused and consistent with the surrounding style.
2. Add or update unit tests for behavioral changes.
3. Update documentation in `apps/docs/` or package READMEs if flags, APIs, or behavior change.
4. Ensure all local checks pass before pushing:
   ```bash
   pnpm format:check
   pnpm build
   pnpm lint
   pnpm typecheck
   pnpm exec turbo run test --filter=!@detektive/web
   ```

## Licensing

By contributing to the open-source core (`packages/`, `apps/`, and root files), you agree that your contributions will be licensed under the **Apache License 2.0** (see [`LICENSE`](./LICENSE)).

The `ee/` directory is licensed separately (see [`ee/LICENSE`](./ee/LICENSE)).

## Code of Conduct

All participants in this project are expected to follow our [Code of Conduct](./CODE_OF_CONDUCT.md).
