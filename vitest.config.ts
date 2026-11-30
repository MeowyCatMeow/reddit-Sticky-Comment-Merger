import { defineConfig } from 'vitest/config';

// Separate from vite.config.ts so tests don't load the Devvit build plugin.
// Tests only touch src/server/core, which has no @devvit imports.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
