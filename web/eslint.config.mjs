// Accessibility lint (issue #53): interactive elements need roles and labels.
//
// This config checks accessibility only; it is not a general style lint.
//   *.ts   lit-html templates (the screens still on Astro UXDS)
//   *.tsx  React screens (the move to shadcn/ui, #66)
//   *.astro pages and the layout
//
// TypeScript 7 has no JavaScript API, so typescript-eslint cannot parse this
// code. Babel's TypeScript preset parses it instead; it strips types and needs
// no type information, which these rules do not use.

import babelParser from '@babel/eslint-parser';
import astro from 'eslint-plugin-astro';
import jsxA11y from 'eslint-plugin-jsx-a11y-x';
import litA11y from 'eslint-plugin-lit-a11y';

const babel = (typescriptOptions = {}) => ({
  parser: babelParser,
  parserOptions: {
    requireConfigFile: false,
    babelOptions: {
      babelrc: false,
      configFile: false,
      presets: [['@babel/preset-typescript', typescriptOptions]],
    },
  },
});

const astroA11y = astro.configs['flat/jsx-a11y-recommended'] ?? astro.configs['jsx-a11y-recommended'];

export default [
  { ignores: ['dist/', '.astro/', 'node_modules/', 'public/', 'src/components/ui/'] },

  {
    name: 'astronote/lit-a11y',
    files: ['src/**/*.ts'],
    languageOptions: babel(),
    ...litA11y.configs.recommended,
  },

  {
    name: 'astronote/react-a11y',
    files: ['src/**/*.tsx'],
    languageOptions: babel(),
    ...jsxA11y.configs.recommended,
  },

  ...astroA11y,
  {
    name: 'astronote/astro-parser',
    files: ['**/*.astro'],
    languageOptions: {
      parserOptions: {
        // Frontmatter and <script> blocks are TypeScript in an .astro file.
        ...babel({ ignoreExtensions: true }).parserOptions,
        parser: babelParser,
      },
    },
  },
];
