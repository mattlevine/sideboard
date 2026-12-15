import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  clean: true,
  // src/version.ts: the release this CLI is, with no package.json beside the bundle.
  define: { __SIDEBOARD_CLI_VERSION__: JSON.stringify(version) },
  banner: {
    js: '#!/usr/bin/env node',
  },
});
