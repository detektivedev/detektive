import { inject } from '@angular/core';
import { type CanActivateFn, Router } from '@angular/router';
import { Auth } from './auth';

export const authGuard: CanActivateFn = async (_route, state) => {
  const auth = inject(Auth);
  const router = inject(Router);

  await auth.init();
  if (auth.authenticated()) {
    return true;
  }

  const returnUrl = state.url && state.url !== '/' ? state.url : undefined;
  return router.createUrlTree(['/login'], {
    ...(returnUrl ? { queryParams: { returnUrl } } : {}),
  });
};

export const guestGuard: CanActivateFn = async () => {
  const auth = inject(Auth);
  const router = inject(Router);

  await auth.init();
  if (auth.authenticated()) {
    return router.createUrlTree(['/']);
  }
  return true;
};
