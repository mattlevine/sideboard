import { readFileSync } from 'node:fs';

declare const __SIDEBOARD_CLI_VERSION__: string | undefined;

/**
 * This CLI's release, the same version the release workflow tags and publishes
 * the cloud host image under. tsup writes it in at build (the desktop copies
 * `dist` without its package.json); `tsx` and tests read package.json.
 */
export const CLI_VERSION: string =
  typeof __SIDEBOARD_CLI_VERSION__ === 'string'
    ? __SIDEBOARD_CLI_VERSION__
    : (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
