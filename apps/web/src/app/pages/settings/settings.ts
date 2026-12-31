import { ChangeDetectionStrategy, Component, inject, type OnInit, signal } from '@angular/core';
import {
  type AbstractControl,
  NonNullableFormBuilder,
  ReactiveFormsModule,
  type ValidationErrors,
  Validators,
} from '@angular/forms';
import { Auth } from '../../auth/auth';
import type { ApiKeySummary } from '../../auth/auth-client';
import { GitHubAppSettings } from './github-app-settings';

function requiredField(control: AbstractControl): ValidationErrors | null {
  return Validators.required(control);
}

@Component({
  selector: 'app-settings',
  imports: [ReactiveFormsModule, GitHubAppSettings],
  templateUrl: './settings.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Settings implements OnInit {
  private readonly fb = inject(NonNullableFormBuilder);
  protected readonly auth = inject(Auth);

  protected readonly apiKeys = signal<ApiKeySummary[]>([]);
  protected readonly keysLoading = signal(false);
  protected readonly keyBusy = signal(false);
  protected readonly createdKey = signal<string | null>(null);
  protected readonly copied = signal(false);
  protected readonly keyError = signal<string | null>(null);

  protected readonly keyForm = this.fb.group({
    name: ['', [requiredField, Validators.minLength(2), Validators.maxLength(32)]],
  });

  public ngOnInit(): void {
    void this.loadApiKeys();
  }

  protected async loadApiKeys(): Promise<void> {
    this.keysLoading.set(true);
    const keys = await this.auth.listApiKeys();
    this.apiKeys.set(keys);
    this.keysLoading.set(false);
  }

  protected async createApiKey(): Promise<void> {
    if (this.keyForm.invalid) {
      this.keyForm.markAllAsTouched();
      return;
    }

    this.keyError.set(null);
    this.createdKey.set(null);
    this.copied.set(false);
    this.keyBusy.set(true);

    const name = this.keyForm.controls.name.getRawValue().trim();
    const result = await this.auth.createApiKey(name);
    this.keyBusy.set(false);

    if (!result.ok || !result.key) {
      this.keyError.set(result.error ?? 'Unable to create API key.');
      return;
    }

    this.createdKey.set(result.key);
    this.keyForm.reset();
    await this.loadApiKeys();
  }

  protected async revokeApiKey(keyId: string): Promise<void> {
    this.keyError.set(null);
    this.keyBusy.set(true);
    const result = await this.auth.deleteApiKey(keyId);
    this.keyBusy.set(false);

    if (!result.ok) {
      this.keyError.set(result.error ?? 'Unable to revoke API key.');
      return;
    }

    await this.loadApiKeys();
  }

  protected async copyCreatedKey(): Promise<void> {
    const key = this.createdKey();
    if (!key) {
      return;
    }
    try {
      await navigator.clipboard.writeText(key);
      this.copied.set(true);
    } catch {
      this.copied.set(false);
    }
  }
}
