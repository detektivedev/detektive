import type { Routes } from '@angular/router';
import { authGuard, guestGuard } from './auth/guards';
import { Shell } from './layout/shell';

export const routes: Routes = [
  {
    path: 'login',
    canActivate: [guestGuard],
    loadComponent: () => import('./pages/login/login').then((m) => m.Login),
    title: 'Sign in · Detektive',
  },
  {
    path: 'signup',
    canActivate: [guestGuard],
    loadComponent: () => import('./pages/signup/signup').then((m) => m.Signup),
    title: 'Create account · Detektive',
  },
  {
    path: '',
    component: Shell,
    canActivate: [authGuard],
    children: [
      {
        path: '',
        loadComponent: () => import('./pages/overview/overview').then((m) => m.Overview),
        title: 'Overview · Detektive',
      },
      {
        path: 'reviews',
        loadComponent: () => import('./pages/reviews/reviews').then((m) => m.Reviews),
        title: 'Reviews · Detektive',
      },
      {
        path: 'suppressions',
        loadComponent: () =>
          import('./pages/suppressions/suppressions').then((m) => m.Suppressions),
        title: 'Suppressions · Detektive',
      },
      {
        path: 'benchmarks',
        loadComponent: () => import('./pages/benchmarks/benchmarks').then((m) => m.Benchmarks),
        title: 'Benchmarks · Detektive',
      },
      {
        path: 'settings',
        loadComponent: () => import('./pages/settings/settings').then((m) => m.Settings),
        title: 'Settings · Detektive',
      },
    ],
  },
  { path: '**', redirectTo: '' },
];
