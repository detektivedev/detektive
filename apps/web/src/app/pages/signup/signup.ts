import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import {
  type AbstractControl,
  NonNullableFormBuilder,
  ReactiveFormsModule,
  type ValidationErrors,
  Validators,
} from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { Auth } from '../../auth/auth';

function requiredField(control: AbstractControl): ValidationErrors | null {
  return Validators.required(control);
}

function emailField(control: AbstractControl): ValidationErrors | null {
  return Validators.email(control);
}

@Component({
  selector: 'app-signup',
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './signup.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Signup {
  private readonly fb = inject(NonNullableFormBuilder);
  private readonly auth = inject(Auth);
  private readonly router = inject(Router);

  protected readonly providers = this.auth.providers;
  protected readonly submitting = signal(false);
  protected readonly errorMessage = signal<string | null>(null);

  protected readonly form = this.fb.group({
    name: ['', [requiredField, Validators.minLength(2)]],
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

    const { name, email, password } = this.form.getRawValue();
    const result = await this.auth.signUpWithEmail(name.trim(), email.trim(), password);
    this.submitting.set(false);

    if (!result.ok) {
      this.errorMessage.set(result.error ?? 'Unable to create account.');
      return;
    }

    await this.router.navigateByUrl('/');
  }

  protected async continueWithGitHub(): Promise<void> {
    this.errorMessage.set(null);
    const result = await this.auth.signInWithGitHub('/');
    if (!result.ok) {
      this.errorMessage.set(result.error ?? 'GitHub sign-in failed.');
    }
  }
}
