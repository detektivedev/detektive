import { InjectionToken } from '@angular/core';
import { apiKeyClient } from '@better-auth/api-key/client';
import { createAuthClient } from 'better-auth/client';
import { organizationClient } from 'better-auth/client/plugins';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  image?: string | null | undefined;
}

export interface AuthSession {
  id: string;
  userId: string;
  activeOrganizationId?: string | null | undefined;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  logo?: string | null | undefined;
}

export interface ApiKeySummary {
  id: string;
  name: string | null;
  start: string | null;
  prefix: string | null;
  createdAt: string | Date;
  expiresAt: string | Date | null;
}

export interface AuthProviders {
  emailAndPassword: boolean;
  github: boolean;
}

export interface GitHubRepositorySummary {
  githubRepoId: number;
  fullName: string;
  isPrivate: boolean;
  enabled: boolean;
}

export interface GitHubInstallationSummary {
  installationId: number;
  accountLogin: string;
  accountType: 'Organization' | 'User';
  repositorySelection: 'all' | 'selected';
  suspended: boolean;
  repositories: GitHubRepositorySummary[];
}

export interface GitHubInstallationsOverview {
  appConfigured: boolean;
  installUrl: string | null;
  organizationId: string | null;
  installations: GitHubInstallationSummary[];
}

export interface AuthClientError {
  message?: string | undefined;
}

export interface DetektiveAuthClient {
  getSession: () => Promise<{
    data: { user: AuthUser; session: AuthSession } | null;
    error: AuthClientError | null;
  }>;
  signInEmail: (input: {
    email: string;
    password: string;
  }) => Promise<{ error: AuthClientError | null }>;
  signUpEmail: (input: {
    name: string;
    email: string;
    password: string;
  }) => Promise<{ error: AuthClientError | null }>;
  signInSocial: (input: {
    provider: 'github';
    callbackURL: string;
  }) => Promise<{ error: AuthClientError | null }>;
  signOut: () => Promise<{ error: AuthClientError | null }>;
  listOrganizations: () => Promise<{
    data: OrganizationSummary[] | null;
    error: AuthClientError | null;
  }>;
  createOrganization: (input: {
    name: string;
    slug: string;
  }) => Promise<{ data: OrganizationSummary | null; error: AuthClientError | null }>;
  setActiveOrganization: (input: {
    organizationId: string | null;
  }) => Promise<{ error: AuthClientError | null }>;
  listApiKeys: () => Promise<{ data: ApiKeySummary[] | null; error: AuthClientError | null }>;
  createApiKey: (input: { name: string }) => Promise<{
    data: (ApiKeySummary & { key: string }) | null;
    error: AuthClientError | null;
  }>;
  deleteApiKey: (input: { keyId: string }) => Promise<{ error: AuthClientError | null }>;
  fetchProviders: () => Promise<AuthProviders>;
  listGitHubInstallations: () => Promise<{
    data: GitHubInstallationsOverview | null;
    error: AuthClientError | null;
  }>;
  linkGitHubInstallation: (
    installationId: number,
  ) => Promise<{ data: GitHubInstallationSummary | null; error: AuthClientError | null }>;
  unlinkGitHubInstallation: (installationId: number) => Promise<{ error: AuthClientError | null }>;
}

function getDefaultBaseUrl(): string {
  return globalThis.location.origin || 'http://localhost:4200';
}

export function createDetektiveAuthClient(
  baseURL: string = getDefaultBaseUrl(),
): DetektiveAuthClient {
  const client = createAuthClient({
    baseURL,
    basePath: '/api/auth',
    fetchOptions: {
      credentials: 'include',
    },
    plugins: [organizationClient(), apiKeyClient()],
  });

  return {
    getSession: async () => {
      const res = await client.getSession();
      return {
        data: res.data
          ? {
              user: res.data.user,
              session: res.data.session,
            }
          : null,
        error: res.error,
      };
    },
    signInEmail: async (input) => {
      const res = await client.signIn.email(input);
      return { error: res.error };
    },
    signUpEmail: async (input) => {
      const res = await client.signUp.email(input);
      return { error: res.error };
    },
    signInSocial: async (input) => {
      const res = await client.signIn.social(input);
      return { error: res.error };
    },
    signOut: async () => {
      const res = await client.signOut();
      return { error: res.error };
    },
    listOrganizations: async () => {
      const res = await client.organization.list();
      return {
        data: res.data ?? null,
        error: res.error,
      };
    },
    createOrganization: async (input) => {
      const res = await client.organization.create(input);
      return {
        data: res.data ?? null,
        error: res.error,
      };
    },
    setActiveOrganization: async (input) => {
      const res = await client.organization.setActive(input);
      return { error: res.error };
    },
    listApiKeys: async () => {
      const res = await client.apiKey.list();
      const raw = res.data as { apiKeys?: ApiKeySummary[] } | ApiKeySummary[] | null;
      const keys = Array.isArray(raw) ? raw : (raw?.apiKeys ?? null);
      return {
        data: keys,
        error: res.error,
      };
    },
    createApiKey: async (input) => {
      const res = await client.apiKey.create(input);
      return {
        data: res.data ?? null,
        error: res.error,
      };
    },
    deleteApiKey: async (input) => {
      const res = await client.apiKey.delete(input);
      return { error: res.error };
    },
    fetchProviders: async () => {
      try {
        const res = await fetch(`${baseURL}/api/auth/providers`, { credentials: 'include' });
        if (!res.ok) {
          return { emailAndPassword: true, github: false };
        }
        const body = (await res.json()) as Partial<AuthProviders>;
        return {
          emailAndPassword: body.emailAndPassword ?? true,
          github: Boolean(body.github),
        };
      } catch {
        return { emailAndPassword: true, github: false };
      }
    },
    listGitHubInstallations: async () => {
      try {
        const res = await fetch(`${baseURL}/v1/github/installations`, { credentials: 'include' });
        if (!res.ok) {
          const problem = (await res.json().catch(() => ({}))) as { detail?: string };
          return {
            data: null,
            error: { message: problem.detail ?? 'Failed to load GitHub App installations.' },
          };
        }
        return { data: (await res.json()) as GitHubInstallationsOverview, error: null };
      } catch {
        return { data: null, error: { message: 'Unable to reach Detektive server.' } };
      }
    },
    linkGitHubInstallation: async (installationId) => {
      try {
        const res = await fetch(`${baseURL}/v1/github/installations/link`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ installationId }),
        });
        if (!res.ok) {
          const problem = (await res.json().catch(() => ({}))) as { detail?: string };
          return {
            data: null,
            error: { message: problem.detail ?? 'Failed to link GitHub App installation.' },
          };
        }
        return { data: (await res.json()) as GitHubInstallationSummary, error: null };
      } catch {
        return { data: null, error: { message: 'Unable to reach Detektive server.' } };
      }
    },
    unlinkGitHubInstallation: async (installationId) => {
      try {
        const res = await fetch(`${baseURL}/v1/github/installations/${installationId}`, {
          method: 'DELETE',
          credentials: 'include',
        });
        if (!res.ok) {
          const problem = (await res.json().catch(() => ({}))) as { detail?: string };
          return {
            error: { message: problem.detail ?? 'Failed to unlink GitHub App installation.' },
          };
        }
        return { error: null };
      } catch {
        return { error: { message: 'Unable to reach Detektive server.' } };
      }
    },
  };
}

export const AUTH_CLIENT = new InjectionToken<DetektiveAuthClient>('AUTH_CLIENT', {
  providedIn: 'root',
  factory: () => createDetektiveAuthClient(),
});
