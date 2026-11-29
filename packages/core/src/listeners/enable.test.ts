import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isRepoListenerEnabled,
  setRepoListenerEnabled,
} from './enable.js';

describe('repo listener enable gate', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-listen-en-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('defaults off and only flips when a person sets it', () => {
    expect(isRepoListenerEnabled('/repo', 'mail')).toBe(false);
    expect(setRepoListenerEnabled('/repo', 'mail', true)).toBe(true);
    expect(isRepoListenerEnabled('/repo', 'mail')).toBe(true);
    expect(setRepoListenerEnabled('/repo', 'mail', false)).toBe(false);
    expect(isRepoListenerEnabled('/repo', 'mail')).toBe(false);
  });

  it('refuses empty ids so Settings cannot enable a blank row', () => {
    expect(() => setRepoListenerEnabled('', 'mail', true)).toThrow(/workspace path/);
    expect(() => setRepoListenerEnabled('/repo', '', true)).toThrow(/listener id/);
  });
});
