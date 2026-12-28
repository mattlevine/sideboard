import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { electronResourcesPath } from '../agents/packaged-runtime.js';

/** A packaged app's MCP server or CLI runs under `<Resources>/sideboard-mcp/`. */
const PACKAGED_SCRIPT = /^(.*)\/sideboard-mcp\/(?:core-dist\/mcp\/run-stdio|cli-dist\/index)\.js$/;

const quote = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`);

/**
 * The shell words that run the `sideboard` CLI shipped inside Sideboard.app: its own node and `cli-dist`, so it is
 * always the app's version (the npm one can be behind). Null outside a packaged app.
 */
export function bundledCliCommand(from: { resources: string | null; script: string | undefined } = { resources: electronResourcesPath(), script: process.argv[1] }): string | null {
  for (const resources of [PACKAGED_SCRIPT.exec(from.script ?? '')?.[1], from.resources]) {
    if (!resources) continue;
    const node = join(resources, 'node', 'bin', 'node');
    const cli = join(resources, 'sideboard-mcp', 'cli-dist', 'index.js');
    if (existsSync(node) && existsSync(cli)) return `${quote(node)} ${quote(cli)}`;
  }
  return null;
}
