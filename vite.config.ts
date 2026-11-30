import { devvit } from '@devvit/start/vite';
import { defineConfig } from 'vite';

// The Devvit plugin reads devvit.json and bundles src/server/index.ts into
// dist/server/index.cjs (self-contained CommonJS, as the Devvit runtime expects).
export default defineConfig({
  plugins: [devvit()],
});
