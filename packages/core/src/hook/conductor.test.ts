import { mkdirSync, mkdtempSync, writeFileSync, existsSync, lstatSync, readFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// These tests are about what a setup / run script does in the worktree, not
// the host. Without the stubs, the file's first spawn also ran the host's
// login shell (`captureLoginEnv`, its own 5s timeout) and `gh auth token`
// (8s), cold, while every worker was starting; on a loaded CI runner that
// alone passed the 5s test timeout. `conductor-env.test.ts` covers the real
// login-shell capture. The script itself still runs through `bash -lc`/`zsh -lc`.
vi.mock('./login-env.js', () => ({
  captureLoginEnv: async () => ({ ...process.env }),
}));
vi.mock('../git/git-auth-mode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git/git-auth-mode.js')>()),
  resolveAgentGitAuthEnv: async () => ({}),
}));
import {
  buildWorkspaceScriptEnv,
  copyConfiguredFiles,
  linkSharedDirectories,
  getRunMode,
  killDetachedRunTree,
  killListenersOnPorts,
  listRunScripts,
  reservePort,
  reservePortRange,
  resolveFilesToCopy,
  runConventionSetup,
  runWorkspaceSetup,
  startDevServer,
  stripNestedElectronEnv,
} from './conductor.js';
import { loadWorktreeRunPorts } from './worktree-run-ports.js';
import { DEV_PORT_BAND } from './port-range.js';
import {
  classifyListener,
  isUnderWorktree,
  parseLsofFields,
  reapWorktreeListeners,
  usableWorktreePath,
  type ListenerProbe,
} from './listener-reap.js';
import { CONTEXT_REVIEW_PATH, REPO_REVIEW_PATH, REVIEW_SKILL_PATH } from '../review/request-review.js';

describe('resolveFilesToCopy', () => {
  it('prefers .worktreeinclude over settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-include-'));
    writeFileSync(join(root, '.worktreeinclude'), '.env*\n.brightsy.json\n# comment\n');
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(
      join(root, '.sideboard', 'settings.toml'),
      `[files]\ncopy = [".env"]\n`,
    );
    expect(resolveFilesToCopy(root)).toEqual(['.env*', '.brightsy.json']);
  });

  it('copies matching files from .worktreeinclude', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-copy-'));
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-wt-'));
    writeFileSync(join(root, '.env'), 'A=1\n');
    writeFileSync(join(root, '.brightsy.json'), '{}\n');
    writeFileSync(join(root, '.worktreeinclude'), '.env\n.brightsy.json\n');
    const copied = copyConfiguredFiles(root, wt);
    expect(copied).toEqual(['.env', '.brightsy.json']);
    expect(resolveFilesToCopy(root)).toEqual(['.env', '.brightsy.json']);
  });
});

describe('linkSharedDirectories', () => {
  it('symlinks a gitignored directory and skips one that is not ignored', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-share-'));
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-share-wt-'));
    execFileSync('git', ['init'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'node_modules\n');
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'node_modules', 'pkg.txt'), 'ok\n');
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(
      join(root, '.sideboard', 'settings.toml'),
      `[worktree]\nshared_directories = ["node_modules", "src", "../outside"]\n`,
    );
    expect(linkSharedDirectories(root, wt)).toEqual(['node_modules']);
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(wt, 'src'))).toBe(false);
  });
});

describe('listRunScripts / runMode', () => {
  it('filters available_in and reads run_mode', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-run-'));
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(
      join(root, '.sideboard', 'settings.toml'),
      `
[scripts]
run_mode = "nonconcurrent"

[scripts.run.dev]
command = "pnpm dev"
default = true
available_in = [ "local" ]

[scripts.run.cloud]
command = "echo cloud"
available_in = [ "cloud" ]
`,
    );
    expect(getRunMode(root)).toBe('nonconcurrent');
    const scripts = listRunScripts(root);
    expect(scripts.map((s) => s.name)).toEqual(['dev']);
  });
});

describe('buildWorkspaceScriptEnv', () => {
  it('sets Sideboard and Conductor aliases', () => {
    const env = buildWorkspaceScriptEnv(
      {
        worktreePath: '/tmp/ws/ajax',
        repoPath: '/tmp/repo',
        workspaceName: 'ajax',
        defaultBranch: 'main',
        ports: [4000, 4001, 4002],
      },
      {},
    );
    expect(env.SIDEBOARD_PORT).toBe('4000');
    expect(env.CONDUCTOR_PORT).toBe('4000');
    expect(env.PORT).toBe('4000');
    expect(env.SIDEBOARD_PORT_1).toBe('4001');
    expect(env.CONDUCTOR_PORT_1).toBe('4001');
    expect(env.SIDEBOARD_WORKSPACE_NAME).toBe('ajax');
    expect(env.CONDUCTOR_ROOT_PATH).toBe('/tmp/repo');
    expect(env.SIDEBOARD_DEFAULT_BRANCH).toBe('main');
    expect(env.SIDEBOARD_IS_LOCAL).toBe('1');
    expect(env.npm_config_store_dir).toBe(
      '/tmp/ws/ajax/.context/.sideboard/pkg-cache/pnpm-store',
    );
    expect(env.npm_config_devdir).toBe(
      '/tmp/ws/ajax/.context/.sideboard/pkg-cache/node-gyp',
    );
    expect(env.ELECTRON_CACHE).toBeUndefined();
  });

  it('strips inherited Electron/Chromium env so nested electron-vite can start', () => {
    const env = buildWorkspaceScriptEnv(
      {
        worktreePath: '/tmp/ws/ajax',
        repoPath: '/tmp/repo',
        ports: [5173],
      },
      {
        PATH: '/usr/bin',
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_RENDERER_URL: 'http://localhost:5173',
        CHROME_CRASHPAD_PIPE_NAME: 'crashpad_123',
        SIDEBOARD_WORKSPACE_NAME: 'stale',
      },
    );
    expect(env.PATH).toBe('/usr/bin');
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.ELECTRON_RENDERER_URL).toBeUndefined();
    expect(env.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();
    expect(env.SIDEBOARD_WORKSPACE_NAME).toBe('ajax');
    expect(env.PORT).toBe('5173');
  });
});

describe('stripNestedElectronEnv', () => {
  it('copies the env and drops only Electron/Chrome keys', () => {
    expect(
      stripNestedElectronEnv({
        HOME: '/Users/me',
        ELECTRON_NO_ASAR: '1',
        CHROME_DESKTOP: 'Sideboard.desktop',
      }),
    ).toEqual({ HOME: '/Users/me' });
  });
});

describe('runConventionSetup / runWorkspaceSetup', () => {
  it('runs script/setup in the worktree', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-run-conv-'));
    mkdirSync(join(wt, 'script'));
    writeFileSync(join(wt, 'script', 'setup'), '#!/bin/bash\necho ran-setup\n');
    const lines: string[] = [];
    const result = await runConventionSetup(wt, wt, (l) => lines.push(l));
    expect(result.ran).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.source).toBe('script/setup (worktree)');
    expect(lines.join('\n')).toContain('ran-setup');
  });

  it('runs main-repo settings.toml setup when the worktree only has run scripts', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'sideboard-setup-repo-'));
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-setup-wt-'));
    mkdirSync(join(repo, '.sideboard'));
    mkdirSync(join(wt, '.conductor'));
    writeFileSync(
      join(repo, '.sideboard', 'settings.toml'),
      `[scripts]\nsetup = "echo inherited-setup"\n`,
    );
    writeFileSync(
      join(wt, '.conductor', 'settings.toml'),
      `[scripts.run.dev]\ncommand = "echo dev"\n`,
    );
    const lines: string[] = [];
    const result = await runWorkspaceSetup(repo, wt, (l) => lines.push(l));
    expect(result.ran).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(lines.join('\n')).toContain('inherited-setup');
  });

  it('prefers settings.toml setup over a conventional script', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-run-ws-'));
    mkdirSync(join(wt, 'script'));
    mkdirSync(join(wt, '.sideboard'));
    writeFileSync(join(wt, 'script', 'setup'), '#!/bin/bash\necho from-convention\n');
    writeFileSync(
      join(wt, '.sideboard', 'settings.toml'),
      `[scripts]\nsetup = "echo from-toml"\n`,
    );
    const lines: string[] = [];
    const result = await runWorkspaceSetup(wt, wt, (l) => lines.push(l));
    expect(result.ran).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.source).toContain('settings.toml');
    expect(lines.join('\n')).toContain('[setup]');
    expect(lines.join('\n')).toContain('from-toml');
    expect(lines.join('\n')).not.toContain('from-convention');
  });

  it('copies review guidelines into .context/review.md when no review skill exists', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-review-skill-'));
    const lines: string[] = [];
    await runWorkspaceSetup(wt, wt, (l) => lines.push(l));
    expect(existsSync(join(wt, REVIEW_SKILL_PATH))).toBe(false);
    expect(existsSync(join(wt, CONTEXT_REVIEW_PATH))).toBe(true);
    expect(lines.join('\n')).toMatch(/\.context\/review\.md/);
  });

  it('copies the main repo .sideboard/review.md into the worktree .context', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'sideboard-review-repo-'));
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-review-wt-'));
    mkdirSync(join(repo, '.sideboard'), { recursive: true });
    writeFileSync(join(repo, REPO_REVIEW_PATH), '## Recommendation\nfrom repo\n');
    const lines: string[] = [];
    await runWorkspaceSetup(repo, wt, (l) => lines.push(l));
    expect(existsSync(join(wt, REVIEW_SKILL_PATH))).toBe(false);
    expect(readFileSync(join(wt, CONTEXT_REVIEW_PATH), 'utf8')).toContain('from repo');
    expect(existsSync(join(wt, REPO_REVIEW_PATH))).toBe(false);
  });
});

describe('killListenersOnPorts', () => {
  it('is a no-op for invalid ports', () => {
    expect(() => killListenersOnPorts([0, -1, Number.NaN], tmpdir())).not.toThrow();
  });

  it('parses batched lsof -F pn output per pid', () => {
    const raw = 'p34331\nf50\nn127.0.0.1:64286\nf52\nn127.0.0.1:64287\np12\nfcwd\nn/tmp/wt\n';
    expect([...parseLsofFields(raw)]).toEqual([
      [34331, ['127.0.0.1:64286', '127.0.0.1:64287']],
      [12, ['/tmp/wt']],
    ]);
    expect(parseLsofFields('')).toEqual(new Map());
  });

  it('does not SIGTERM this process when it owns the listener', async () => {
    const { createServer } = await import('node:net');
    const server = createServer();
    const port = await new Promise<number>((resolve, reject) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') reject(new Error('no port'));
        else resolve(addr.port);
      });
    });
    // Even with this process's own cwd as the worktree, self is never signalled.
    expect(() => killListenersOnPorts([port], process.cwd())).not.toThrow();
    const stillListening = await new Promise<boolean>((resolve) => {
      const probe = createServer();
      probe.once('error', () => resolve(true));
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolve(false));
      });
    });
    expect(stillListening).toBe(true);
    await new Promise<void>((res) => server.close(() => res()));
  });
});

/** In-memory lsof/kill layer: no real process is ever signalled. */
function fakeProbe(listeners: Record<number, { pid: number; cwd: string | null }[]>) {
  const signalled: { pid: number; signal: NodeJS.Signals }[] = [];
  const logs: string[] = [];
  let listCalls = 0;
  const probe: ListenerProbe = {
    listListeners: (ports) => {
      listCalls++;
      const out = new Map<number, number[]>();
      for (const port of ports) {
        const list = listeners[port];
        if (list) out.set(port, list.map((l) => l.pid));
      }
      return out;
    },
    cwdsOf: (pids) => {
      const out = new Map<number, string>();
      for (const list of Object.values(listeners)) {
        for (const l of list) if (pids.includes(l.pid) && l.cwd) out.set(l.pid, l.cwd);
      }
      return out;
    },
    signal: (pid, signal) => {
      signalled.push({ pid, signal });
    },
    log: (m) => {
      logs.push(m);
    },
  };
  return { probe, signalled, logs, listCalls: () => listCalls };
}

describe('reapWorktreeListeners guard', () => {
  const parent = mkdtempSync(join(tmpdir(), 'sideboard-guard-'));
  const here = join(parent, 'nycfc');
  const sibling = join(parent, 'ajax');
  const unrelated = mkdtempSync(join(tmpdir(), 'sideboard-guard-other-'));
  mkdirSync(join(here, 'apps', 'desktop'), { recursive: true });
  mkdirSync(sibling);
  const SELF = 999_001;

  it('signals a listener whose cwd is this worktree or a nested dir', () => {
    const { probe, signalled } = fakeProbe({
      5001: [{ pid: 101, cwd: here }],
      5002: [{ pid: 102, cwd: join(here, 'apps', 'desktop') }],
    });
    const r = reapWorktreeListeners([5001, 5002], here, 'SIGTERM', probe, SELF);
    expect(signalled).toEqual([
      { pid: 101, signal: 'SIGTERM' },
      { pid: 102, signal: 'SIGTERM' },
    ]);
    expect(r).toEqual([101, 102]);
  });

  it('signals a pid once even when it holds several ports in the range', () => {
    const { probe, signalled } = fakeProbe({
      5001: [{ pid: 101, cwd: here }],
      5002: [{ pid: 101, cwd: here }],
    });
    reapWorktreeListeners([5001, 5002], here, 'SIGTERM', probe, SELF);
    expect(signalled).toEqual([{ pid: 101, signal: 'SIGTERM' }]);
  });

  it('passes the requested signal through (reclaim escalates to SIGKILL)', () => {
    const { probe, signalled } = fakeProbe({ 5001: [{ pid: 101, cwd: here }] });
    reapWorktreeListeners([5001], here, 'SIGKILL', probe, SELF);
    expect(signalled).toEqual([{ pid: 101, signal: 'SIGKILL' }]);
  });

  it('skips a listener with unknown cwd and logs it', () => {
    const { probe, signalled, logs } = fakeProbe({ 5001: [{ pid: 101, cwd: null }] });
    const r = reapWorktreeListeners([5001], here, 'SIGTERM', probe, SELF);
    expect(signalled).toEqual([]);
    expect(r).toEqual([]);
    expect(logs.join('\n')).toMatch(/pid 101 on port 5001 \(unknown-cwd/);
  });

  it('skips Sideboard.app and logs it', () => {
    const appCwd = '/Applications/Sideboard.app/Contents/Resources';
    const { probe, signalled, logs } = fakeProbe({ 64286: [{ pid: 201, cwd: appCwd }] });
    reapWorktreeListeners([64286], here, 'SIGTERM', probe, SELF);
    expect(signalled).toEqual([]);
    expect(logs.join('\n')).toMatch(/pid 201 on port 64286 \(sideboard-app/);
  });

  it('skips a sibling worktree, an unrelated checkout, and a root-cwd app', () => {
    const { probe, signalled, logs } = fakeProbe({
      5001: [{ pid: 301, cwd: sibling }],
      5002: [{ pid: 302, cwd: unrelated }],
      5003: [{ pid: 303, cwd: process.cwd() }],
      5004: [{ pid: 304, cwd: '/' }],
    });
    reapWorktreeListeners([5001, 5002, 5003, 5004], here, 'SIGTERM', probe, SELF);
    expect(signalled).toEqual([]);
    expect(logs).toHaveLength(4);
    for (const line of logs) expect(line).toMatch(/\(other-checkout;/);
  });

  it('does not treat a same-prefix sibling (nycfc-2) as this worktree', () => {
    const lookalike = join(parent, 'nycfc-2');
    mkdirSync(lookalike, { recursive: true });
    const { probe, signalled } = fakeProbe({ 5001: [{ pid: 401, cwd: lookalike }] });
    reapWorktreeListeners([5001], here, 'SIGTERM', probe, SELF);
    expect(signalled).toEqual([]);
  });

  it('kills nothing without a worktree path, and logs it', () => {
    for (const wt of [undefined, null, '', '   ']) {
      const { probe, signalled, logs } = fakeProbe({ 5001: [{ pid: 101, cwd: here }] });
      reapWorktreeListeners([5001], wt, 'SIGTERM', probe, SELF);
      expect(signalled).toEqual([]);
      expect(logs.join('\n')).toMatch(/no usable worktree path/);
    }
  });

  it('refuses a filesystem root or home dir as the worktree', () => {
    for (const wt of ['/', homedir()]) {
      const { probe, signalled } = fakeProbe({ 5001: [{ pid: 101, cwd: here }] });
      reapWorktreeListeners([5001], wt, 'SIGTERM', probe, SELF);
      expect(signalled).toEqual([]);
    }
  });

  it('never signals this process or pid 1, even inside the worktree', () => {
    const { probe, signalled } = fakeProbe({
      5001: [
        { pid: SELF, cwd: here },
        { pid: 1, cwd: here },
      ],
    });
    reapWorktreeListeners([5001], here, 'SIGTERM', probe, SELF);
    expect(signalled).toEqual([]);
  });

  it('ignores invalid ports without probing', () => {
    const { probe, signalled, listCalls } = fakeProbe({});
    reapWorktreeListeners([0, -1, Number.NaN, 70_000], here, 'SIGTERM', probe, SELF);
    expect(listCalls()).toBe(0);
    expect(signalled).toEqual([]);
  });

  it('classifyListener matches the reap verdicts', () => {
    const wt = usableWorktreePath(here)!;
    expect(classifyListener(here, wt)).toEqual({ kill: true });
    expect(classifyListener(null, wt)).toEqual({ kill: false, reason: 'unknown-cwd' });
    expect(classifyListener(sibling, wt)).toEqual({ kill: false, reason: 'other-checkout' });
    expect(usableWorktreePath(undefined)).toBeNull();
    expect(classifyListener('/Applications/Sideboard.app/Contents/MacOS', wt)).toEqual({
      kill: false,
      reason: 'sideboard-app',
    });
  });
});

describe('reservePort', () => {
  it('holds the port until release so a second reserve cannot steal it', async () => {
    const { createServer } = await import('node:net');
    const held = await reservePort();
    const conflict = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(true));
      server.listen(held.port, '127.0.0.1', () => {
        server.close(() => resolve(false));
      });
    });
    expect(conflict).toBe(true);
    await held.release();
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(held.port, '127.0.0.1', () => {
        server.close(() => resolve(true));
      });
    });
    expect(free).toBe(true);
  });
});

describe('isUnderWorktree', () => {
  it('accepts this worktree and nested dirs, not siblings or unrelated', () => {
    const parent = mkdtempSync(join(tmpdir(), 'sideboard-this-cwd-'));
    const here = join(parent, 'godoy-cruz');
    const other = join(parent, 'detroit-city');
    mkdirSync(here);
    mkdirSync(other);
    mkdirSync(join(here, 'apps'));
    expect(isUnderWorktree(here, here)).toBe(true);
    expect(isUnderWorktree(join(here, 'apps'), here)).toBe(true);
    expect(isUnderWorktree(other, here)).toBe(false);
    expect(isUnderWorktree(join(tmpdir(), 'unrelated'), here)).toBe(false);
  });
});

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out after ${ms}ms`);
}

describe('killDetachedRunTree', () => {
  it('does not signal pid 1 or this process', () => {
    expect(() => killDetachedRunTree(1, '/tmp/wt')).not.toThrow();
    expect(() => killDetachedRunTree(process.pid, '/tmp/wt')).not.toThrow();
  });

  it('SIGTERMs leftover process-group children after wrap exits', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-reap-wrap-'));
    const childPidFile = join(wt, 'child.pid');
    // Write then rename: the test polls for the file, and a plain writeFileSync
    // is visible (empty) before its bytes land.
    const childCode =
      `const fs = require('fs');` +
      `fs.writeFileSync(${JSON.stringify(childPidFile + '.tmp')}, String(process.pid));` +
      `fs.renameSync(${JSON.stringify(childPidFile + '.tmp')}, ${JSON.stringify(childPidFile)});` +
      'setInterval(() => {}, 1000);';
    const wrapCode = `
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], {
        cwd: ${JSON.stringify(wt)},
        stdio: 'ignore',
      });
      child.unref();
      setInterval(() => {}, 1000);
    `;
    const wrap = spawn(process.execPath, ['-e', wrapCode], {
      cwd: wt,
      detached: true,
      stdio: 'ignore',
    });
    wrap.unref();
    const wrapPid = wrap.pid;
    if (wrapPid == null) throw new Error('wrap pid missing');
    try {
      await waitUntil(() => existsSync(childPidFile), 3_000);
      const childPid = Number.parseInt(readFileSync(childPidFile, 'utf8').trim(), 10);
      expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
      process.kill(wrapPid, 'SIGKILL');
      await waitUntil(() => !pidAlive(wrapPid), 2_000);
      expect(pidAlive(childPid)).toBe(true);
      killDetachedRunTree(wrapPid, wt);
      await waitUntil(() => !pidAlive(childPid), 2_000);
    } finally {
      try {
        process.kill(-wrapPid, 'SIGKILL');
      } catch {
        // already dead
      }
      try {
        process.kill(wrapPid, 'SIGKILL');
      } catch {
        // already dead
      }
    }
  });
});

/**
 * Spawn a listener in `cwd` on a port the child picks and holds for the whole
 * test — never a port this test released back to the OS. Like a leftover Dev
 * server, it binds in DEV_PORT_BAND, not the ephemeral range: a reclaim test
 * frees the port and rebinds it, and other workers' `listen(0)` cannot land
 * there in between.
 */
async function occupyPort(cwd: string) {
  const { first, last } = DEV_PORT_BAND;
  const listenCode = `
    const net = require('net');
    const tryListen = () => {
      const port = ${first} + Math.floor(Math.random() * ${last - first + 1});
      const s = net.createServer();
      s.once('error', tryListen);
      s.listen(port, '127.0.0.1', () => process.stdout.write(port + '\\n'));
    };
    tryListen();`;
  const child = spawn(
    process.execPath,
    ['-e', listenCode],
    { cwd, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let ready = false;
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not listen')), 4000);
    child.stdout?.once('data', (buf: Buffer) => {
      ready = true;
      clearTimeout(timer);
      resolve(Number.parseInt(String(buf).trim(), 10));
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      if (ready) return;
      clearTimeout(timer);
      reject(new Error(`child exited ${code}`));
    });
  });
  return { child, port };
}

async function stillAlive(child: ReturnType<typeof spawn>): Promise<boolean> {
  await new Promise((r) => setTimeout(r, 150));
  return child.exitCode === null && child.signalCode === null;
}

describe('killListenersOnPorts with real listeners', () => {
  it('leaves a listener in an unrelated checkout alone', async () => {
    const here = mkdtempSync(join(tmpdir(), 'sideboard-reap-here-'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'sideboard-reap-elsewhere-'));
    const { child, port } = await occupyPort(elsewhere);
    try {
      killListenersOnPorts([port], here);
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('kills nothing when no worktree path is given', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-reap-nowt-'));
    const { child, port } = await occupyPort(wt);
    try {
      killListenersOnPorts([port], '');
      killListenersOnPorts([port], '   ');
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('SIGTERMs a listener whose cwd is inside the worktree', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-reap-own-'));
    const { child, port } = await occupyPort(wt);
    try {
      const exited = new Promise((r) => child.once('exit', r));
      killListenersOnPorts([port], wt);
      await exited;
      expect(child.signalCode).toBe('SIGTERM');
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('reservePortRange sticky ports', () => {
  it('reuses preferred ports when they are free', async () => {
    const first = await reservePortRange(2);
    const ports = first.map((h) => h.port);
    await Promise.all(first.map((h) => h.release()));
    const again = await reservePortRange(2, { preferred: ports });
    expect(again.map((h) => h.port)).toEqual(ports);
    await Promise.all(again.map((h) => h.release()));
  });

  it('kills a leftover listener in this worktree and reuses the port', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-reclaim-'));
    const { child, port } = await occupyPort(wt);
    try {
      const held = await reservePortRange(1, { preferred: [port], worktreePath: wt });
      expect(held[0]!.port).toBe(port);
      await held[0]!.release();
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('does not steal a sibling worktree listener', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'sideboard-sib-'));
    const here = join(parent, 'nycfc');
    const other = join(parent, 'ajax');
    mkdirSync(here);
    mkdirSync(other);
    const { child, port } = await occupyPort(other);
    try {
      const held = await reservePortRange(1, { preferred: [port], worktreePath: here });
      expect(held[0]!.port).not.toBe(port);
      await held[0]!.release();
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('does not steal a listener from an unrelated checkout (not a sibling)', async () => {
    const here = mkdtempSync(join(tmpdir(), 'sideboard-unrel-here-'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'sideboard-unrel-other-'));
    const { child, port } = await occupyPort(elsewhere);
    try {
      const held = await reservePortRange(1, { preferred: [port], worktreePath: here });
      expect(held[0]!.port).not.toBe(port);
      await held[0]!.release();
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('does not reclaim a held preferred port without a worktree path', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-reclaim-nowt-'));
    const { child, port } = await occupyPort(wt);
    try {
      const held = await reservePortRange(1, { preferred: [port] });
      expect(held[0]!.port).not.toBe(port);
      await held[0]!.release();
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('keeps SIDEBOARD_PORT when a sibling holds a later slot in the range', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'sideboard-sib-slot-'));
    const here = join(parent, 'nycfc');
    const other = join(parent, 'ajax');
    mkdirSync(here);
    mkdirSync(other);
    const { child, port: siblingPort } = await occupyPort(other);
    // SIDEBOARD_PORT is free (we only just released our own hold on it); the
    // later slot is the sibling's live listener.
    const [first] = await reservePortRange(1);
    const ports = [first!.port, siblingPort];
    await first!.release();
    try {
      const held = await reservePortRange(2, { preferred: ports, worktreePath: here });
      expect(held[0]!.port).toBe(ports[0]);
      expect(held).toHaveLength(2);
      await Promise.all(held.map((h) => h.release()));
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('allocates a fresh range as a contiguous block outside the ephemeral range', async () => {
    const held = await reservePortRange(10);
    try {
      const ports = held.map((h) => h.port);
      expect(ports).toEqual(ports.map((_, i) => ports[0]! + i));
      expect(ports[0]!).toBeGreaterThanOrEqual(DEV_PORT_BAND.first);
      expect(ports[9]!).toBeLessThanOrEqual(DEV_PORT_BAND.last);
      // Below Linux's 32768 and macOS/Windows's 49152 ephemeral floors.
      expect(DEV_PORT_BAND.last).toBeLessThan(32768);
    } finally {
      await Promise.all(held.map((h) => h.release()));
    }
  });

  it('leaves another script’s free reserved ports alone', async () => {
    const blocked = await reservePortRange(3);
    const avoid = blocked.map((h) => h.port);
    await Promise.all(blocked.map((h) => h.release()));
    const held = await reservePortRange(3, { avoid });
    try {
      expect(held.map((h) => h.port).some((p) => avoid.includes(p))).toBe(false);
    } finally {
      await Promise.all(held.map((h) => h.release()));
    }
  });

  it('does not kill another script when its port is reserved', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-avoid-kill-'));
    const { child, port } = await occupyPort(wt);
    try {
      const held = await reservePortRange(1, {
        preferred: [port],
        worktreePath: wt,
        avoid: [port],
      });
      expect(held[0]!.port).not.toBe(port);
      await held[0]!.release();
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('startDevServer sticky ports', () => {
  it('persists ports and reuses them on the next start', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-sticky-dev-'));
    mkdirSync(join(wt, '.sideboard'));
    writeFileSync(
      join(wt, '.sideboard', 'settings.toml'),
      `[scripts.run.dev]\ncommand = "echo ok"\n`,
    );
    const first = await startDevServer(wt, wt);
    expect(first).not.toBeNull();
    const ports = first!.ports;
    expect(ports.length).toBeGreaterThan(0);
    expect(loadWorktreeRunPorts(wt, 'dev')).toEqual(ports);
    first!.kill();
    await first!.done;
    const second = await startDevServer(wt, wt);
    expect(second!.ports).toEqual(ports);
    second!.kill();
    await second!.done;
  });

  it('gives each script its own ports so they can run together', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-two-scripts-'));
    mkdirSync(join(wt, '.sideboard'));
    writeFileSync(
      join(wt, '.sideboard', 'settings.toml'),
      `[scripts.run.dev]\ncommand = "echo desktop"\n[scripts.run.mobile]\ncommand = "echo mobile"\n`,
    );
    const desktop = await startDevServer(wt, wt, undefined, { scriptName: 'dev' });
    const mobile = await startDevServer(wt, wt, undefined, { scriptName: 'mobile' });
    expect(desktop).not.toBeNull();
    expect(mobile).not.toBeNull();
    const overlap = desktop!.ports.filter((p) => mobile!.ports.includes(p));
    expect(overlap).toEqual([]);
    desktop!.kill();
    mobile!.kill();
    await desktop!.done;
    await mobile!.done;
  });
});
