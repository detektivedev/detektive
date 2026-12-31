import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import {
  type AbstractControl,
  NonNullableFormBuilder,
  ReactiveFormsModule,
  type ValidationErrors,
  Validators,
} from '@angular/forms';
import { Auth } from '../auth/auth';

function requiredField(control: AbstractControl): ValidationErrors | null {
  return Validators.required(control);
}

function slugifyOrgName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 48);
}

@Component({
  selector: 'app-workspace-switcher',
  imports: [ReactiveFormsModule],
  templateUrl: './workspace-switcher.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceSwitcher {
  private readonly fb = inject(NonNullableFormBuilder);
  protected readonly auth = inject(Auth);

  protected readonly creatingOrg = signal(false);
  protected readonly orgBusy = signal(false);
  protected readonly orgError = signal<string | null>(null);

  protected readonly orgForm = this.fb.group({
    name: ['', [requiredField, Validators.minLength(2)]],
  });

  protected toggleCreateOrg(): void {
    this.orgError.set(null);
    this.creatingOrg.update((open) => !open);
  }

  protected async selectOrganization(event: Event): Promise<void> {
    const target = event.target as HTMLSelectElement;
    const value = target.value || null;
    this.orgError.set(null);
    this.orgBusy.set(true);
    const result = await this.auth.setActiveOrganization(value);
    this.orgBusy.set(false);
    if (!result.ok) {
      this.orgError.set(result.error ?? 'Failed to switch workspace.');
    }
  }

  protected async createOrganization(): Promise<void> {
    if (this.orgForm.invalid) {
      this.orgForm.markAllAsTouched();
      return;
    }

    const name = this.orgForm.controls.name.getRawValue().trim();
    const slug = slugifyOrgName(name);
    if (!slug) {
      this.orgError.set('Workspace name must contain letters or numbers.');
      return;
    }

    this.orgError.set(null);
    this.orgBusy.set(true);
    const result = await this.auth.createOrganization(name, slug);
    this.orgBusy.set(false);

    if (!result.ok) {
      this.orgError.set(result.error ?? 'Failed to create workspace.');
      return;
    }

    this.orgForm.reset();
    this.creatingOrg.set(false);
  }
}
