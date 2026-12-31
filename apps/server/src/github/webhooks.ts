import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { Context } from 'hono';
import type { GitHubAppConfig } from '../config.js';
import type { ServerDatabase } from '../db/index.js';
import { githubInstallation, githubRepository, githubWebhookDelivery } from '../db/schema.js';
import { problemResponse } from '../problem.js';
import { verifyWebhookSignature } from './app-client.js';

export interface PullRequestWebhookDispatch {
  deliveryId: string;
  organizationId: string;
  installationId: number;
  githubRepoId: number;
  repoFullName: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  isFork: boolean;
}

export interface GitHubWebhookHandlerOptions {
  db?: ServerDatabase;
  githubApp?: GitHubAppConfig;
  onPullRequestEvent?: (event: PullRequestWebhookDispatch) => void | Promise<void>;
}

interface RawWebhookRepo {
  id?: unknown;
  full_name?: unknown;
  private?: unknown;
}

interface RawGitHubWebhookPayload {
  action?: unknown;
  installation?: {
    id?: unknown;
  };
  repository?: {
    id?: unknown;
    full_name?: unknown;
    private?: unknown;
  };
  repositories_added?: RawWebhookRepo[];
  repositories_removed?: RawWebhookRepo[];
  pull_request?: {
    number?: unknown;
    draft?: unknown;
    base?: { sha?: unknown; repo?: { id?: unknown } };
    head?: { sha?: unknown; repo?: { id?: unknown } };
  };
}

const REVIEWABLE_PR_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

export async function handleGitHubWebhook(
  c: Context,
  options: GitHubWebhookHandlerOptions,
): Promise<Response> {
  if (!options.githubApp || !options.db) {
    return problemResponse(c, {
      status: 503,
      slug: 'github-app-unavailable',
      title: 'GitHub App Unavailable',
      detail: 'GitHub App webhook processing is not configured on this server.',
    });
  }

  const rawBody = await c.req.text();
  const signature = c.req.header('x-hub-signature-256');
  if (!verifyWebhookSignature(rawBody, signature, options.githubApp.webhookSecret)) {
    return problemResponse(c, {
      status: 401,
      slug: 'invalid-webhook-signature',
      title: 'Invalid Webhook Signature',
      detail: 'Missing or invalid X-Hub-Signature-256 header.',
    });
  }

  const event = c.req.header('x-github-event')?.trim();
  const deliveryId = c.req.header('x-github-delivery')?.trim();
  if (!event || !deliveryId) {
    return problemResponse(c, {
      status: 400,
      slug: 'missing-webhook-headers',
      title: 'Missing Webhook Headers',
      detail: 'Both X-GitHub-Event and X-GitHub-Delivery headers are required.',
    });
  }

  let payload: RawGitHubWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as RawGitHubWebhookPayload;
  } catch {
    return problemResponse(c, {
      status: 400,
      slug: 'invalid-json',
      title: 'Invalid JSON',
      detail: 'Webhook body is not valid JSON.',
    });
  }

  const installationId =
    typeof payload.installation?.id === 'number' ? payload.installation.id : null;

  // Atomic idempotency & replay check using deliveryId primary key.
  const insertedDelivery = await options.db
    .insert(githubWebhookDelivery)
    .values({
      deliveryId,
      event,
      installationId,
    })
    .onConflictDoNothing()
    .returning({ deliveryId: githubWebhookDelivery.deliveryId });

  if (insertedDelivery.length === 0) {
    return c.json({ received: true, status: 'duplicate' }, 200);
  }

  if (event === 'ping') {
    return c.json({ received: true, status: 'pong' }, 200);
  }

  if (event === 'installation' && installationId !== null) {
    const action = typeof payload.action === 'string' ? payload.action : '';
    if (action === 'deleted') {
      await options.db
        .delete(githubInstallation)
        .where(eq(githubInstallation.installationId, installationId));
      return c.json({ received: true, status: 'installation_deleted' }, 200);
    }
    if (action === 'suspend') {
      await options.db
        .update(githubInstallation)
        .set({ suspendedAt: new Date(), updatedAt: new Date() })
        .where(eq(githubInstallation.installationId, installationId));
      return c.json({ received: true, status: 'installation_suspended' }, 200);
    }
    if (action === 'unsuspend') {
      await options.db
        .update(githubInstallation)
        .set({ suspendedAt: null, updatedAt: new Date() })
        .where(eq(githubInstallation.installationId, installationId));
      return c.json({ received: true, status: 'installation_unsuspended' }, 200);
    }
    return c.json({ received: true, status: 'ignored' }, 200);
  }

  if (event === 'installation_repositories' && installationId !== null) {
    const boundRows = await options.db
      .select()
      .from(githubInstallation)
      .where(eq(githubInstallation.installationId, installationId))
      .limit(1);
    const bound = boundRows.at(0);

    if (!bound) {
      return c.json({ received: true, status: 'ignored_unlinked' }, 200);
    }

    const added = payload.repositories_added ?? [];
    for (const repo of added) {
      if (typeof repo.id === 'number' && typeof repo.full_name === 'string') {
        await options.db
          .insert(githubRepository)
          .values({
            id: randomUUID(),
            githubRepoId: repo.id,
            installationId,
            organizationId: bound.organizationId,
            fullName: repo.full_name,
            isPrivate: Boolean(repo.private),
            enabled: true,
          })
          .onConflictDoUpdate({
            target: githubRepository.githubRepoId,
            set: {
              fullName: repo.full_name,
              isPrivate: Boolean(repo.private),
              updatedAt: new Date(),
            },
          });
      }
    }

    const removedIds = (payload.repositories_removed ?? [])
      .map((r) => (typeof r.id === 'number' ? r.id : null))
      .filter((id): id is number => id !== null);
    if (removedIds.length > 0) {
      await options.db
        .delete(githubRepository)
        .where(
          and(
            eq(githubRepository.installationId, installationId),
            eq(githubRepository.organizationId, bound.organizationId),
            inArray(githubRepository.githubRepoId, removedIds),
          ),
        );
    }

    return c.json({ received: true, status: 'repositories_synced' }, 200);
  }

  if (event === 'pull_request' && installationId !== null) {
    const action = typeof payload.action === 'string' ? payload.action : '';
    if (!REVIEWABLE_PR_ACTIONS.has(action)) {
      return c.json({ received: true, status: 'ignored_action' }, 200);
    }

    const pr = payload.pull_request;
    const repo = payload.repository;
    if (
      !pr ||
      !repo ||
      typeof pr.number !== 'number' ||
      typeof repo.id !== 'number' ||
      typeof repo.full_name !== 'string' ||
      typeof pr.base?.sha !== 'string' ||
      typeof pr.head?.sha !== 'string'
    ) {
      return c.json({ received: true, status: 'ignored_incomplete' }, 200);
    }

    if (pr.draft === true) {
      return c.json({ received: true, status: 'ignored_draft' }, 200);
    }

    const boundRows = await options.db
      .select()
      .from(githubInstallation)
      .where(eq(githubInstallation.installationId, installationId))
      .limit(1);
    const bound = boundRows.at(0);

    if (bound?.suspendedAt !== null) {
      return c.json({ received: true, status: 'ignored_unlinked_or_suspended' }, 200);
    }

    const trackedRepos = await options.db
      .select()
      .from(githubRepository)
      .where(
        and(
          eq(githubRepository.githubRepoId, repo.id),
          eq(githubRepository.installationId, installationId),
          eq(githubRepository.organizationId, bound.organizationId),
        ),
      )
      .limit(1);
    const trackedRepo = trackedRepos.at(0);

    if (!trackedRepo?.enabled) {
      return c.json({ received: true, status: 'ignored_repo_disabled' }, 200);
    }

    const isFork =
      typeof pr.head.repo?.id === 'number' &&
      typeof pr.base.repo?.id === 'number' &&
      pr.head.repo.id !== pr.base.repo.id;

    if (options.onPullRequestEvent) {
      await options.onPullRequestEvent({
        deliveryId,
        organizationId: bound.organizationId,
        installationId,
        githubRepoId: repo.id,
        repoFullName: repo.full_name,
        prNumber: pr.number,
        baseSha: pr.base.sha,
        headSha: pr.head.sha,
        isFork,
      });
    }

    return c.json({ received: true, status: 'queued' }, 202);
  }

  return c.json({ received: true, status: 'ignored' }, 200);
}
