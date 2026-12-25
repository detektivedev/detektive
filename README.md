# Detektive

**The open, high-signal AI code reviewer.** Detektive reviews pull requests
quietly — confidence-gated and comment-budgeted — proposes **fixes it has
actually run against your tests**, lets you dispute wrong findings so it stops
repeating them, and can measure its own accuracy on your repo. Bring your own
LLM key.

> Status: early scaffold. The architecture and contracts are in place; review
> orchestration is being built.

## Why Detektive

Developers reject a large share of AI review comments, and false positives are
the top reason teams abandon these tools. Detektive's wedge is **earned trust**:

- **Verified fixes** — every suggestion is run against your tests/build before
  it's posted, and labelled `verified` or `unverified`.
- **Dispute-and-learn** — dismiss a finding and Detektive remembers (inline
  offline, or in the backend when connected), so it never re-raises it.
- **Structural quiet** — confidence gating + a per-PR comment budget, so you get
  signal, not noise.
- **Self-measured accuracy** — run `detektive bench` on your own merged PRs.

## Repository layout

This is a pnpm + Turborepo monorepo. The core is **Apache-2.0**; the `ee/`
directory is a commercial Enterprise Edition (see `ee/LICENSE`).

```
packages/
  schema/   @detektive/schema — the shared review-result contract (keystone)
  llm/      @detektive/llm — extensible LLM harness (Detektive BYO-key, Claude Code, OpenCode, custom)
  cli/      @detektive/cli — the review engine + `detektive` command
  ui/       @detektive/ui — brand theme (daisyUI), fonts and logos for docs and web
apps/
  server/   @detektive/server — Hono backend (ingest, suppressions API)
  web/      @detektive/web — Angular dashboard
ee/         Enterprise Edition features (commercial license)
```

## Stack

TypeScript · pnpm + Turborepo · Hono + Zod (backend) · Postgres + Drizzle ·
Angular (dashboard) · Vercel AI SDK (BYO-key, multi-provider).

## Develop

```bash
pnpm install
pnpm dev           # run server, web, and package watchers together
pnpm build         # build all packages
pnpm typecheck     # typecheck all packages
pnpm --filter @detektive/cli dev -- review --help
```

## License

Apache-2.0 for the core (see `LICENSE`). The `ee/` directory is licensed
separately (see `ee/LICENSE`).
