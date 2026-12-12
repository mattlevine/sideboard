import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appDataDir, sideboardHomeDir } from './store/paths.js';
import { isScrubbedTestEnv } from './test-env.js';

const inTestHome = (path: string) =>
  realpathSync(path).startsWith(join(realpathSync(tmpdir()), 'sb-test-'));

describe('test setup', () => {
  it('points home, and so the store, at a throwaway dir', () => {
    expect(inTestHome(homedir())).toBe(true);
    expect(inTestHome(appDataDir())).toBe(true);
    expect(inTestHome(sideboardHomeDir())).toBe(true);
  });

  it('drops the calling chat ids, store override, credentials, and real config paths', () => {
    expect(Object.keys(process.env).filter(isScrubbedTestEnv)).toEqual([]);
  });
});
