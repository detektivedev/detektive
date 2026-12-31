import {
  CreateReviewResponse,
  type ReviewResult,
  SuppressionLookupRequest,
  SuppressionLookupResponse,
} from '@detektive/schema';
import type { FetchLike } from './api.js';

export interface BackendClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: FetchLike;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

export async function lookupBackendSuppressions(
  options: BackendClientOptions & {
    repoId: string;
    fingerprints: string[];
  },
): Promise<Set<string>> {
  if (options.fingerprints.length === 0) {
    return new Set();
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const payload = SuppressionLookupRequest.parse({
    repoId: options.repoId,
    fingerprints: options.fingerprints.slice(0, 500),
  });

  const url = `${normalizeBaseUrl(options.baseUrl)}/v1/suppressions/lookup`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${options.token}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(
      `Detektive backend suppression lookup failed (${res.status} ${res.statusText}): ${detail.slice(0, 300)}`,
    );
  }

  const parsed = SuppressionLookupResponse.parse(await res.json());
  return new Set(parsed.suppressed.map((fp) => fp.toLowerCase()));
}

export async function ingestReviewToBackend(
  options: BackendClientOptions & {
    result: ReviewResult;
  },
): Promise<CreateReviewResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${normalizeBaseUrl(options.baseUrl)}/v1/reviews`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${options.token}`,
    },
    body: JSON.stringify(options.result),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(
      `Detektive backend review ingest failed (${res.status} ${res.statusText}): ${detail.slice(0, 300)}`,
    );
  }

  return CreateReviewResponse.parse(await res.json());
}
