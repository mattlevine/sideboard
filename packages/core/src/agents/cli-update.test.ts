import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const runMock = vi.fn();
const bins: Record<string, string | null> = {};
const versions: Record<string, string> = {};
const installMock = vi.fn();
const whichMock = vi.fn();

vi.mock('../git/run.js', () => ({ run: (...args: unknown[]) => runMock(...args) }));
vi.mock('./install.js', () => ({
  resolveExistingCli: (id: string) => whichMock(id),
  whichOnPath: (bin: string) => whichMock(bin),
  installAgent: (...args: unknown[]) => installMock(...args),
  runVendorUpdate: (...args: unknown[]) => installMock(...args),
}));
vi.mock('./acp-harness.js', async (orig) => ({
  ...(await orig<typeof import('./acp-harness.js')>()),
  resolveAcpHarnessBin: async (id: string) => bins[id] ?? null,
}));

const {
  claudeAutoUpdateBlock,
  claudeConfigPaths,
  claudeReleaseChannel,
  claudeUpdaterOptOut,
  compareVersions,
  decideClaudeAutoUpdate,
  getCliVersions,
  isNativeClaudeInstall,
  isOutdated,
  LATEST_TTL_MS,
  noticeIds,
  parseCliVersion,
  resetCliVersionCacheForTests,
  FAILED_RETRY_MS,
  cliAutoUpdateRunsHere,
} = await import('./cli-update.js');
const { armCliAutoUpdate, cliAutoUpdateTick, stopCliAutoUpdate } = await import('../host/cli-auto-update.js');
const { appDataDir } = await import('../store/paths.js');
const { guardStoreDir } = await import('../store/test-store-guard.js');

function nativeClaude(version: string): string {
  // The versions folder holds real Claude Code binaries; a run that skipped test setup must not write there.
  const home = guardStoreDir(homedir());
  const dir = join(home, '.local', 'share', 'claude', 'versions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, version), '#!/bin/sh\n');
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  const link = join(home, '.local', 'bin', `claude-${version}`);
  symlinkSync(join(dir, version), link);
  return link;
}

const tags = (claude: { latest: string; stable?: string }) =>
  vi.fn(async (pkg: string): Promise<Record<string, string>> =>
    pkg === '@anthropic-ai/claude-code' ? { ...claude } : { latest: '9.9.9' },
  );

beforeEach(() => {
  resetCliVersionCacheForTests();
  rmSync(join(appDataDir(), 'cli-versions.json'), { force: true });
  runMock.mockReset();
  installMock.mockReset();
  whichMock.mockReset();
  whichMock.mockImplementation(async (bin: string) => bins[bin] ?? null);
  for (const key of Object.keys(bins)) delete bins[key];
  for (const key of Object.keys(versions)) delete versions[key];
  delete process.env.DISABLE_AUTOUPDATER;
  delete process.env.CLAUDE_CONFIG_DIR;
  runMock.mockImplementation(async (exe: string) => {
    const v = versions[exe];
    return v ? { exitCode: 0, stdout: v, stderr: '' } : { exitCode: 1, stdout: '', stderr: 'nope' };
  });
});

describe('version parsing', () => {
  it('reads each CLI’s --version line', () => {
    expect(parseCliVersion('2.1.322 (Claude Code)')).toBe('2.1.322');
    expect(parseCliVersion('codex-cli 0.167.1')).toBe('0.167.1');
    expect(parseCliVersion('1.19.6\n')).toBe('1.19.6');
    expect(parseCliVersion('v0.74.1-preview.2')).toBe('0.74.1-preview.2');
    expect(parseCliVersion('unknown')).toBeNull();
  });

  it('orders versions numerically, prerelease before release', () => {
    expect(compareVersions('2.1.322', '2.1.354')).toBeLessThan(0);
    expect(compareVersions('2.10.0', '2.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta', '1.0.0')).toBeLessThan(0);
    expect(isOutdated('2.1.354', '2.1.354')).toBe(false);
    expect(isOutdated(null, '2.1.354')).toBe(false);
    expect(isOutdated('2.1.322', null)).toBe(false);
  });
});

describe('Claude Code’s own updater switches', () => {
  it('honors autoUpdates: false and DISABLE_AUTOUPDATER (env or settings.json env)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-cfg-'));
    const paths = { stateFile: join(dir, '.claude.json'), settingsFile: join(dir, 'settings.json') };
    expect(claudeUpdaterOptOut(paths, {})).toBeNull();
    expect(claudeUpdaterOptOut(paths, { DISABLE_AUTOUPDATER: '1' })).toBe('env');
    expect(claudeUpdaterOptOut(paths, { DISABLE_AUTOUPDATER: '0' })).toBeNull();
    writeFileSync(paths.settingsFile, JSON.stringify({ env: { DISABLE_AUTOUPDATER: 'true' } }));
    expect(claudeUpdaterOptOut(paths, {})).toBe('env');
    writeFileSync(paths.settingsFile, JSON.stringify({ autoUpdatesChannel: 'stable' }));
    expect(claudeReleaseChannel(paths)).toBe('stable');
    writeFileSync(paths.stateFile, JSON.stringify({ autoUpdates: false, installMethod: 'native' }));
    expect(claudeUpdaterOptOut(paths, {})).toBe('claude-setting');
  });

  it('puts the state file inside CLAUDE_CONFIG_DIR when set', () => {
    expect(claudeConfigPaths({ CLAUDE_CONFIG_DIR: '/x/cfg' })).toEqual({
      stateFile: '/x/cfg/.claude.json',
      settingsFile: '/x/cfg/settings.json',
    });
  });

  it('treats only ~/.local/share/claude/versions as a native install', () => {
    expect(isNativeClaudeInstall(nativeClaude('2.1.1'))).toBe(true);
    const plain = join(mkdtempSync(join(tmpdir(), 'npm-')), 'claude');
    writeFileSync(plain, '');
    expect(isNativeClaudeInstall(plain)).toBe(false);
    expect(isNativeClaudeInstall('/Users/x/Library/Application Support/com.conductor.app/bin/claude')).toBe(false);
    expect(isNativeClaudeInstall(null)).toBe(false);
  });
});

describe('when Sideboard runs claude update', () => {
  const base = {
    switchOn: true,
    optOut: null,
    native: true,
    installed: '2.1.322',
    latest: '2.1.354',
    last: null,
    now: 1_000_000_000,
    claudeTurnsRunning: 0,
  } as const;

  it('updates an outdated native install while no Claude turn runs', () => {
    expect(decideClaudeAutoUpdate(base)).toBe('update');
    expect(decideClaudeAutoUpdate({ ...base, claudeTurnsRunning: 1 })).toBe('wait');
    expect(decideClaudeAutoUpdate({ ...base, installed: '2.1.354' })).toBe('none');
  });

  it('never runs when the switch, Claude’s setting, or the env says no, or the install is not native', () => {
    expect(claudeAutoUpdateBlock({ ...base, switchOn: false })).toBe('switch-off');
    expect(claudeAutoUpdateBlock({ ...base, optOut: 'claude-setting' })).toBe('claude-setting');
    expect(claudeAutoUpdateBlock({ ...base, optOut: 'env' })).toBe('env');
    expect(claudeAutoUpdateBlock({ ...base, native: false })).toBe('not-native');
    for (const block of [{ switchOn: false }, { optOut: 'env' as const }, { native: false }]) {
      expect(decideClaudeAutoUpdate({ ...base, ...block })).toBe('none');
    }
  });

  it('does not retry a failed update to the same version for a day', () => {
    const last = { at: base.now - 1000, ok: false, from: '2.1.322', to: '2.1.354', message: 'x' };
    expect(claudeAutoUpdateBlock({ ...base, last })).toBe('failed');
    expect(claudeAutoUpdateBlock({ ...base, last: { ...last, at: base.now - FAILED_RETRY_MS } })).toBeNull();
    expect(claudeAutoUpdateBlock({ ...base, last, latest: '2.1.355' })).toBeNull();
  });

  it('leaves Claude out of the notice only while it will update itself', () => {
    const rows = [
      { id: 'claude' as const, label: 'Claude Code', present: true, installed: '1.0.0', latest: '1.0.1', outdated: true },
      { id: 'codex' as const, label: 'Codex', present: true, installed: '1.0.0', latest: '1.0.1', outdated: true },
      { id: 'opencode' as const, label: 'OpenCode', present: true, installed: '1.0.1', latest: '1.0.1', outdated: false },
    ];
    expect(noticeIds(rows, null)).toEqual(['codex']);
    expect(noticeIds(rows, 'claude-setting')).toEqual(['claude', 'codex']);
  });
});

describe('getCliVersions', () => {
  it('caches the latest lookup and reports missing, unknown, and failed rows', async () => {
    bins.claude = '/bin/claude';
    versions['/bin/claude'] = '2.1.322 (Claude Code)';
    bins.codex = '/bin/codex';
    versions['/bin/codex'] = 'codex-cli 9.9.9';
    bins.brightsy = '/bin/brightsy'; // present, but --version fails
    const fetchDistTags = vi.fn(async (pkg: string): Promise<Record<string, string>> => {
      if (pkg === '@github/copilot') throw new Error('offline');
      return pkg === '@anthropic-ai/claude-code' ? { latest: '2.1.355', stable: '2.1.352' } : { latest: '9.9.9' };
    });
    const now = 5_000_000;
    const snap = await getCliVersions({ fetchDistTags, now, autoUpdateSwitch: true });
    const row = (id: string) => snap.rows.find((r) => r.id === id)!;
    expect(row('claude')).toMatchObject({ installed: '2.1.322', latest: '2.1.355', outdated: true });
    expect(row('codex')).toMatchObject({ installed: '9.9.9', outdated: false });
    expect(row('opencode')).toMatchObject({ present: false, installed: null });
    expect(row('brightsy')).toMatchObject({ present: true, installed: null, outdated: false });
    expect(row('copilot')).toMatchObject({ latest: null, lookupError: 'offline' });
    expect(row('antigravity')).toMatchObject({ latest: null });
    expect(row('antigravity').lookupError).toBeUndefined();
    // /bin/claude is not native, so Claude is in the notice with an Update button.
    expect(snap.claude.block).toBe('not-native');
    expect(snap.notice).toEqual(['claude']);
    const calls = fetchDistTags.mock.calls.length;

    await getCliVersions({ fetchDistTags, now: now + LATEST_TTL_MS - 1 });
    expect(fetchDistTags.mock.calls.length).toBe(calls);
    resetCliVersionCacheForTests(); // a new process reads the file cache
    await getCliVersions({ fetchDistTags, now: now + 1 });
    expect(fetchDistTags.mock.calls.length).toBe(calls);
    await getCliVersions({ fetchDistTags, now: now + LATEST_TTL_MS });
    expect(fetchDistTags.mock.calls.length).toBe(calls * 2);
    await getCliVersions({ fetchDistTags, now: now + LATEST_TTL_MS + 1, refresh: true });
    expect(fetchDistTags.mock.calls.length).toBe(calls * 3);
  });
});

describe('idle Claude updater tick', () => {
  function setup(installed: string) {
    const exe = nativeClaude(installed);
    bins.claude = exe;
    versions[exe] = `${installed} (Claude Code)`;
    return exe;
  }

  it('runs claude update when idle and records the attempt', async () => {
    const exe = setup('2.1.322');
    installMock.mockImplementation(async () => {
      versions[exe] = '2.1.354 (Claude Code)';
      return { ok: true, message: 'Updated' };
    });
    const onChange = vi.fn();
    const out = await cliAutoUpdateTick({
      isHost: () => true,
      switchOn: () => true,
      claudeTurnsRunning: () => 0,
      fetchDistTags: tags({ latest: '2.1.354' }),
      now: () => 10_000_000,
      onChange,
    });
    expect(out).toBe('updated');
    expect(installMock).toHaveBeenCalledWith(exe, ['update']);
    const snap = onChange.mock.calls.at(-1)![0];
    expect(snap.rows[0]).toMatchObject({ installed: '2.1.354', outdated: false });
    expect(snap.claude.last).toMatchObject({ ok: true, from: '2.1.322', to: '2.1.354' });
  });

  it('waits while a Claude turn runs, and never runs outside the host or after an opt-out', async () => {
    setup('2.1.300');
    const deps = {
      isHost: () => true,
      switchOn: () => true,
      claudeTurnsRunning: () => 1,
      fetchDistTags: tags({ latest: '2.1.354' }),
      now: () => 20_000_000,
    };
    expect(await cliAutoUpdateTick(deps)).toBe('wait');
    expect(await cliAutoUpdateTick({ ...deps, isHost: () => false })).toBe('not-host');
    process.env.DISABLE_AUTOUPDATER = '1';
    expect(await cliAutoUpdateTick({ ...deps, claudeTurnsRunning: () => 0 })).toBe('none');
    delete process.env.DISABLE_AUTOUPDATER;
    expect(await cliAutoUpdateTick({ ...deps, claudeTurnsRunning: () => 0, switchOn: () => false })).toBe('none');
    expect(installMock).not.toHaveBeenCalled();
  });

  it('a failed update is not retried for the same version, and shows in the notice', async () => {
    setup('2.1.301');
    installMock.mockResolvedValue({ ok: false, message: 'disk full' });
    const onChange = vi.fn();
    const deps = {
      isHost: () => true,
      switchOn: () => true,
      claudeTurnsRunning: () => 0,
      fetchDistTags: tags({ latest: '2.1.354' }),
      now: () => 30_000_000,
      onChange,
    };
    expect(await cliAutoUpdateTick(deps)).toBe('failed');
    expect(onChange.mock.calls.at(-1)![0]).toMatchObject({ notice: ['claude'], claude: { block: 'failed' } });
    expect(await cliAutoUpdateTick(deps)).toBe('none');
    expect(installMock).toHaveBeenCalledTimes(1);
  });
});

describe('idle updater regressions (review of #667)', () => {
  function native(installed: string): string {
    const exe = nativeClaude(installed);
    bins.claude = exe;
    versions[exe] = `${installed} (Claude Code)`;
    return exe;
  }
  const idle = {
    isHost: () => true,
    switchOn: () => true,
    claudeTurnsRunning: () => 0,
    now: () => 50_000_000,
  };

  it('rechecks the switch after the awaited lookups, right before updating', async () => {
    native('2.1.330');
    let on = true;
    const fetchDistTags = vi.fn(async (pkg: string): Promise<Record<string, string>> => {
      on = false; // the person turns the switch off while the lookup is in flight
      return pkg === '@anthropic-ai/claude-code' ? { latest: '2.1.354' } : { latest: '9.9.9' };
    });
    const update = vi.fn(async () => ({ ok: true, message: 'Updated' }));
    expect(await cliAutoUpdateTick({ ...idle, switchOn: () => on, fetchDistTags, update })).not.toBe('updated');
    expect(update).not.toHaveBeenCalled();
  });

  it('rechecks host ownership right before updating', async () => {
    native('2.1.331');
    let host = true;
    const fetchDistTags = vi.fn(async (pkg: string): Promise<Record<string, string>> => {
      host = false; // the app quit and `sideboard serve` took desktop-host.pid
      return pkg === '@anthropic-ai/claude-code' ? { latest: '2.1.354' } : { latest: '9.9.9' };
    });
    const update = vi.fn(async () => ({ ok: true, message: 'Updated' }));
    expect(await cliAutoUpdateTick({ ...idle, isHost: () => host, fetchDistTags, update })).not.toBe('updated');
    expect(update).not.toHaveBeenCalled();
  });

  it('updates the exact executable that passed the native check', async () => {
    const checked = native('2.1.332');
    const other = join(mkdtempSync(join(tmpdir(), 'npm-claude-')), 'claude');
    writeFileSync(other, '');
    versions[other] = '2.1.332 (Claude Code)';
    whichMock.mockImplementation(async (bin: string) => {
      if (bin !== 'claude') return bins[bin] ?? null;
      const first = !whichMock.mock.calls.slice(0, -1).some(([b]) => b === 'claude');
      return first ? checked : other; // PATH changes after the check
    });
    const update = vi.fn(async (exe?: string) => {
      if (exe) versions[exe] = '2.1.354 (Claude Code)';
      return { ok: true, message: 'Updated' };
    });
    await cliAutoUpdateTick({ ...idle, fetchDistTags: tags({ latest: '2.1.354' }), update });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(checked);
  });

  it('treats exit 0 with the version unchanged as a failure: one-day backoff, Claude stays in the notice', async () => {
    native('2.1.333');
    const onChange = vi.fn();
    const update = vi.fn(async () => ({ ok: true, message: 'Already up to date' }));
    const deps = { ...idle, fetchDistTags: tags({ latest: '2.1.354' }), update, onChange };
    expect(await cliAutoUpdateTick(deps)).toBe('failed');
    const snap = onChange.mock.calls.at(-1)![0];
    expect(snap.claude.last).toMatchObject({ ok: false, from: '2.1.333', to: '2.1.354' });
    expect(snap.claude.block).toBe('failed');
    expect(snap.notice).toContain('claude');
    expect(await cliAutoUpdateTick(deps)).toBe('none');
    expect(update).toHaveBeenCalledTimes(1);
  });
});

describe('isolated Dev stores', () => {
  it('never arm the idle updater unless opted in, and keep Claude in the notice', async () => {
    expect(cliAutoUpdateRunsHere({})).toBe(true);
    expect(cliAutoUpdateRunsHere({ SIDEBOARD_APP_DATA: '/wt/.sideboard/dev-app-data' })).toBe(false);
    expect(
      cliAutoUpdateRunsHere({ SIDEBOARD_APP_DATA: '/wt/.sideboard/dev-app-data', SIDEBOARD_DEV_CLI_AUTO_UPDATE: '1' }),
    ).toBe(true);
    const block = (runsHere: boolean) =>
      claudeAutoUpdateBlock({ runsHere, switchOn: true, optOut: null, native: true, installed: '1.0.0', latest: '1.0.1', last: null, now: 0 });
    expect(block(false)).toBe('isolated-store');
    expect(block(true)).toBeNull();

    vi.stubEnv('SIDEBOARD_APP_DATA', appDataDir());
    try {
      expect(armCliAutoUpdate()).toBe(false);
      bins.claude = nativeClaude('2.1.340');
      versions[bins.claude] = '2.1.340 (Claude Code)';
      const snap = await getCliVersions({ fetchDistTags: tags({ latest: '2.1.354' }), autoUpdateSwitch: true });
      expect(snap.claude.block).toBe('isolated-store');
      expect(snap.notice).toContain('claude');
    } finally {
      stopCliAutoUpdate();
      vi.unstubAllEnvs();
    }
  });
});
