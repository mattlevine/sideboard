import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appDataDir, sideboardHomeDir } from './store/paths.js';

const tmp = realpathSync(tmpdir());
const inTmp = (path: string) => realpathSync(path).startsWith(join(tmp, 'sb-test-'));

describe('test setup', () => {
  it('points the store and home at a throwaway dir', () => {
    expect(inTmp(appDataDir())).toBe(true);
    expect(inTmp(homedir())).toBe(true);
    expect(inTmp(sideboardHomeDir())).toBe(true);
  });

  it('drops the calling chat ids, vault key, and credentials', () => {
    const leaked = Object.keys(process.env).filter(
      (name) =>
        (name.startsWith('SIDEBOARD_') && name !== 'SIDEBOARD_APP_DATA') ||
        /(^|_)(API_?KEY|TOKEN|SECRET|PASSWORD)(_|$)/i.test(name),
    );
    expect(leaked).toEqual([]);
    expect(process.env.NODE_EXTRA_CA_CERTS).toBeUndefined();
  });
});
