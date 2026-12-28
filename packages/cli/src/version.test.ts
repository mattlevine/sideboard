import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLI_VERSION, upgradeHint } from './version.js';

describe('CLI version', () => {
  it('is the package release, which `sideboard cloud init` uses as the default cloud host image tag (S1c finding 7)', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(CLI_VERSION).toBe(pkg.version);
    expect(readFileSync(new URL('./cloud-command.ts', import.meta.url), 'utf8')).toContain('opts.release ?? CLI_VERSION');
  });
});

describe('the upgrade hint', () => {
  it('is only for a newer release: a CLI ahead of npm is not told to "upgrade" to an older one', () => {
    expect(upgradeHint('0.1.386', '0.1.400')).toBeNull();
    expect(upgradeHint('0.1.400', '0.1.400')).toBeNull();
    expect(upgradeHint('0.1.401', '0.1.400')).toBe('Upgrade available: 0.1.401 (you have 0.1.400). npm i -g @sideboard-ai/cli');
  });
});
