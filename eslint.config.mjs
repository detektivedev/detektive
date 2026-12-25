import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import angular from 'angular-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  {
    ignores: [
      '**/dist/**',
      '**/.angular/**',
      '**/.astro/**',
      '**/.turbo/**',
      '**/node_modules/**',
      '**/coverage/**',
    ],
  },

  // TypeScript — all workspaces (type-aware).
  {
    files: ['**/*.ts'],
    extends: [
      eslint.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },

  // Node packages.
  {
    files: ['apps/server/**/*.ts', 'packages/**/*.ts', 'ee/**/*.ts'],
    languageOptions: { globals: globals.node },
  },

  // @detektive/schema browser-safe contract rules.
  {
    files: ['packages/schema/src/**/*.ts'],
    ignores: ['packages/schema/src/node/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message:
                'Keep @detektive/schema browser-safe. Put Node-only helpers under packages/schema/src/node/.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.property.name='int'][callee.object.callee.property.name='number']",
          message:
            'Use Zod v4 z.int32() or z.int64() so OpenAPI emits explicit integer format (OWASP API4).',
        },
        {
          selector: "CallExpression[callee.property.name='int'][callee.object.name='z']",
          message:
            'Use Zod v4 z.int32() or z.int64() so OpenAPI emits explicit integer format (OWASP API4).',
        },
      ],
    },
  },

  // Angular app.
  {
    files: ['apps/web/**/*.ts'],
    extends: [...angular.configs.tsAll],
    languageOptions: { globals: globals.browser },
    processor: angular.processInlineTemplates,
    rules: {
      // A component can be template-only.
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
      // Angular 20+ style guide dropped the Component/Directive/Service suffixes.
      '@angular-eslint/component-class-suffix': 'off',
      '@angular-eslint/directive-class-suffix': 'off',
      '@angular-eslint/directive-selector': [
        'error',
        { type: 'attribute', prefix: 'app', style: 'camelCase' },
      ],
      '@angular-eslint/component-selector': [
        'error',
        { type: 'element', prefix: 'app', style: 'kebab-case' },
      ],
    },
  },
  {
    files: ['apps/web/**/*.html'],
    extends: [...angular.configs.templateAll, ...angular.configs.templateAccessibility],
    rules: {
      // Signals are read by calling them (`title()`), so this rule is obsolete here.
      '@angular-eslint/template/no-call-expression': 'off',
      // Enable only if/when the product is localised.
      '@angular-eslint/template/i18n': 'off',
    },
  },

  // Config files (plain JS/MJS).
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [eslint.configs.recommended],
    languageOptions: { globals: globals.node },
  },

  // Must be last: turns off rules that conflict with Prettier.
  prettier,
);
