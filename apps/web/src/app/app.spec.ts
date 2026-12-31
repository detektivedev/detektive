import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { App } from './app';
import { routes } from './app.routes';
import {
  type ApiKeySummary,
  AUTH_CLIENT,
  type AuthProviders,
  type AuthSession,
  type AuthUser,
  type DetektiveAuthClient,
  type GitHubInstallationSummary,
  type OrganizationSummary,
} from './auth/auth-client';

function createMockAuthClient(options?: {
  authenticated?: boolean;
  providers?: AuthProviders;
  activeOrganizationId?: string | null;
}): DetektiveAuthClient {
  let currentUser: AuthUser | null = options?.authenticated
    ? { id: 'usr_1', email: 'ada@detektive.dev', name: 'Ada Lovelace' }
    : null;
  let currentSession: AuthSession | null = options?.authenticated
    ? {
        id: 'ses_1',
        userId: 'usr_1',
        activeOrganizationId: options.activeOrganizationId ?? null,
      }
    : null;
  const orgs: OrganizationSummary[] = [
    { id: 'org_1', name: 'Detektive Core', slug: 'detektive-core' },
  ];
  const keys: ApiKeySummary[] = [];
  const installations: GitHubInstallationSummary[] = [];

  return {
    getSession: () =>
      Promise.resolve({
        data: currentUser && currentSession ? { user: currentUser, session: currentSession } : null,
        error: null,
      }),
    signInEmail: ({ email, password }) => {
      if (password === 'wrong-password') {
        return Promise.resolve({ error: { message: 'Invalid email or password.' } });
      }
      currentUser = { id: 'usr_1', email, name: 'Ada Lovelace' };
      currentSession = { id: 'ses_2', userId: 'usr_1', activeOrganizationId: null };
      return Promise.resolve({ error: null });
    },
    signUpEmail: ({ name, email }) => {
      currentUser = { id: 'usr_1', email, name };
      currentSession = { id: 'ses_3', userId: 'usr_1', activeOrganizationId: null };
      return Promise.resolve({ error: null });
    },
    signInSocial: () => Promise.resolve({ error: null }),
    signOut: () => {
      currentUser = null;
      currentSession = null;
      return Promise.resolve({ error: null });
    },
    listOrganizations: () => Promise.resolve({ data: [...orgs], error: null }),
    createOrganization: ({ name, slug }) => {
      const created: OrganizationSummary = { id: `org_${orgs.length + 1}`, name, slug };
      orgs.push(created);
      return Promise.resolve({ data: created, error: null });
    },
    setActiveOrganization: ({ organizationId }) => {
      if (currentSession) {
        currentSession = { ...currentSession, activeOrganizationId: organizationId };
      }
      return Promise.resolve({ error: null });
    },
    listApiKeys: () => Promise.resolve({ data: [...keys], error: null }),
    createApiKey: ({ name }) => {
      const created = {
        id: `key_${keys.length + 1}`,
        name,
        start: 'dtk_abc123',
        prefix: 'dtk_',
        createdAt: new Date().toISOString(),
        expiresAt: null,
        key: 'dtk_abc123_secret_value',
      };
      keys.push(created);
      return Promise.resolve({ data: created, error: null });
    },
    deleteApiKey: ({ keyId }) => {
      const idx = keys.findIndex((item) => item.id === keyId);
      if (idx >= 0) {
        keys.splice(idx, 1);
      }
      return Promise.resolve({ error: null });
    },
    fetchProviders: () =>
      Promise.resolve(options?.providers ?? { emailAndPassword: true, github: false }),
    listGitHubInstallations: () =>
      Promise.resolve({
        data: {
          appConfigured: true,
          installUrl: 'https://github.com/apps/detektive-dev/installations/new',
          organizationId: currentSession?.activeOrganizationId ?? null,
          installations: [...installations],
        },
        error: null,
      }),
    linkGitHubInstallation: (installationId) => {
      const created: GitHubInstallationSummary = {
        installationId,
        accountLogin: 'acme-corp',
        accountType: 'Organization',
        repositorySelection: 'selected',
        suspended: false,
        repositories: [
          { githubRepoId: 101, fullName: 'acme-corp/api', isPrivate: true, enabled: true },
        ],
      };
      installations.push(created);
      return Promise.resolve({ data: created, error: null });
    },
    unlinkGitHubInstallation: (installationId) => {
      const idx = installations.findIndex((i) => i.installationId === installationId);
      if (idx >= 0) {
        installations.splice(idx, 1);
      }
      return Promise.resolve({ error: null });
    },
  };
}

describe('Authentication flow', () => {
  it('redirects unauthenticated visitors to /login and preserves returnUrl', async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter(routes),
        {
          provide: AUTH_CLIENT,
          useValue: createMockAuthClient({
            authenticated: false,
            providers: { emailAndPassword: true, github: true },
          }),
        },
      ],
    }).compileComponents();

    const harness = await RouterTestingHarness.create('/reviews');
    const router = TestBed.inject(Router);
    const root = harness.fixture.nativeElement as HTMLElement;

    expect(router.url).toBe('/login?returnUrl=%2Freviews');
    expect(root.querySelector('h1')?.textContent).toContain('Sign in');
    expect(root.textContent).toContain('Continue with GitHub');
  });

  it('signs in with email and password and navigates to the requested route', async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter(routes),
        { provide: AUTH_CLIENT, useValue: createMockAuthClient({ authenticated: false }) },
      ],
    }).compileComponents();

    const harness = await RouterTestingHarness.create('/login?returnUrl=%2Freviews');
    const router = TestBed.inject(Router);
    const root = harness.fixture.nativeElement as HTMLElement;

    const emailInput = root.querySelector<HTMLInputElement>('#login-email');
    const passwordInput = root.querySelector<HTMLInputElement>('#login-password');
    const form = root.querySelector<HTMLFormElement>('form');

    expect(emailInput).not.toBeNull();
    expect(passwordInput).not.toBeNull();

    if (emailInput && passwordInput && form) {
      emailInput.value = 'ada@detektive.dev';
      emailInput.dispatchEvent(new Event('input'));
      passwordInput.value = 'correct-horse-battery-staple';
      passwordInput.dispatchEvent(new Event('input'));
      form.dispatchEvent(new Event('submit'));
    }

    await harness.fixture.whenStable();
    harness.fixture.detectChanges();

    expect(router.url).toBe('/reviews');
    expect(root.querySelector('h1')?.textContent).toContain('Reviews');
  });
});

describe('Dashboard shell', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter(routes),
        { provide: AUTH_CLIENT, useValue: createMockAuthClient({ authenticated: true }) },
      ],
    }).compileComponents();
  });

  it('renders the sidebar logo link, workspace switcher, and primary navigation inside the shell', async () => {
    const harness = await RouterTestingHarness.create('/');
    const root = harness.fixture.nativeElement as HTMLElement;

    expect(root.querySelector('a[href="/"] img')?.getAttribute('alt')).toBe('Detektive home');

    const navLinks = Array.from(root.querySelectorAll('nav[aria-label="Main"] a')).map((el) =>
      el.textContent.trim(),
    );
    expect(navLinks).toEqual(['Overview', 'Reviews', 'Suppressions', 'Benchmarks', 'Settings']);
    expect(root.querySelector('h1')?.textContent).toContain('Overview');
    expect(root.textContent).toContain('No reviews ingested yet');
    expect(root.textContent).toContain('Ada Lovelace');
    expect(root.querySelector('#workspace-select')?.textContent).toContain('Detektive Core');
  });

  it('navigates between shell sections and updates the top bar title', async () => {
    const harness = await RouterTestingHarness.create('/reviews');
    const root = harness.fixture.nativeElement as HTMLElement;
    expect(root.querySelector('h1')?.textContent).toContain('Reviews');
    expect(root.querySelector('header')?.textContent).toContain('Reviews');

    await harness.navigateByUrl('/suppressions');
    expect(root.querySelector('h1')?.textContent).toContain('Suppressions');
    expect(root.querySelector('header')?.textContent).toContain('Suppressions');

    await harness.navigateByUrl('/benchmarks');
    expect(root.querySelector('h1')?.textContent).toContain('Benchmarks');

    await harness.navigateByUrl('/settings');
    expect(root.querySelector('h1')?.textContent).toContain('Settings');
    expect(root.textContent).toContain('ada@detektive.dev');
  });

  it('toggles the mobile navigation drawer via the header menu button', async () => {
    const harness = await RouterTestingHarness.create('/');
    const root = harness.fixture.nativeElement as HTMLElement;
    const toggleBtn = root.querySelector<HTMLButtonElement>(
      'button[aria-controls="dashboard-sidebar"]',
    );
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');

    toggleBtn?.click();
    harness.fixture.detectChanges();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');

    const closeBtn = root.querySelector<HTMLButtonElement>(
      'button[aria-label="Close navigation menu"]',
    );
    closeBtn?.click();
    harness.fixture.detectChanges();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
  });

  it('signs out and returns the user to /login', async () => {
    const harness = await RouterTestingHarness.create('/');
    const router = TestBed.inject(Router);
    const root = harness.fixture.nativeElement as HTMLElement;

    const signOutBtn = Array.from(root.querySelectorAll('button')).find(
      (btn) => btn.textContent.trim() === 'Sign out',
    );
    expect(signOutBtn).toBeDefined();
    signOutBtn?.click();

    await harness.fixture.whenStable();
    harness.fixture.detectChanges();

    expect(router.url).toBe('/login');
  });
});

describe('GitHub App settings', () => {
  it('links a GitHub App installation from the ?installation_id callback and displays it', async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter(routes),
        {
          provide: AUTH_CLIENT,
          useValue: createMockAuthClient({
            authenticated: true,
            activeOrganizationId: 'org_1',
          }),
        },
      ],
    }).compileComponents();

    const harness = await RouterTestingHarness.create(
      '/settings?installation_id=777&setup_action=install',
    );
    await harness.fixture.whenStable();
    harness.fixture.detectChanges();

    const root = harness.fixture.nativeElement as HTMLElement;
    expect(root.textContent).toContain('GitHub App');
    expect(root.textContent).toContain('acme-corp');
    expect(root.textContent).toContain('1 synced repository');
  });
});
