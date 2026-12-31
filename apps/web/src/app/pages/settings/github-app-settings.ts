import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  type OnInit,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Auth } from '../../auth/auth';
import type { GitHubInstallationsOverview } from '../../auth/auth-client';

@Component({
  selector: 'app-github-app-settings',
  templateUrl: './github-app-settings.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GitHubAppSettings implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  protected readonly auth = inject(Auth);

  protected readonly loading = signal(false);
  protected readonly busy = signal(false);
  protected readonly overview = signal<GitHubInstallationsOverview | null>(null);
  protected readonly feedback = signal<{ kind: 'error' | 'success'; text: string } | null>(null);

  protected readonly installations = computed(() => this.overview()?.installations ?? []);
  protected readonly installUrl = computed(() => this.overview()?.installUrl ?? null);

  protected readonly emptyStateText = computed<string | null>(() => {
    if (this.loading()) {
      return 'Loading GitHub App status…';
    }
    if (!this.overview()?.appConfigured) {
      return 'GitHub App credentials are not configured on this server. Set GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY, and GITHUB_APP_WEBHOOK_SECRET to enable webhook reviews, or use the standalone GitHub Action with an API key below.';
    }
    if (!this.auth.activeOrganization()) {
      return 'Select or create an organization workspace in the sidebar to link a GitHub App installation.';
    }
    if (this.installations().length === 0) {
      return 'No GitHub App installations linked to this workspace yet.';
    }
    return null;
  });

  constructor() {
    effect(() => {
      this.auth.activeOrganization();
      void this.refresh();
    });
  }

  public ngOnInit(): void {
    const rawInstallationId = this.route.snapshot.queryParamMap.get('installation_id');
    if (rawInstallationId && /^[0-9]+$/.test(rawInstallationId)) {
      const installationId = Number.parseInt(rawInstallationId, 10);
      if (Number.isSafeInteger(installationId) && installationId > 0) {
        void this.handleInstallCallback(installationId);
      }
    }
  }

  protected repoSummary(count: number): string {
    return `${count} synced ${count === 1 ? 'repository' : 'repositories'}`;
  }

  protected async refresh(): Promise<void> {
    this.loading.set(true);
    const { data, error } = await this.auth.listGitHubInstallations();
    if (error) {
      this.feedback.set({ kind: 'error', text: error });
    } else if (data) {
      this.overview.set(data);
    }
    this.loading.set(false);
  }

  protected async unlink(installationId: number): Promise<void> {
    this.feedback.set(null);
    this.busy.set(true);
    const result = await this.auth.unlinkGitHubInstallation(installationId);
    this.busy.set(false);
    if (!result.ok) {
      this.feedback.set({
        kind: 'error',
        text: result.error ?? 'Failed to unlink GitHub App installation.',
      });
      return;
    }
    this.feedback.set({
      kind: 'success',
      text: 'GitHub App installation unlinked from this workspace.',
    });
    await this.refresh();
  }

  private async handleInstallCallback(installationId: number): Promise<void> {
    this.feedback.set(null);
    this.busy.set(true);
    const result = await this.auth.linkGitHubInstallation(installationId);
    this.busy.set(false);

    await this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { installation_id: null, setup_action: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });

    if (!result.ok) {
      this.feedback.set({
        kind: 'error',
        text: result.error ?? 'Could not verify and link GitHub App installation.',
      });
      return;
    }

    this.feedback.set({
      kind: 'success',
      text: 'GitHub App installation verified and linked to this workspace.',
    });
    await this.refresh();
  }
}
