import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    coverage: {
      enabled: process.env.SDK_COVERAGE === '1',
      provider: 'istanbul',
      include: ['src/**/*.{ts,tsx}', 'sendrealm-service-worker.js', 'bin/*.mjs'],
      reporter: ['text-summary', 'json-summary']
    },
    setupFiles: ['./test/setup.ts']
  }
});
