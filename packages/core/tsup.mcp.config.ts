import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/** MCP bin entry — shebang baked in at emit time (no post-write size change). */
export default defineConfig({
  entry: {
    'mcp/run-stdio': 'src/mcp/run-stdio.ts',
    // Settings → Remote → Assistants: MCP over HTTP with on-Mac OAuth (mcp/http/connector-host.ts spawns it).
    'mcp/run-http': 'src/mcp/run-http.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  clean: false,
  target: 'es2022',
  // serverInfo.version (src/mcp/version.ts): the packaged copy has no core package.json beside it.
  define: { __SIDEBOARD_CORE_VERSION__: JSON.stringify(version) },
  banner: {
    js: '#!/usr/bin/env node\n',
  },
});
