import { noTestSleep } from './scripts/eslint-rules/no-test-sleep.js';

export default [
  // Build output of scripts/build-windows-installer.mjs, a copy of src/.
  { ignores: ['dist/', '.cache/'] },
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        console: 'readonly',
        process: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        clearInterval: 'readonly',
        setInterval: 'readonly',
        setImmediate: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        Buffer: 'readonly',
        TextDecoder: 'readonly',
        fetch: 'readonly',
        AbortController: 'readonly',
        AbortSignal: 'readonly',
        ReadableStream: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-constant-condition': 'warn',
      'no-unreachable': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'eqeqeq': ['warn', 'smart'],
    },
  },
  // Tests wait for events, not the clock (test/README.md). The sleeps that
  // predate this rule are counted per file in eslint-suppressions.json: a new
  // one fails `npm run lint`, and removing one makes ESLint ask for the stored
  // count to be lowered with `--prune-suppressions`.
  {
    files: ['test/**/*.{js,mjs,cjs}'],
    plugins: { local: { rules: { 'no-test-sleep': noTestSleep } } },
    rules: { 'local/no-test-sleep': 'error' },
  },
];
