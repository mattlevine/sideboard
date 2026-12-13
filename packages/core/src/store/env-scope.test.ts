import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadAppSettings, updateAppEnvironment } from './app-settings.js';
import {
  applySavedEnvironment,
  applySharedAppEnvironment,
  projectChildEnv,
  registeredRepoRoot,
  threadChildEnv,
  withoutSavedValues,
} from './env-scope.js';
import { saveEnvironmentPatch } from './env-vars.js';
import { GLOBAL_WORKSPACE_ID } from './orchestrator-thread.js';

// Dummy values only.
const TEST_KEYS = [
  'SHARED_TEST',
  'ALPHA_TEST',
  'BETA_TEST',
  'ALPHA_BETA_TEST',
  'ALPHA_API_TEST',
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

  function writeRegistry(): void {
    writeFileSync(join(dataDir, 'workspaces.json'), JSON.stringify(registered));
  }

  /** Register a repo named `name` at `<root>/<dir>` (a real checkout dir); returns its path. */
  function register(name: string, dir = name.replace(/ /g, '-')): string {
    const path = join(root, dir);
    mkdirSync(join(path, '.git'), { recursive: true });
    registered.push({ path, name, addedAt: '2026-01-01T00:00:00.000Z' });
    writeRegistry();
    return path;
  }

  function unregister(path: string): void {
    registered = registered.filter((w) => w.path !== path);
    writeRegistry();
  }

  /** A linked worktree of `repo` at `path`, as `git worktree add` writes it. */
  function linkedWorktree(repo: string, path: string): string {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, '.git'), `gitdir: ${repo}/.git/worktrees/wt\n`);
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
  });

  afterEach(() => {
    for (const key of TEST_KEYS) delete process.env[key];
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    if (prevVault === undefined) delete process.env.SIDEBOARD_SECRET_VAULT;
    else process.env.SIDEBOARD_SECRET_VAULT = prevVault;
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** alpha, beta, and "alpha beta" registered; one key each plus a shared one, saved as Settings does. */
  function threeProjects() {
    const alpha = register('alpha');
    const beta = register('beta');
    const alphaBeta = register('alpha beta');
    saveEnvironmentPatch({ SHARED_TEST: 'shared', ALPHA_TEST: 'a', BETA_TEST: 'b', ALPHA_BETA_TEST: 'ab' });
    return { alpha, beta, alphaBeta };
  }

  it("gives a project's worktree its keys and shared keys, not another project's", () => {
    const { alpha, beta, alphaBeta } = threeProjects();
    expect(testKeys(projectChildEnv(linkedWorktree(alpha, join(root, 'worktrees', 'aarhus'))))).toEqual({
      SHARED_TEST: 'shared',
      ALPHA_TEST: 'a',
    });
    expect(testKeys(projectChildEnv(beta))).toEqual({ SHARED_TEST: 'shared', BETA_TEST: 'b' });
    // `ALPHA_BETA_` was the longer prefix when it was saved, so the key is "alpha beta"'s.
    expect(testKeys(projectChildEnv(alphaBeta))).toEqual({ SHARED_TEST: 'shared', ALPHA_BETA_TEST: 'ab' });
  });

  it('gives a Global chat and an unregistered path shared keys only', () => {
    threeProjects();
    expect(testKeys(projectChildEnv(GLOBAL_WORKSPACE_ID))).toEqual({ SHARED_TEST: 'shared' });
    expect(testKeys(threadChildEnv({ repoPath: GLOBAL_WORKSPACE_ID, worktreePath: '' }))).toEqual({
      SHARED_TEST: 'shared',
    });
    expect(testKeys(projectChildEnv(join(root, 'elsewhere')))).toEqual({ SHARED_TEST: 'shared' });
    expect(testKeys(projectChildEnv(null))).toEqual({ SHARED_TEST: 'shared' });
  });

  it('keeps a shell value, even one named for another project', () => {
    const { alpha } = threeProjects();
    process.env.ALPHA_TEST = 'from-shell';
    process.env.BETA_TEST = 'beta-shell';
    expect(testKeys(projectChildEnv(alpha))).toEqual({
      SHARED_TEST: 'shared',
      ALPHA_TEST: 'from-shell',
      BETA_TEST: 'beta-shell',
    });
  });

  it("removes a filtered saved value the parent env holds (it would otherwise reach the child)", () => {
    const { alpha } = threeProjects();
    process.env.BETA_TEST = 'b'; // beta's saved value, as an inherited copy
    expect(testKeys(projectChildEnv(alpha))).not.toHaveProperty('BETA_TEST');
    expect(testKeys(applySavedEnvironment({ ...process.env }, alpha))).not.toHaveProperty('BETA_TEST');
  });

  it('builds a terminal env from the thread: its repo path first, with extras', () => {
    const { alpha, beta } = threeProjects();
    // A beta worktree whose folder sits inside alpha's checkout.
    const nested = linkedWorktree(beta, join(alpha, '.worktrees', 'beta-wt'));
    const env = threadChildEnv({ repoPath: beta, worktreePath: nested }, { TERM: 'xterm-256color' });
    expect(env.TERM).toBe('xterm-256color');
    expect(testKeys(env)).toEqual({ SHARED_TEST: 'shared', BETA_TEST: 'b' });
  });

  it("resolves a nested linked worktree by its .git file, not the folder that contains it", () => {
    const { alpha, beta } = threeProjects();
    const nested = linkedWorktree(beta, join(alpha, '.worktrees', 'beta-wt'));
    expect(registeredRepoRoot(nested)).toBe(beta);
    expect(testKeys(projectChildEnv(nested))).toEqual({ SHARED_TEST: 'shared', BETA_TEST: 'b' });
    // Another repo's checkout inside alpha's folder is not alpha's.
    const vendored = join(alpha, 'vendor', 'other');
    mkdirSync(join(vendored, '.git'), { recursive: true });
    expect(registeredRepoRoot(vendored)).toBeNull();
    expect(testKeys(projectChildEnv(vendored))).toEqual({ SHARED_TEST: 'shared' });
    // A plain folder inside alpha's checkout is alpha's (containment, the last fallback).
    mkdirSync(join(alpha, 'src'));
    expect(registeredRepoRoot(join(alpha, 'src'))).toBe(alpha);
  });

  it('withholds a key saved while two repos shared its prefix (same name, different paths)', () => {
    const one = register('app', 'app-one');
    const two = register('app', 'app-two');
    saveEnvironmentPatch({ APP_TEST: 'dup' });
    expect(testKeys(projectChildEnv(one))).not.toHaveProperty('APP_TEST');
    expect(testKeys(projectChildEnv(two))).not.toHaveProperty('APP_TEST');
    expect(testKeys(projectChildEnv(GLOBAL_WORKSPACE_ID))).not.toHaveProperty('APP_TEST');
  });

  it('never moves a key when the project list changes', () => {
    const alpha = register('alpha');
    const beta = register('beta');
    saveEnvironmentPatch({ SHARED_TEST: 'shared', ALPHA_API_TEST: 'api', BETA_TEST: 'b' });

    // Registering alpha-api later does not hand it alpha's ALPHA_API_TEST.
    const alphaApi = register('alpha-api');
    expect(testKeys(projectChildEnv(alpha))).toEqual({ SHARED_TEST: 'shared', ALPHA_API_TEST: 'api' });
    expect(testKeys(projectChildEnv(alphaApi))).toEqual({ SHARED_TEST: 'shared' });

    // Removing beta orphans BETA_TEST: it reaches no one, Global included.
    unregister(beta);
    for (const path of [GLOBAL_WORKSPACE_ID, alpha, alphaApi, beta]) {
      expect(testKeys(projectChildEnv(path))).not.toHaveProperty('BETA_TEST');
    }
    // Registering a project later does not take over a shared key either.
    register('shared');
    expect(testKeys(projectChildEnv(alpha)).SHARED_TEST).toBe('shared');
  });

  it('records the owners of keys saved before this change once, from their names then', () => {
    const alpha = register('alpha');
    updateAppEnvironment({ SHARED_TEST: 'shared', ALPHA_API_TEST: 'api' }); // no owners recorded
    expect(loadAppSettings().environmentOwners).toBeUndefined();
    expect(testKeys(projectChildEnv(alpha))).toEqual({ SHARED_TEST: 'shared', ALPHA_API_TEST: 'api' });
    expect(loadAppSettings().environmentOwners).toEqual({ ALPHA_API_TEST: { repo: alpha } });
    const alphaApi = register('alpha-api');
    expect(testKeys(projectChildEnv(alphaApi))).toEqual({ SHARED_TEST: 'shared' });
  });

  it('resolves shared and project keys on a bare env, as the CLI spawns scripts', () => {
    const { alpha } = threeProjects();
    expect(testKeys(applySavedEnvironment({}, alpha))).toEqual({ SHARED_TEST: 'shared', ALPHA_TEST: 'a' });
    // A login-shell copy: its own SHARED_TEST wins; a copy of beta's saved value goes.
    expect(testKeys(applySavedEnvironment({ SHARED_TEST: 'shell', BETA_TEST: 'b' }, alpha))).toEqual({
      SHARED_TEST: 'shell',
      ALPHA_TEST: 'a',
    });
  });

  it('fills PostHog keys like any other saved key (posthog_api is gone)', () => {
    const alpha = register('alpha');
    saveEnvironmentPatch({ POSTHOG_HOST: 'https://posthog.example' });
    expect(applySavedEnvironment({}, alpha).POSTHOG_HOST).toBe('https://posthog.example');
    expect(projectChildEnv(alpha).POSTHOG_HOST).toBe('https://posthog.example');
  });

  it('keeps project keys out of the app env and takes back fills that are no longer shared', () => {
    threeProjects();
    const appEnv: NodeJS.ProcessEnv = { ALPHA_TEST: 'from-shell' };
    applySharedAppEnvironment(appEnv);
    expect(testKeys(appEnv)).toEqual({ SHARED_TEST: 'shared', ALPHA_TEST: 'from-shell' });

    updateAppEnvironment({ SHARED_TEST: null });
    applySharedAppEnvironment(appEnv);
    // The shell's value stays; Sideboard's own fill of a deleted key goes.
    expect(testKeys(appEnv)).toEqual({ ALPHA_TEST: 'from-shell' });
  });

  it('keeps saved values out of a login-shell base', () => {
    threeProjects();
    const base = withoutSavedValues({ SHARED_TEST: 'shared', ALPHA_TEST: 'a', OTHER: 'x' });
    expect(base).toEqual({ OTHER: 'x' });
  });
});
