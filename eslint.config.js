// Reaches worker.js and the tests. The app's own JavaScript is inline <script>
// in index.html, which ESLint cannot parse without an HTML processor; the tests
// are what run it.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['**/node_modules/', '**/.wrangler/', 'test/fixtures/'] },
  js.configs.recommended,
  {
    // The Workers runtime, by name: `globals.browser` would admit `name`,
    // `close`, and a thousand more that do not exist there (DEV-STANDARDS §15).
    files: ['favorites/worker.js'],
    languageOptions: {
      globals: Object.fromEntries(
        ['caches', 'crypto', 'fetch', 'Request', 'Response', 'TextEncoder', 'URL'].map((name) => [name, 'readonly']),
      ),
    },
  },
  { files: ['test/**'], languageOptions: { globals: globals.node } },
  // Code the harness hands to the page runs in the browser.
  { files: ['test/harness.mjs'], languageOptions: { globals: globals.browser } },
];
