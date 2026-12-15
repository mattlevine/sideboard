import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLI_VERSION } from './version.js';

describe('CLI version', () => {
  it('is the package release, which `sideboard cloud init` uses as the default cloud host image tag (S1c finding 7)', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(CLI_VERSION).toBe(pkg.version);
    expect(readFileSync(new URL('./cloud-command.ts', import.meta.url), 'utf8')).toContain('opts.release ?? CLI_VERSION');
  });
});
