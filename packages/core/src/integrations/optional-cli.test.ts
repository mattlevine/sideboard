import { beforeEach, describe, expect, it, vi } from 'vitest';

const runMock = vi.fn();

vi.mock('../git/run.js', () => ({
  run: (...args: unknown[]) => runMock(...args),
}));

vi.mock('../agents/path.js', () => ({
  enrichPathWithNpmGlobalBin: vi.fn(() => '/opt/homebrew/bin:/usr/bin'),
  isConductorBundledCli: () => false,
  resolveCommandBinarySync: (command: string) => command,
  withExportedPath: (command: string, pathValue: string) =>
    `export PATH='${pathValue}'; ${command}`,
}));

describe('optional connector CLI install', () => {
  beforeEach(() => {
    runMock.mockReset();
  });

  it('detects vercel on PATH', async () => {
    runMock.mockImplementation(async (file: string, args: string[]) => {
      if (file === 'which' && args[0] === 'vercel') {
        return { stdout: '/opt/homebrew/bin/vercel\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    });
    const { detectOptionalServiceClis } = await import('./optional-cli.js');
    const statuses = await detectOptionalServiceClis();
    expect(statuses.find((s) => s.id === 'vercel')).toEqual({
      id: 'vercel',
      cli: 'vercel',
      installed: true,
      path: '/opt/homebrew/bin/vercel',
    });
    expect(statuses.map((s) => s.id)).toEqual(['vercel', 'supabase']);
    expect(statuses.find((s) => s.id === 'supabase')?.installed).toBe(false);
  });

  it('skips npm when vercel is already on PATH', async () => {
    runMock.mockImplementation(async (file: string, args: string[]) => {
      if (file === 'which' && args[0] === 'vercel') {
        return { stdout: '/opt/homebrew/bin/vercel\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const { installOptionalServiceCli } = await import('./optional-cli.js');
    const result = await installOptionalServiceCli('vercel');
    expect(result.ok).toBe(true);
    expect(result.message).toContain('/opt/homebrew/bin/vercel');
    expect(runMock).not.toHaveBeenCalledWith(
      'npm',
      expect.anything(),
      expect.anything(),
    );
  });

  it('installs supabase via npm when missing', async () => {
    let installed = false;
    runMock.mockImplementation(async (file: string, args: string[]) => {
      if (file === 'npm') {
        installed = true;
        return { stdout: 'ok', stderr: '', exitCode: 0 };
      }
      if (file === 'which' && args[0] === 'supabase') {
        return installed
          ? { stdout: '/opt/homebrew/bin/supabase\n', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 1 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const { installOptionalServiceCli } = await import('./optional-cli.js');
    const result = await installOptionalServiceCli('supabase');
    expect(result.ok).toBe(true);
    expect(result.message).toContain('/opt/homebrew/bin/supabase');
    expect(runMock).toHaveBeenCalledWith(
      'npm',
      ['install', '-g', 'supabase'],
      expect.objectContaining({ reject: false }),
    );
  });

  it('which-checks CLIs without npm prefix and caches the result', async () => {
    runMock.mockImplementation(async (file: string, args: string[]) => {
      if (file === 'which' && args[0] === 'vercel') {
        return { stdout: '/opt/homebrew/bin/vercel\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    });
    const pathMod = await import('../agents/path.js');
    const { clearOptionalCliPresenceCache, optionalCliPresence } = await import(
      './optional-cli.js'
    );
    clearOptionalCliPresenceCache();
    vi.mocked(pathMod.enrichPathWithNpmGlobalBin).mockClear();
    runMock.mockClear();
    const first = await optionalCliPresence(['vercel']);
    expect(first).toEqual({ vercel: true });
    expect(pathMod.enrichPathWithNpmGlobalBin).not.toHaveBeenCalled();
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledWith('which', ['vercel'], expect.anything());
    runMock.mockClear();
    const second = await optionalCliPresence(['vercel']);
    expect(second).toEqual({ vercel: true });
    expect(runMock).not.toHaveBeenCalled();
  });
});
