import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { privateOverlay } from './scripts/privateOverlay';
import { TIMEOUT_FLOOR } from './scripts/testTimeout';

export default defineConfig({
  plugins: [privateOverlay(__dirname)],
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: [
      { find: /^@shared\/(.*)$/, replacement: resolve(__dirname, 'src/shared/$1') },
    ],
    dedupe: ['react', 'react-dom'],
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'scripts/**/*.test.ts'],
    environment: 'node',
    ...(TIMEOUT_FLOOR ? { testTimeout: TIMEOUT_FLOOR, hookTimeout: TIMEOUT_FLOOR } : {}),
    env: { KEPLER_USAGE_FILE: '/nonexistent/kepler-usage.json', KEPLER_ENCRYPTION_KEY: randomBytes(32).toString('base64') },
  },
});
