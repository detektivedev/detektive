import type { FetchLike } from './api.js';

export interface RequestGitHubOidcTokenOptions {
  audience: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
}

export function isGitHubOidcAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env['ACTIONS_ID_TOKEN_REQUEST_URL']?.trim() && env['ACTIONS_ID_TOKEN_REQUEST_TOKEN']?.trim(),
  );
}

/**
 * Mints a short-lived GitHub Actions OIDC JWT scoped to `audience`
 * (requires `permissions: id-token: write` in the workflow).
 */
export async function requestGitHubOidcToken(
  options: RequestGitHubOidcTokenOptions,
): Promise<string> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  const requestUrl = env['ACTIONS_ID_TOKEN_REQUEST_URL']?.trim();
  const requestToken = env['ACTIONS_ID_TOKEN_REQUEST_TOKEN']?.trim();
  if (!requestUrl || !requestToken) {
    throw new Error(
      'GitHub Actions OIDC environment variables (ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN) are missing. Grant `permissions: id-token: write` to the workflow job.',
    );
  }

  const normalizedAudience = options.audience.trim().replace(/\/+$/, '');
  const url = new URL(requestUrl);
  url.searchParams.set('audience', normalizedAudience);

  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${requestToken}`,
      Accept: 'application/json; api-version=2.0',
      'User-Agent': 'detektive-github-action',
    },
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(
      `Failed to mint GitHub Actions OIDC token (${res.status} ${res.statusText}): ${detail.slice(0, 300)}`,
    );
  }

  const body = (await res.json()) as { value?: unknown };
  if (typeof body.value !== 'string' || body.value.length === 0) {
    throw new Error('GitHub Actions OIDC endpoint returned an empty token.');
  }

  return body.value;
}
