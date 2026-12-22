import { basename, resolve } from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vitest/config';

/** Next turns an imported image into `{ src, width, height }`; do the same here. */
const staticImages: Plugin = {
  name: 'static-images',
  enforce: 'pre',
  load: (id) =>
    id.endsWith('.jpg')
      ? `export default ${JSON.stringify({ src: `/${basename(id)}`, width: 480, height: 480 })};`
      : undefined,
};

export default defineConfig({
  plugins: [staticImages, react()],
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, './src'),
      // See test/server-only-stub.ts: Next owns this specifier, Vitest cannot
      // resolve it, and the services under test all import it.
      'server-only': resolve(import.meta.dirname, './test/server-only-stub.ts'),
    },
  },
  test: {
    name: 'web',
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    // Playwright owns `e2e/`; Vitest must not try to run those specs.
    include: ['src/**/*.test.{ts,tsx}'],
    exclude: ['e2e/**', 'node_modules/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/app/**/layout.tsx'],
    },
  },
});
