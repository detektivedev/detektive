import { computed, inject, Service, signal } from '@angular/core';
import {
  type ApiKeySummary,
  AUTH_CLIENT,
  type AuthProviders,
  type AuthSession,
  type AuthUser,
  type GitHubInstallationsOverview,
  type OrganizationSummary,
} from './auth-client';

export interface AuthActionResult {
  ok: boolean;
  error?: string;
}

export interface CreateApiKeyResult extends AuthActionResult {
  key?: string;
  apiKey?: ApiKeySummary;
}

export function sanitizeReturnUrl(raw: string | null | undefined): string {
  if (
    !raw ||
    !raw.startsWith('/') ||
    raw.startsWith('//') ||
    raw.startsWith('/login') ||
    raw.startsWith('/signup')
  ) {
    return '/';
  }
  return raw;
}

@Service()
export class Auth {
  private readonly client = inject(AUTH_CLIENT);

  private readonly _user = signal<AuthUser | null>(null);
  private readonly _session = signal<AuthSession | null>(null);
  private readonly _organizations = signal<OrganizationSummary[]>([]);
  private readonly _providers = signal<AuthProviders>({
    emailAndPassword: true,
    github: false,
  });
  private readonly _initialized = signal(false);
  private readonly _loading = signal(false);

  private initPromise: Promise<void> | null = null;

  public readonly user = this._user.asReadonly();
  public readonly session = this._session.asReadonly();
  public readonly organizations = this._organizations.asReadonly();
  public readonly providers = this._providers.asReadonly();
  public readonly initialized = this._initialized.asReadonly();
  public readonly loading = this._loading.asReadonly();
  public readonly authenticated = computed(() => this._user() !== null);

  public readonly activeOrganization = computed<OrganizationSummary | null>(() => {
    const activeId = this._session()?.activeOrganizationId;
    if (!activeId) {
      return null;
    }
    return this._organizations().find((org) => org.id === activeId) ?? null;
  });

  public async init(): Promise<void> {
    if (this._initialized()) {
      return;
    }
    this.initPromise ??= this.loadInitialState().finally(() => {
      this._initialized.set(true);
      this.initPromise = null;
    });
    await this.initPromise;
  }

  public async refreshSession(): Promise<void> {
    this._loading.set(true);
    try {
      const { data } = await this.client.getSession();
      if (data) {
        this._user.set(data.user);
        this._session.set(data.session);
        await this.refreshOrganizations();
      } else {
        this._user.set(null);
        this._session.set(null);
        this._organizations.set([]);
      }
    } catch {
      this._user.set(null);
      this._session.set(null);
      this._organizations.set([]);
    } finally {
      this._loading.set(false);
    }
  }

  public async signInWithEmail(email: string, password: string): Promise<AuthActionResult> {
    this._loading.set(true);
    try {
      const { error } = await this.client.signInEmail({ email, password });
      if (error) {
        return { ok: false, error: error.message ?? 'Invalid email or password.' };
      }
      await this.refreshSession();
      return { ok: true };
    } catch {
      return { ok: false, error: 'Unable to reach the authentication server.' };
    } finally {
      this._loading.set(false);
    }
  }

  public async signUpWithEmail(
    name: string,
    email: string,
    password: string,
  ): Promise<AuthActionResult> {
    this._loading.set(true);
    try {
      const { error } = await this.client.signUpEmail({ name, email, password });
      if (error) {
        return { ok: false, error: error.message ?? 'Unable to create account.' };
      }
      await this.refreshSession();
      return { ok: true };
    } catch {
      return { ok: false, error: 'Unable to reach the authentication server.' };
    } finally {
      this._loading.set(false);
    }
  }

  public async signInWithGitHub(returnUrl = '/'): Promise<AuthActionResult> {
    const safePath = sanitizeReturnUrl(returnUrl);
    const origin = globalThis.location.origin || 'http://localhost:4200';
    try {
      const { error } = await this.client.signInSocial({
        provider: 'github',
        callbackURL: `${origin}${safePath}`,
      });
      if (error) {
        return { ok: false, error: error.message ?? 'GitHub sign-in failed.' };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'Unable to start GitHub sign-in.' };
    }
  }

  public async signOut(): Promise<void> {
    this._loading.set(true);
    try {
      await this.client.signOut();
    } finally {
      this._user.set(null);
      this._session.set(null);
      this._organizations.set([]);
      this._loading.set(false);
    }
  }

  public async createOrganization(name: string, slug: string): Promise<AuthActionResult> {
    try {
      const { data, error } = await this.client.createOrganization({ name, slug });
      if (error || !data) {
        return { ok: false, error: error?.message ?? 'Unable to create workspace.' };
      }
      await this.client.setActiveOrganization({ organizationId: data.id });
      await this.refreshSession();
      return { ok: true };
    } catch {
      return { ok: false, error: 'Unable to create workspace.' };
    }
  }

  public async setActiveOrganization(organizationId: string | null): Promise<AuthActionResult> {
    try {
      const { error } = await this.client.setActiveOrganization({ organizationId });
      if (error) {
        return { ok: false, error: error.message ?? 'Unable to switch workspace.' };
      }
      await this.refreshSession();
      return { ok: true };
    } catch {
      return { ok: false, error: 'Unable to switch workspace.' };
    }
  }

  public async listApiKeys(): Promise<ApiKeySummary[]> {
    try {
      const { data } = await this.client.listApiKeys();
      return data ?? [];
    } catch {
      return [];
    }
  }

  public async createApiKey(name: string): Promise<CreateApiKeyResult> {
    try {
      const { data, error } = await this.client.createApiKey({ name });
      if (error || !data) {
        return { ok: false, error: error?.message ?? 'Unable to create API key.' };
      }
      return { ok: true, key: data.key, apiKey: data };
    } catch {
      return { ok: false, error: 'Unable to create API key.' };
    }
  }

  public async deleteApiKey(keyId: string): Promise<AuthActionResult> {
    try {
      const { error } = await this.client.deleteApiKey({ keyId });
      if (error) {
        return { ok: false, error: error.message ?? 'Unable to revoke API key.' };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'Unable to revoke API key.' };
    }
  }

  public async listGitHubInstallations(): Promise<{
    data: GitHubInstallationsOverview | null;
    error?: string;
  }> {
    try {
      const { data, error } = await this.client.listGitHubInstallations();
      if (error) {
        return { data: null, error: error.message ?? 'Unable to load GitHub App installations.' };
      }
      return { data };
    } catch {
      return { data: null, error: 'Unable to load GitHub App installations.' };
    }
  }

  public async linkGitHubInstallation(installationId: number): Promise<AuthActionResult> {
    try {
      const { error } = await this.client.linkGitHubInstallation(installationId);
      if (error) {
        return { ok: false, error: error.message ?? 'Unable to link GitHub App installation.' };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'Unable to link GitHub App installation.' };
    }
  }

  public async unlinkGitHubInstallation(installationId: number): Promise<AuthActionResult> {
    try {
      const { error } = await this.client.unlinkGitHubInstallation(installationId);
      if (error) {
        return { ok: false, error: error.message ?? 'Unable to unlink GitHub App installation.' };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'Unable to unlink GitHub App installation.' };
    }
  }

  private async loadInitialState(): Promise<void> {
    const [providers] = await Promise.all([this.client.fetchProviders(), this.refreshSession()]);
    this._providers.set(providers);
  }

  private async refreshOrganizations(): Promise<void> {
    try {
      const { data } = await this.client.listOrganizations();
      this._organizations.set(data ?? []);
    } catch {
      this._organizations.set([]);
    }
  }
}
