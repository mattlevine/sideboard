import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateAppEnvironment } from './app-settings.js';
import {
  applySavedEnvironment,
  applySharedAppEnvironment,
  projectChildEnv,
  withoutSavedValues,
} from './env-scope.js';
import { GLOBAL_WORKSPACE_ID } from './orchestrator-thread.js';

// Dummy values only.
const TEST_KEYS = [
  'SHARED_TEST',
  'ALPHA_TEST',
  'BETA_TEST',
  'ALPHA_BETA_TEST',
  'GAMMA_TEST',
  'APP_TEST',
  'POSTHOG_HOST',
];

const testKeys = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(TEST_KEYS.filter((k) => env[k] != null).map((k) => [k, env[k]]));

describe('saved env per project', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;
  const prevVault = process.env.SIDEBOARD_SECRET_VAULT;
  let dataDir: string;
  let root: string;
  let registered: Array<{ path: string; name: string; addedAt: string }>;

  /** Register a repo named `name` at `<root>/<dir>`; returns its path. */
  function register(name: string, dir = name.replace(/ /g, '-')): string {
    const path = join(root, dir);
    mkdirSync(path, { recursive: true });
    registered.push({ path, name, addedAt: '2026-01-01T00:00:00.000Z' });
    writeFileSync(join(dataDir, 'workspaces.json'), JSON.stringify(registered));
    return path;
  }

  /** A linked worktree outside the repo, as Sideboard creates them. */
  function linkedWorktree(repo: string, name: string): string {
    const path = join(root, 'worktrees', name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, '.git'), `gitdir: ${repo}/.git/worktrees/${name}\n`);
    return path;
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-env-scope-'));
    // realpath: macOS tmpdir is a /var symlink; linked-worktree lookup canonicalizes.
    root = realpathSync(dataDir);
    registered = [];
    process.env.SIDEBOARD_APP_DATA = dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    for (const key of TEST_KEYS) delete process.env[key];
    updateAppEnvironment({
      SHARED_TEST: 'shared',
      ALPHA_TEST: 'a',
      BETA_TEST: 'b',
    });
  });

  afterEach(() => {
    for (const key of TEST_KEYS) delete process.env[key];
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    if (prevVault === undefined) delete process.env.SIDEBOARD_SECRET_VAULT;
    else process.env.SIDEBOARD_SECRET_VAULT = prevVault;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("gives a project's worktree its keys and shared keys, not another project's", () => {
    const alpha = register('alpha');
    const beta = register('beta');
    const alphaBeta = register('alpha beta');
    updateAppEnvironment({ ALPHA_BETA_TEST: 'ab' });
    expect(testKeys(projectChildEnv(linkedWorktree(alpha, 'aarhus')))).toEqual({
      SHARED_TEST: 'shared',
      ALPHA_TEST: 'a',
    });
    expect(testKeys(projectChildEnv(beta))).toEqual({ SHARED_TEST: 'shared', BETA_TEST: 'b' });
    // `ALPHA_BETA_` is the longer prefix, so that key is "alpha beta"'s, not alpha's.
    expect(testKeys(projectChildEnv(alphaBeta))).toEqual({
      SHARED_TEST: 'shared',
      ALPHA_BETA_TEST: 'ab',
    });
  });

  it('gives a Global chat and an unregistered path shared keys only', () => {
    register('alpha');
    register('beta');
    expect(testKeys(projectChildEnv(GLOBAL_WORKSPACE_ID))).toEqual({ SHARED_TEST: 'shared' });
    expect(testKeys(projectChildEnv(join(root, 'elsewhere')))).toEqual({ SHARED_TEST: 'shared' });
    expect(testKeys(projectChildEnv(null))).toEqual({ SHARED_TEST: 'shared' });
  });

  it('keeps a shell value, even one named for another project', () => {
    const alpha = register('alpha');
    register('beta');
    process.env.ALPHA_TEST = 'from-shell';
    process.env.BETA_TEST = 'beta-shell';
    expect(testKeys(projectChildEnv(alpha))).toEqual({
      SHARED_TEST: 'shared',
      ALPHA_TEST: 'from-shell',
      BETA_TEST: 'beta-shell',
    });
  });

  it('builds a terminal env with its extras and the same keys', () => {
    const alpha = register('alpha');
    register('beta');
    const env = projectChildEnv(alpha, { TERM: 'xterm-256color' });
    expect(env.TERM).toBe('xterm-256color');
    expect(testKeys(env)).toEqual({ SHARED_TEST: 'shared', ALPHA_TEST: 'a' });
  });

  it('gives keys of a prefix two repos share (same name, different paths) to neither', () => {
    const one = register('app', 'app-one');
    const two = register('app', 'app-two');
    updateAppEnvironment({ APP_TEST: 'dup' });
    expect(testKeys(projectChildEnv(one))).not.toHaveProperty('APP_TEST');
    expect(testKeys(projectChildEnv(two))).not.toHaveProperty('APP_TEST');
    expect(testKeys(projectChildEnv(GLOBAL_WORKSPACE_ID))).not.toHaveProperty('APP_TEST');
    expect(testKeys(applySavedEnvironment({}, one))).not.toHaveProperty('APP_TEST');
  });

  it('resolves shared and project keys on a bare env, as the CLI spawns scripts', () => {
    const alpha = register('alpha');
    register('beta');
    expect(testKeys(applySavedEnvironment({}, alpha))).toEqual({ SHARED_TEST: 'shared', ALPHA_TEST: 'a' });
    // A login-shell copy: its own SHARED_TEST wins; a stale copy of beta's saved value goes.
    const login: NodeJS.ProcessEnv = { SHARED_TEST: 'shell', BETA_TEST: 'b' };
    expect(testKeys(applySavedEnvironment(login, alpha))).toEqual({
      SHARED_TEST: 'shell',
      ALPHA_TEST: 'a',
    });
  });

  it('never fills PostHog credentials from saved keys', () => {
    const alpha = register('alpha');
    updateAppEnvironment({ POSTHOG_HOST: 'https://posthog.example' });
    expect(applySavedEnvironment({}, alpha).POSTHOG_HOST).toBeUndefined();
    expect(projectChildEnv(alpha).POSTHOG_HOST).toBeUndefined();
  });

  it('keeps project keys out of the app env and takes back fills that are no longer shared', () => {
    register('alpha');
    register('beta');
    const appEnv: NodeJS.ProcessEnv = { ALPHA_TEST: 'from-shell' };
    applySharedAppEnvironment(appEnv);
    expect(testKeys(appEnv)).toEqual({ SHARED_TEST: 'shared', ALPHA_TEST: 'from-shell' });

    updateAppEnvironment({ SHARED_TEST: null });
    applySharedAppEnvironment(appEnv);
    // The shell's value stays; Sideboard's own fill of a deleted key goes.
    expect(testKeys(appEnv)).toEqual({ ALPHA_TEST: 'from-shell' });
  });

  // Last: this one puts fills into process.env, as Sideboard.app does at launch.
  it('stops a key loaded before its project was registered, in the app env and its copies', () => {
    const alpha = register('alpha');
    updateAppEnvironment({ GAMMA_TEST: 'g' });
    applySharedAppEnvironment(process.env);
    expect(process.env.GAMMA_TEST).toBe('g'); // shared while gamma is unregistered
    const loginCache: NodeJS.ProcessEnv = { ...process.env }; // a copy taken back then

    const gamma = register('gamma');
    expect(testKeys(projectChildEnv(GLOBAL_WORKSPACE_ID))).not.toHaveProperty('GAMMA_TEST');
    expect(testKeys(projectChildEnv(alpha))).not.toHaveProperty('GAMMA_TEST');
    expect(process.env.GAMMA_TEST).toBeUndefined(); // the spawn refreshed the app env
    expect(testKeys(applySavedEnvironment({ ...loginCache }, alpha))).not.toHaveProperty('GAMMA_TEST');
    expect(withoutSavedValues(loginCache).GAMMA_TEST).toBeUndefined();
    expect(projectChildEnv(gamma).GAMMA_TEST).toBe('g');

    updateAppEnvironment({ SHARED_TEST: null, ALPHA_TEST: null, BETA_TEST: null, ALPHA_BETA_TEST: null, GAMMA_TEST: null });
    applySharedAppEnvironment(process.env);
  });
});
