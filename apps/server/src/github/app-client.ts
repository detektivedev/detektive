import { createHmac, createSign, timingSafeEqual } from 'node:crypto';
import type { GitHubAppConfig } from '../config.js';

export type FetchLike = typeof fetch;

export interface ScopedInstallationPermissions {
  contents?: 'read';
  pull_requests?: 'read' | 'write';
  checks?: 'read' | 'write';
  metadata?: 'read';
}

export interface ScopedInstallationToken {
  token: string;
  expiresAt: string;
  permissions: Record<string, string>;
}

export interface VerifiedUserInstallation {
  installationId: number;
  accountLogin: string;
  accountType: 'Organization' | 'User';
  repositorySelection: 'all' | 'selected';
}

export interface GitHubSyncedRepository {
  githubRepoId: number;
  fullName: string;
  isPrivate: boolean;
}

const GITHUB_API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'detektive-server',
};

const SHA256_SIG_RE = /^sha256=([0-9a-f]{64})$/i;

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

export function normalizePrivateKeyPem(raw: string): string {
  return raw.trim().replaceAll('\\n', '\n');
}

/**
 * Mints a short-lived RS256 GitHub App JWT (max 10 minutes per GitHub spec).
 */
export function createAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSeconds - 60,
      exp: nowSeconds + 540,
      iss: appId,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(normalizePrivateKeyPem(privateKeyPem)));
  return `${signingInput}.${signature}`;
}

/**
 * Constant-time HMAC-SHA256 verification of GitHub's `X-Hub-Signature-256` header
 * over the exact raw webhook request body.
 */
export function verifyWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
): boolean {
  if (!signatureHeader || !webhookSecret) {
    return false;
  }
  const match = SHA256_SIG_RE.exec(signatureHeader.trim());
  const providedHex = match?.[1];
  if (!providedHex) {
    return false;
  }

  const expectedHex = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Mints a repository-scoped, minimal-permission installation access token.
 * Refuses to mint an unscoped org-wide token by requiring at least one repository ID.
 */
export async function mintScopedInstallationToken(options: {
  config: GitHubAppConfig;
  installationId: number;
  repositoryIds: readonly number[];
  permissions?: ScopedInstallationPermissions;
  fetchImpl?: FetchLike;
}): Promise<ScopedInstallationToken> {
  if (options.repositoryIds.length === 0) {
    throw new Error(
      'Refusing to mint unscoped installation token: at least one repositoryId is required.',
    );
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const jwt = createAppJwt(options.config.appId, options.config.privateKey);
  const permissions: ScopedInstallationPermissions = options.permissions ?? {
    contents: 'read',
    pull_requests: 'write',
  };

  const url = `${options.config.apiUrl}/app/installations/${options.installationId}/access_tokens`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      ...GITHUB_API_HEADERS,
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      repository_ids: options.repositoryIds,
      permissions,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(
      `Failed to mint scoped GitHub installation token (${res.status}): ${detail.slice(0, 300)}`,
    );
  }

  const body = (await res.json()) as {
    token?: unknown;
    expires_at?: unknown;
    permissions?: unknown;
  };
  if (typeof body.token !== 'string' || typeof body.expires_at !== 'string') {
    throw new Error('GitHub access_tokens response missing token or expires_at.');
  }

  return {
    token: body.token,
    expiresAt: body.expires_at,
    permissions:
      typeof body.permissions === 'object' && body.permissions !== null
        ? (body.permissions as Record<string, string>)
        : {},
  };
}

/**
 * Revokes a short-lived installation token immediately after a review job finishes.
 */
export async function revokeInstallationToken(options: {
  apiUrl: string;
  token: string;
  fetchImpl?: FetchLike;
}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  await fetchImpl(`${options.apiUrl}/installation/token`, {
    method: 'DELETE',
    headers: {
      ...GITHUB_API_HEADERS,
      Authorization: `Bearer ${options.token}`,
    },
  });
}

interface RawUserInstallation {
  id?: unknown;
  repository_selection?: unknown;
  account?: {
    login?: unknown;
    type?: unknown;
  };
}

/**
 * Verifies via GitHub's `GET /user/installations` that the authenticated GitHub user
 * actually has access to `installationId`, preventing cross-tenant installation hijacking.
 */
export async function verifyUserOwnsInstallation(options: {
  apiUrl: string;
  userAccessToken: string;
  installationId: number;
  fetchImpl?: FetchLike;
}): Promise<VerifiedUserInstallation | null> {
  const fetchImpl = options.fetchImpl ?? fetch;

  for (let page = 1; page <= 10; page += 1) {
    const url = `${options.apiUrl}/user/installations?per_page=100&page=${page}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        ...GITHUB_API_HEADERS,
        Authorization: `Bearer ${options.userAccessToken}`,
      },
    });

    if (!res.ok) {
      return null;
    }

    const body = (await res.json()) as { installations?: RawUserInstallation[] };
    const installations = body.installations ?? [];
    for (const item of installations) {
      if (item.id === options.installationId) {
        const accountLogin =
          typeof item.account?.login === 'string' ? item.account.login : 'unknown';
        const accountType = item.account?.type === 'Organization' ? 'Organization' : 'User';
        const repositorySelection = item.repository_selection === 'all' ? 'all' : 'selected';
        return {
          installationId: options.installationId,
          accountLogin,
          accountType,
          repositorySelection,
        };
      }
    }

    if (installations.length < 100) {
      break;
    }
  }

  return null;
}

interface RawInstallationRepo {
  id?: unknown;
  full_name?: unknown;
  private?: unknown;
}

/**
 * Lists repositories visible to an installation using a metadata-only token (no code read,
 * no PR write) and immediately revokes the token in a `finally` block.
 */
export async function listInstallationRepositories(options: {
  config: GitHubAppConfig;
  installationId: number;
  fetchImpl?: FetchLike;
}): Promise<GitHubSyncedRepository[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const jwt = createAppJwt(options.config.appId, options.config.privateKey);

  const tokenRes = await fetchImpl(
    `${options.config.apiUrl}/app/installations/${options.installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        ...GITHUB_API_HEADERS,
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        permissions: { metadata: 'read' },
      }),
    },
  );

  if (!tokenRes.ok) {
    const detail = await tokenRes.text().catch(() => '');
    throw new Error(
      `Failed to mint metadata-only installation token (${tokenRes.status}): ${detail.slice(0, 300)}`,
    );
  }

  const tokenBody = (await tokenRes.json()) as { token?: unknown };
  if (typeof tokenBody.token !== 'string') {
    throw new Error('GitHub access_tokens response missing token.');
  }
  const metadataToken = tokenBody.token;

  try {
    const repos: GitHubSyncedRepository[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const res = await fetchImpl(
        `${options.config.apiUrl}/installation/repositories?per_page=100&page=${page}`,
        {
          method: 'GET',
          headers: {
            ...GITHUB_API_HEADERS,
            Authorization: `Bearer ${metadataToken}`,
          },
        },
      );

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(
          `Failed to list installation repositories (${res.status}): ${detail.slice(0, 300)}`,
        );
      }

      const body = (await res.json()) as { repositories?: RawInstallationRepo[] };
      const batch = body.repositories ?? [];
      for (const repo of batch) {
        if (typeof repo.id === 'number' && typeof repo.full_name === 'string') {
          repos.push({
            githubRepoId: repo.id,
            fullName: repo.full_name,
            isPrivate: Boolean(repo.private),
          });
        }
      }

      if (batch.length < 100) {
        break;
      }
    }
    return repos;
  } finally {
    await revokeInstallationToken({
      apiUrl: options.config.apiUrl,
      token: metadataToken,
      fetchImpl,
    }).catch(() => undefined);
  }
}

export function getGitHubAppInstallUrl(config?: GitHubAppConfig): string | null {
  if (!config?.slug) {
    return null;
  }
  return `https://github.com/apps/${encodeURIComponent(config.slug)}/installations/new`;
}
