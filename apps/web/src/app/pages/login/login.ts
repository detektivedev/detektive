import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import {
  type AbstractControl,
  NonNullableFormBuilder,
  ReactiveFormsModule,
  type ValidationErrors,
  Validators,
} from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Auth, sanitizeReturnUrl } from '../../auth/auth';

function requiredField(control: AbstractControl): ValidationErrors | null {
  return Validators.required(control);
}

function emailField(control: AbstractControl): ValidationErrors | null {
  return Validators.email(control);
}

@Component({
  selector: 'app-login',
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './login.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Login {
  private readonly fb = inject(NonNullableFormBuilder);
  private readonly auth = inject(Auth);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  protected readonly providers = this.auth.providers;
  protected readonly submitting = signal(false);
  protected readonly errorMessage = signal<string | null>(null);

  protected readonly form = this.fb.group({
    email: ['', [requiredField, emailField]],
    password: ['', [requiredField, Validators.minLength(8)]],
  });

  protected async submit(): Promise<void> {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    this.errorMessage.set(null);
    this.submitting.set(true);

    const { email, password } = this.form.getRawValue();
    const result = await this.auth.signInWithEmail(email.trim(), password);
    this.submitting.set(false);

    if (!result.ok) {
      this.errorMessage.set(result.error ?? 'Sign in failed.');
      return;
    }

    const returnUrl = sanitizeReturnUrl(this.route.snapshot.queryParamMap.get('returnUrl'));
    await this.router.navigateByUrl(returnUrl);
  }

  protected async continueWithGitHub(): Promise<void> {
    this.errorMessage.set(null);
    const returnUrl = sanitizeReturnUrl(this.route.snapshot.queryParamMap.get('returnUrl'));
    const result = await this.auth.signInWithGitHub(returnUrl);
    if (!result.ok) {
      this.errorMessage.set(result.error ?? 'GitHub sign-in failed.');
    }
  }
}
