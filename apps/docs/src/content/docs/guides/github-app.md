---
title: GitHub App
description: Configure a least-privilege, tenant-isolated GitHub App with @detektive/server (verified installation ownership, HMAC webhooks, and single-repository tokens).
---

For teams running `@detektive/server` (self-hosted or cloud), Detektive supports a **GitHub App** integration with strict tenant isolation and minimal permissions.

## Recommended GitHub App settings

When creating the App in GitHub (**Settings → Developer settings → GitHub Apps → New GitHub App**):

- **Installation scope:** Choose **"Only on this account"** for internal or self-hosted deployments. Only choose **"Any account"** if you operate a multi-tenant instance.
- **Webhook URL:** `https://<your-server>/webhooks/github`
- **Webhook secret:** Generate a random 32+ byte secret (`openssl rand -hex 32`).
- **Setup URL (redirect after install):** `https://<your-web-app>/settings`
- **Callback URL (GitHub OAuth):** `https://<your-server>/api/auth/callback/github`
- **Repository permissions (minimum required):**
  - `Contents`: **Read-only**
  - `Pull requests`: **Read & write**
  - `Checks`: **Read & write** _(optional)_
  - `Metadata`: **Read-only** _(mandatory)_
  - All other permissions: **No access**
- **Subscribe to events:** `Pull request`, `Installation`, `Installation repositories`

## Server environment variables

Configure both the GitHub OAuth credentials (used to prove installation ownership) and the GitHub App credentials in `apps/server/.env`:

```bash
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...

GITHUB_APP_ID=123456
GITHUB_APP_SLUG=your-detektive-app
GITHUB_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
GITHUB_APP_WEBHOOK_SECRET=...
```

## Security & tenant-isolation controls built into `@detektive/server`

1. **Verified installation binding (anti-hijacking):** `POST /v1/github/installations/link` requires an active organization `owner` or `admin` session and verifies via GitHub's `GET /user/installations` (using the user's server-stored OAuth token) that the user actually controls the `installation_id`. Installations already bound to another workspace are rejected with `409 Conflict`.
2. **Strict tenant scoping:** Every installation and repository record is bound to a Better Auth `organization.id`. Listing (`GET /v1/github/installations`) and unlinking (`DELETE /v1/github/installations/:id`) are strictly filtered by the caller's verified organization membership.
3. **Single-repository short-lived tokens:** `mintScopedInstallationToken()` refuses to mint unscoped org-wide tokens — callers must pass explicit `repositoryIds` and minimal permissions (`contents: read`, `pull_requests: write`). Repository sync uses a `metadata: read` token that is immediately revoked via `DELETE /installation/token` in a `finally` block.
4. **Constant-time webhook verification & replay protection:** `POST /webhooks/github` verifies `X-Hub-Signature-256` against the raw body using `crypto.timingSafeEqual` and atomically deduplicates `X-GitHub-Delivery` UUIDs in Postgres (`github_webhook_delivery`).
5. **Lifecycle enforcement:** `installation` `suspend` and `deleted` webhooks immediately halt PR dispatching and cascade-remove repository records.
6. **Secretless GitHub Actions OIDC:** Linked repositories can authenticate workflow runs directly to `/v1/reviews` and `/v1/suppressions` using short-lived RS256 OIDC JWTs (`use-oidc: true` + `permissions: id-token: write`), verified against GitHub's JWKS with strict audience, immutable `repository_id` tenant lookup, and cross-repository mismatch rejection (`403`).
