import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['esm'],
    dts: true,
    clean: true,
    banner: { js: '#!/usr/bin/env node' },
  },
  {
    // S3b: the connector child, bundled alone (docs/system/self-hosted-cloud.md §17.1). It needs only the
    // tunnel, TLS, the HTTP front and IPC, so it carries no vault, store or relay code.
    entry: { 'connector-child': '../../packages/core/src/cloud/connector/child-main.ts' },
    format: ['cjs'],
    platform: 'node',
    target: 'node22',
    noExternal: [/.*/],
    outExtension: () => ({ js: '.cjs' }),
    dts: false,
    clean: false,
  },
]);
