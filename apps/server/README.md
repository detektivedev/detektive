# @detektive/server

Backend API scaffold for [Detektive](https://github.com/detektivedev/detektive), built with [Hono](https://hono.dev), `@hono/zod-openapi`, and `@detektive/schema`.

> **Status:** Early API contract scaffold. Request validation, OpenAPI 3.2.0 export, and RFC 9457 `ProblemDetails` error responses are implemented and linted with Redocly + Spectral. Bearer JWT authentication and Postgres/Drizzle persistence are scheduled for Phase 4.

## Commands

```bash
pnpm --filter @detektive/server dev            # start dev server on http://localhost:3000
pnpm --filter @detektive/server build          # compile TypeScript and export dist/openapi.json
pnpm --filter @detektive/server test           # run API contract tests
pnpm lint:api                                  # export and lint OpenAPI spec (Redocly + Spectral)
```
