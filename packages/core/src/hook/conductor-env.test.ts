import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateAppEnvironment } from '../store/app-settings.js';
import { buildWorkspaceScriptEnv, captureLoginEnv, runWorkspaceSetup } from './conductor.js';
import { runCursorWorktreeSetup } from './cursor-worktrees.js';

describe('saved env keys in setup and run scripts', () => {
  // Dummy values only. No Sideboard.app here: core resolves keys itself, as the CLI does.
  const prev = { data: process.env.SIDEBOARD_APP_DATA, vault: process.env.SIDEBOARD_SECRET_VAULT };
  let root: string;
  let alpha: string;
  const pick = (env: NodeJS.ProcessEnv) =>
    Object.fromEntries(Object.entries(env).filter(([k]) => k.endsWith('_TEST')));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sb-script-env-'));
    process.env.SIDEBOARD_APP_DATA = join(root, 'data');
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    alpha = join(root, 'alpha');
    for (const dir of [alpha, join(root, 'beta'), join(root, 'data')]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(root, 'data', 'workspaces.json'),
      JSON.stringify([
        { path: alpha, name: 'alpha', addedAt: 'x' },
        { path: join(root, 'beta'), name: 'beta', addedAt: 'x' },
      ]),
    );
    updateAppEnvironment({ SHARED_TEST: 's', ALPHA_TEST: 'a', BETA_TEST: 'b' });
  });

  afterEach(() => {
    process.env.SIDEBOARD_APP_DATA = prev.data;
    process.env.SIDEBOARD_SECRET_VAULT = prev.vault;
    if (prev.data === undefined) delete process.env.SIDEBOARD_APP_DATA;
    if (prev.vault === undefined) delete process.env.SIDEBOARD_SECRET_VAULT;
    rmSync(root, { recursive: true, force: true });
  });

  it("gives a script shared keys and its project's keys, shell first", () => {
    const opts = { worktreePath: join(root, 'wt'), repoPath: alpha };
    expect(pick(buildWorkspaceScriptEnv(opts, {}))).toEqual({ SHARED_TEST: 's', ALPHA_TEST: 'a' });
    // A cached login env: its own SHARED_TEST wins; a copy of beta's saved value does not survive.
    expect(pick(buildWorkspaceScriptEnv(opts, { SHARED_TEST: 'shell', BETA_TEST: 'b' }))).toEqual({
      SHARED_TEST: 'shell',
      ALPHA_TEST: 'a',
    });
  });

  it('keeps saved values the app env holds out of the login-shell cache', async () => {
    process.env.ALPHA_TEST = 'a'; // as if Sideboard.app had filled it
    process.env.KEEP_TEST = 'shell';
    try {
      const login = await captureLoginEnv();
      expect(login.ALPHA_TEST).toBeUndefined();
      expect(login.KEEP_TEST).toBe('shell');
    } finally {
      delete process.env.ALPHA_TEST;
      delete process.env.KEEP_TEST;
    }
  });

  it("runs a setup script without a filtered key the parent's process.env holds", async () => {
    mkdirSync(join(alpha, '.sideboard'));
    writeFileSync(
      join(alpha, '.sideboard', 'settings.toml'),
      '[scripts]\nsetup = "echo keys=$SHARED_TEST$ALPHA_TEST$BETA_TEST"\n',
    );
    const wt = join(root, 'wt-setup');
    mkdirSync(wt);
    process.env.BETA_TEST = 'b'; // beta's saved value, inherited by the launcher
    try {
      const lines: string[] = [];
      await runWorkspaceSetup(alpha, wt, (line) => lines.push(line));
      expect(lines).toContain('keys=sa');
    } finally {
      delete process.env.BETA_TEST;
    }
  });

  it('runs Cursor worktrees.json setup with the same keys', async () => {
    mkdirSync(join(alpha, '.cursor'));
    writeFileSync(
      join(alpha, '.cursor', 'worktrees.json'),
      JSON.stringify({ 'setup-worktree': ['echo "keys=$SHARED_TEST$ALPHA_TEST$BETA_TEST"'] }),
    );
    const wt = join(root, 'wt');
    mkdirSync(wt);
    const lines: string[] = [];
    process.env.BETA_TEST = 'b'; // filtered for alpha; must not come back from the parent
    try {
      const result = await runCursorWorktreeSetup(alpha, wt, (line) => lines.push(line));
      expect(result.exitCode).toBe(0);
    } finally {
      delete process.env.BETA_TEST;
    }
    expect(lines).toContain('keys=sa');
  });
});
