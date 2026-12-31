// @ts-check
import { defineConfig } from 'astro/config';
import mermaid from 'astro-mermaid';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';
import starlightImageZoom from 'starlight-image-zoom';
import starlightThemeRapide from 'starlight-theme-rapide';

// https://astro.build/config
export default defineConfig({
  site: 'https://docs.detektive.dev',
  vite: { plugins: [tailwindcss()] },
  integrations: [
    mermaid({
      autoTheme: true,
      enableLog: false,
    }),
    starlight({
      title: 'Detektive',
      description: 'The open, high-signal AI code reviewer.',
      logo: {
        light: '../../packages/ui/assets/logo.svg',
        dark: '../../packages/ui/assets/logo-on-dark.svg',
        replacesTitle: true,
      },
      favicon: '/favicon.svg',
      customCss: ['@detektive/ui/fonts.css', './src/styles/custom.css'],
      plugins: [starlightThemeRapide(), starlightImageZoom()],
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/detektivedev/detektive',
        },
      ],
      sidebar: [
        {
          label: 'Overview',
          items: [{ label: 'Getting Started', link: '/' }],
        },
        {
          label: 'Architecture',
          items: [{ label: 'Review Engine', slug: 'architecture/review-engine' }],
        },
        {
          label: 'Guides',
          items: [
            { label: 'GitHub Action', slug: 'guides/github-action' },
            { label: 'GitHub App', slug: 'guides/github-app' },
            { label: 'CLI Reference', slug: 'guides/cli' },
            { label: 'LLM Harnesses', slug: 'guides/harnesses' },
          ],
        },
      ],
    }),
  ],
});
