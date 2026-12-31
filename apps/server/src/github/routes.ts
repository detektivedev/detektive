import { randomUUID } from 'node:crypto';
import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi';
import { ProblemDetails } from '@detektive/schema';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import type { GitHubAppConfig } from '../config.js';
import type { ServerDatabase } from '../db/index.js';
import { account, githubInstallation, githubRepository, member } from '../db/schema.js';
import type { AppEnv, SessionPrincipal } from '../middleware/auth.js';
import { PROBLEM_CONTENT_TYPE, problemResponse } from '../problem.js';
import {
  type FetchLike,
  getGitHubAppInstallUrl,
  listInstallationRepositories,
  verifyUserOwnsInstallation,
} from './app-client.js';

export interface RegisterGitHubRoutesOptions {
  db?: ServerDatabase;
  githubApp?: GitHubAppConfig;
  fetchImpl?: FetchLike;
}

const MAX_SAFE_ID = 9_007_199_254_740_991;

const problemContent = {
  [PROBLEM_CONTENT_TYPE]: {
    schema: ProblemDetails,
  },
};

const standardErrors = {
  400: { description: 'Malformed request syntax.', content: problemContent },
  401: { description: 'Missing or invalid authentication credentials.', content: problemContent },
  403: {
    description: 'Authenticated principal lacks organization permission or GitHub ownership.',
    content: problemContent,
  },
  404: {
    description: 'GitHub installation not found for this organization.',
    content: problemContent,
  },
  409: {
    description: 'GitHub installation is already linked to another organization.',
    content: problemContent,
  },
  422: { description: 'Request payload failed schema validation.', content: problemContent },
  429: {
    description: 'Rate limit exceeded.',
    headers: {
      'Retry-After': {
        description: 'Seconds to wait before retrying the request.',
        schema: { type: 'integer', format: 'int32', minimum: 1, maximum: 86400 },
      },
    },
    content: problemContent,
  },
  500: { description: 'Unexpected internal server error.', content: problemContent },
  503: { description: 'GitHub App is not configured on this server.', content: problemContent },
} as const;

const SafeGitHubId = z.number().int().min(1).max(MAX_SAFE_ID).openapi({ format: 'int64' });

const GitHubRepositoryItem = z
  .object({
    githubRepoId: SafeGitHubId,
    fullName: z.string().min(1).max(255),
    isPrivate: z.boolean(),
    enabled: z.boolean(),
  })
  .openapi('GitHubRepositoryItem');

const GitHubInstallationItem = z
  .object({
    installationId: SafeGitHubId,
    accountLogin: z.string().min(1).max(255),
    accountType: z.enum(['Organization', 'User']),
    repositorySelection: z.enum(['all', 'selected']),
    suspended: z.boolean(),
    repositories: z.array(GitHubRepositoryItem).max(1000),
  })
  .openapi('GitHubInstallationItem');

const ListGitHubInstallationsResponse = z
  .object({
    appConfigured: z.boolean(),
    installUrl: z.string().max(512).nullable(),
    organizationId: z.string().min(1).max(128).nullable(),
    installations: z.array(GitHubInstallationItem).max(100),
  })
  .openapi('ListGitHubInstallationsResponse');

const LinkGitHubInstallationRequest = z
  .object({
    installationId: SafeGitHubId,
  })
  .openapi('LinkGitHubInstallationRequest');

const UnlinkGitHubInstallationResponse = z
  .object({
    unlinked: z.literal(true),
    installationId: SafeGitHubId,
  })
  .openapi('UnlinkGitHubInstallationResponse');

const v1Security: Record<string, string[]>[] = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

const listInstallationsRoute = createRoute({
  method: 'get',
  path: '/v1/github/installations',
  operationId: 'listGitHubInstallations',
  tags: ['GitHub'],
  summary: 'List GitHub App installations for the active workspace',
  description:
    'Returns GitHub App installations and synced repositories strictly scoped to the caller active organization.',
  security: v1Security,
  responses: {
    200: {
      description: 'GitHub App installation status for the active workspace.',
      content: {
        'application/json': {
          schema: ListGitHubInstallationsResponse,
        },
      },
    },
    400: standardErrors[400],
    401: standardErrors[401],
    403: standardErrors[403],
    429: standardErrors[429],
    500: standardErrors[500],
  },
});

const linkInstallationRoute = createRoute({
  method: 'post',
  path: '/v1/github/installations/link',
  operationId: 'linkGitHubInstallation',
  tags: ['GitHub'],
  summary: 'Link a verified GitHub App installation to the active workspace',
  description:
    'Verifies via GitHub OAuth (/user/installations) that the authenticated organization admin actually owns the installation before binding it to the workspace.',
  security: v1Security,
  request: {
    body: {
      required: true,
      description: 'GitHub installation ID returned after installing the GitHub App.',
      content: {
        'application/json': {
          schema: LinkGitHubInstallationRequest,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'GitHub App installation verified and linked.',
      content: {
        'application/json': {
          schema: GitHubInstallationItem,
        },
      },
    },
    400: standardErrors[400],
    401: standardErrors[401],
    403: standardErrors[403],
    409: standardErrors[409],
    415: {
      description: 'Unsupported media type; expected application/json.',
      content: problemContent,
    },
    422: standardErrors[422],
    429: standardErrors[429],
    500: standardErrors[500],
    503: standardErrors[503],
  },
});

const unlinkInstallationRoute = createRoute({
  method: 'delete',
  path: '/v1/github/installations/{installationId}',
  operationId: 'unlinkGitHubInstallation',
  tags: ['GitHub'],
  summary: 'Unlink a GitHub App installation from the active workspace',
  description:
    'Removes the tenant binding and synced repository entries for a GitHub App installation owned by the active organization.',
  security: v1Security,
  request: {
    params: z.object({
      installationId: z
        .string()
        .regex(/^[0-9]{1,18}$/)
        .max(18),
    }),
  },
  responses: {
    200: {
      description: 'Installation unlinked from the workspace.',
      content: {
        'application/json': {
          schema: UnlinkGitHubInstallationResponse,
        },
      },
    },
    400: standardErrors[400],
    401: standardErrors[401],
    403: standardErrors[403],
    404: standardErrors[404],
    422: standardErrors[422],
    429: standardErrors[429],
    500: standardErrors[500],
    503: standardErrors[503],
  },
});

interface VerifiedOrgAccess {
  principal: SessionPrincipal;
  organizationId: string;
  role: string;
}

async function verifyOrgSessionAccess(
  c: Context<AppEnv>,
  db: ServerDatabase,
  requireAdmin: boolean,
): Promise<VerifiedOrgAccess | ReturnType<typeof problemResponse<403>>> {
  const principal = c.get('principal');
  if (principal.kind !== 'session') {
    return problemResponse(c, {
      status: 403,
      slug: 'session-required',
      title: 'Forbidden',
      detail: 'Managing GitHub App installations requires an interactive user session.',
    });
  }

  if (!principal.activeOrganizationId) {
    return problemResponse(c, {
      status: 403,
      slug: 'organization-required',
      title: 'Workspace Required',
      detail:
        'Select or create an organization workspace before linking a GitHub App installation.',
    });
  }

  const memberships = await db
    .select()
    .from(member)
    .where(
      and(
        eq(member.userId, principal.userId),
        eq(member.organizationId, principal.activeOrganizationId),
      ),
    )
    .limit(1);
  const membership = memberships.at(0);

  if (!membership) {
    return problemResponse(c, {
      status: 403,
      slug: 'not-organization-member',
      title: 'Forbidden',
      detail: 'Authenticated user is not a member of the active workspace.',
    });
  }

  if (requireAdmin && membership.role !== 'owner' && membership.role !== 'admin') {
    return problemResponse(c, {
      status: 403,
      slug: 'admin-role-required',
      title: 'Forbidden',
      detail: 'Only workspace owners and admins can link or unlink GitHub App installations.',
    });
  }

  return {
    principal,
    organizationId: principal.activeOrganizationId,
    role: membership.role,
  };
}

export function registerGitHubRoutes(
  app: OpenAPIHono<AppEnv>,
  options: RegisterGitHubRoutesOptions,
): void {
  const appConfigured = Boolean(options.githubApp);
  const installUrl = getGitHubAppInstallUrl(options.githubApp);

  app.openapi(listInstallationsRoute, async (c) => {
    if (!options.db) {
      return c.json(
        {
          appConfigured,
          installUrl,
          organizationId: null,
          installations: [],
        },
        200,
      );
    }

    const principal = c.get('principal');
    if (principal.kind !== 'session') {
      return problemResponse(c, {
        status: 403,
        slug: 'session-required',
        title: 'Forbidden',
        detail: 'Viewing GitHub App installations requires an interactive user session.',
      });
    }

    if (!principal.activeOrganizationId) {
      return c.json(
        {
          appConfigured,
          installUrl,
          organizationId: null,
          installations: [],
        },
        200,
      );
    }

    const access = await verifyOrgSessionAccess(c, options.db, false);
    if (access instanceof Response) {
      return access;
    }

    const installations = await options.db
      .select()
      .from(githubInstallation)
      .where(eq(githubInstallation.organizationId, access.organizationId));

    const repos = await options.db
      .select()
      .from(githubRepository)
      .where(eq(githubRepository.organizationId, access.organizationId));

    const reposByInstallation = new Map<number, typeof repos>();
    for (const repo of repos) {
      const list = reposByInstallation.get(repo.installationId) ?? [];
      list.push(repo);
      reposByInstallation.set(repo.installationId, list);
    }

    return c.json(
      {
        appConfigured,
        installUrl,
        organizationId: access.organizationId,
        installations: installations.map((inst) => ({
          installationId: inst.installationId,
          accountLogin: inst.accountLogin,
          accountType:
            inst.accountType === 'Organization' ? ('Organization' as const) : ('User' as const),
          repositorySelection:
            inst.repositorySelection === 'all' ? ('all' as const) : ('selected' as const),
          suspended: inst.suspendedAt !== null,
          repositories: (reposByInstallation.get(inst.installationId) ?? []).map((r) => ({
            githubRepoId: r.githubRepoId,
            fullName: r.fullName,
            isPrivate: r.isPrivate,
            enabled: r.enabled,
          })),
        })),
      },
      200,
    );
  });

  app.openapi(linkInstallationRoute, async (c) => {
    if (!options.db || !options.githubApp) {
      return problemResponse(c, {
        status: 503,
        slug: 'github-app-unavailable',
        title: 'GitHub App Unavailable',
        detail: 'GitHub App is not configured on this server.',
      });
    }

    const access = await verifyOrgSessionAccess(c, options.db, true);
    if (access instanceof Response) {
      return access;
    }

    const { installationId } = c.req.valid('json');

    // Look up the caller's server-side GitHub OAuth access token to prove installation ownership.
    const githubAccounts = await options.db
      .select()
      .from(account)
      .where(and(eq(account.userId, access.principal.userId), eq(account.providerId, 'github')))
      .limit(1);
    const githubAccount = githubAccounts.at(0);

    if (!githubAccount?.accessToken) {
      return problemResponse(c, {
        status: 403,
        slug: 'github-account-required',
        title: 'GitHub Sign-In Required',
        detail:
          'Link your GitHub account (via Continue with GitHub) so Detektive can verify you control this GitHub App installation.',
      });
    }

    const verified = await verifyUserOwnsInstallation({
      apiUrl: options.githubApp.apiUrl,
      userAccessToken: githubAccount.accessToken,
      installationId,
      fetchImpl: options.fetchImpl,
    });

    if (!verified) {
      return problemResponse(c, {
        status: 403,
        slug: 'installation-not-authorized',
        title: 'Installation Ownership Not Verified',
        detail: 'Your GitHub account does not have access to this GitHub App installation.',
      });
    }

    // Prevent hijacking an installation already bound to another Detektive organization.
    const existingRows = await options.db
      .select()
      .from(githubInstallation)
      .where(eq(githubInstallation.installationId, installationId))
      .limit(1);
    const existing = existingRows.at(0);

    if (existing && existing.organizationId !== access.organizationId) {
      return problemResponse(c, {
        status: 409,
        slug: 'installation-already-linked',
        title: 'Installation Already Linked',
        detail: 'This GitHub App installation is already linked to another Detektive workspace.',
      });
    }

    if (existing) {
      await options.db
        .update(githubInstallation)
        .set({
          accountLogin: verified.accountLogin,
          accountType: verified.accountType,
          repositorySelection: verified.repositorySelection,
          suspendedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(githubInstallation.id, existing.id));
    } else {
      await options.db.insert(githubInstallation).values({
        id: randomUUID(),
        installationId: verified.installationId,
        organizationId: access.organizationId,
        accountLogin: verified.accountLogin,
        accountType: verified.accountType,
        repositorySelection: verified.repositorySelection,
        linkedByUserId: access.principal.userId,
      });
    }

    // Sync accessible repositories using a metadata-only token (immediately revoked in finally).
    const syncedRepos = await listInstallationRepositories({
      config: options.githubApp,
      installationId,
      fetchImpl: options.fetchImpl,
    });

    await options.db
      .delete(githubRepository)
      .where(
        and(
          eq(githubRepository.installationId, installationId),
          eq(githubRepository.organizationId, access.organizationId),
        ),
      );

    for (const repo of syncedRepos) {
      await options.db.insert(githubRepository).values({
        id: randomUUID(),
        githubRepoId: repo.githubRepoId,
        installationId,
        organizationId: access.organizationId,
        fullName: repo.fullName,
        isPrivate: repo.isPrivate,
        enabled: true,
      });
    }

    return c.json(
      {
        installationId: verified.installationId,
        accountLogin: verified.accountLogin,
        accountType: verified.accountType,
        repositorySelection: verified.repositorySelection,
        suspended: false,
        repositories: syncedRepos.map((r) => ({
          githubRepoId: r.githubRepoId,
          fullName: r.fullName,
          isPrivate: r.isPrivate,
          enabled: true,
        })),
      },
      200,
    );
  });

  app.openapi(unlinkInstallationRoute, async (c) => {
    if (!options.db) {
      return problemResponse(c, {
        status: 503,
        slug: 'github-app-unavailable',
        title: 'GitHub App Unavailable',
        detail: 'Database is not configured on this server.',
      });
    }

    const access = await verifyOrgSessionAccess(c, options.db, true);
    if (access instanceof Response) {
      return access;
    }

    const { installationId: rawId } = c.req.valid('param');
    const installationId = Number.parseInt(rawId, 10);

    const deleted = await options.db
      .delete(githubInstallation)
      .where(
        and(
          eq(githubInstallation.installationId, installationId),
          eq(githubInstallation.organizationId, access.organizationId),
        ),
      )
      .returning({ id: githubInstallation.id });

    if (deleted.length === 0) {
      return problemResponse(c, {
        status: 404,
        slug: 'installation-not-found',
        title: 'Not Found',
        detail: 'No GitHub App installation with that ID is linked to the active workspace.',
      });
    }

    return c.json({ unlinked: true as const, installationId }, 200);
  });
}
