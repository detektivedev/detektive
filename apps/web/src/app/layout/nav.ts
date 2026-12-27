export interface NavItem {
  readonly label: string;
  readonly path: string;
  readonly iconPaths: readonly string[];
  readonly exact?: boolean;
}

export const NAV_ITEMS: readonly NavItem[] = [
  {
    label: 'Overview',
    path: '/',
    exact: true,
    iconPaths: [
      'M4 3h5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z',
      'M15 3h5a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z',
      'M15 12h5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z',
      'M4 16h5a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Z',
    ],
  },
  {
    label: 'Reviews',
    path: '/reviews',
    iconPaths: [
      'M18 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
      'M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
      'M13 6h3a2 2 0 0 1 2 2v7',
      'M6 9v12',
    ],
  },
  {
    label: 'Suppressions',
    path: '/suppressions',
    iconPaths: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z', 'm9.5 9.5 5 5', 'm14.5 9.5-5 5'],
  },
  {
    label: 'Benchmarks',
    path: '/benchmarks',
    iconPaths: ['M3 3v16a2 2 0 0 0 2 2h16', 'm19 9-5 5-4-4-3 3'],
  },
  {
    label: 'Settings',
    path: '/settings',
    iconPaths: [
      'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
      'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z',
    ],
  },
];
