import type { GitHubPullRequestContext } from './context.js';
import type { GitHubInlineComment, GitHubReviewEvent } from './format.js';

export type FetchLike = typeof fetch;

export interface CreateReviewPayload {
  commitId: string;
  body: string;
  event: GitHubReviewEvent;
  comments: GitHubInlineComment[];
}

interface RawGitHubComment {
  body?: unknown;
}

const GITHUB_HEADERS_BASE = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'detektive-github-action',
};

const MAX_COMMENT_PAGES = 10;

export async function listPullRequestReviewCommentBodies(
  ctx: GitHubPullRequestContext,
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<string[]> {
  const bodies: string[] = [];

  for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
    const url = `${ctx.apiUrl}/repos/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/pulls/${ctx.prNumber}/comments?per_page=100&page=${page}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        ...GITHUB_HEADERS_BASE,
        Authorization: `Bearer ${token}`,
      },
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `GitHub API failed listing PR comments (${res.status} ${res.statusText}): ${text.slice(0, 300)}`,
      );
    }

    const items = (await res.json()) as RawGitHubComment[];
    for (const item of items) {
      if (typeof item.body === 'string') {
        bodies.push(item.body);
      }
    }

    if (items.length < 100) {
      break;
    }
  }

  // Also fetch review bodies so findings previously reported outside diff hunks are deduplicated.
  const reviewsUrl = `${ctx.apiUrl}/repos/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/pulls/${ctx.prNumber}/reviews?per_page=100`;
  const reviewsRes = await fetchImpl(reviewsUrl, {
    method: 'GET',
    headers: {
      ...GITHUB_HEADERS_BASE,
      Authorization: `Bearer ${token}`,
    },
  });
  if (reviewsRes.ok) {
    const reviews = (await reviewsRes.json()) as RawGitHubComment[];
    for (const review of reviews) {
      if (typeof review.body === 'string') {
        bodies.push(review.body);
      }
    }
  }

  return bodies;
}

export async function createPullRequestReview(
  ctx: GitHubPullRequestContext,
  token: string,
  payload: CreateReviewPayload,
  fetchImpl: FetchLike = fetch,
): Promise<{ id: number }> {
  const url = `${ctx.apiUrl}/repos/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/pulls/${ctx.prNumber}/reviews`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      ...GITHUB_HEADERS_BASE,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      commit_id: payload.commitId,
      body: payload.body,
      event: payload.event,
      comments: payload.comments,
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(
      `GitHub API failed creating PR review (${res.status} ${res.statusText}): ${text.slice(0, 500)}`,
    );
  }

  const created = (await res.json()) as { id?: unknown };
  return { id: typeof created.id === 'number' ? created.id : 0 };
}
