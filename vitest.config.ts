import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@lithe': fileURLToPath(new URL('./lithe/src', import.meta.url)) } },
  test: {
    include: ['plugins/**/*.test.ts', 'test/**/*.test.ts'],
    testTimeout: 60_000,
    // Plugin tests run from the Lithe checkout's folder, so its sample projects resolve as they do there.
    root: '.',
    env: { LITHE_PLUGINS_OFF: '' },
  },
});
