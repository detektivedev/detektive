// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightImageZoom from 'starlight-image-zoom';
import starlightThemeRapide from 'starlight-theme-rapide';

// https://astro.build/config
export default defineConfig({
  integrations: [
    starlight({
      title: 'Detektive',
      description: 'The open, high-signal AI code reviewer.',
      logo: {
        src: './src/assets/logo.svg',
      },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/custom.css'],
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
            { label: 'CLI Reference', slug: 'guides/cli' },
            { label: 'LLM Harnesses', slug: 'guides/harnesses' },
          ],
        },
      ],
    }),
  ],
});
