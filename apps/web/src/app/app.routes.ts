import type { Routes } from '@angular/router';
import { Home } from './home/home';

export const routes: Routes = [
  { path: '', component: Home, title: 'Detektive' },
  { path: '**', redirectTo: '' },
];
