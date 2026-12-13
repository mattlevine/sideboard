import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Set by `tsup.mcp.config.ts` for the published and packaged `sideboard-mcp` bin. */
declare const __SIDEBOARD_CORE_VERSION__: string | undefined;

/**
 * `@sideboard-ai/core`'s version for `serverInfo`. The MCP bin bakes it in at
 * build time (the packaged app's copy has no core package.json beside it);
 * other builds and tests read the nearest core package.json.
 */
export function sideboardMcpVersion(): string {
  if (typeof __SIDEBOARD_CORE_VERSION__ === 'string' && __SIDEBOARD_CORE_VERSION__) {
    return __SIDEBOARD_CORE_VERSION__;
  }
  try {
    // CJS (`dist/index.cjs`) has __dirname and no import.meta.url.
    let dir = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i += 1) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
        if (pkg.name === '@sideboard-ai/core' && pkg.version) return pkg.version;
      } catch {
        /* keep walking up */
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    /* no module path: fall through */
  }
  return '0.0.0-unknown';
}
