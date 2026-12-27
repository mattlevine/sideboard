import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCodexAuth } from './codex-auth.js';
import { loginCodex, logoutCodex, refreshCodexLogin, removeOpenCodexHomes, sweepCodexHomes, UNHELD_MARKER, type CodexLogin } from './codex-cli.js';
import { until } from './testing/cloud-stack.js';
import { fakeCodex, fakeCodexAuth, type FakeCodex } from './testing/fake-codex.js';

/**
 * npm's `codex` is a wrapper that runs the real program as a child
 * (docs/system/self-hosted-cloud.md §22.3): ending a job must end both.
 */

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Ends a fake left running. It may end on its own at any moment (its group was just killed), so gone is fine. */
const end = (pid: number) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
  }
};

describe('a codex that is a wrapper around the real program', { timeout: 20_000 }, () => {
  let fake: FakeCodex;
  afterEach(() => {
    removeOpenCodexHomes();
    if (fake.pid()) end(fake.pid());
    fake.remove();
  });

  /** A browser sign-in waiting for its approval (or already saved, with `linger`). */
  async function signingIn(login: '' | 'linger', opts: Partial<CodexLogin> = {}) {
    fake = fakeCodex({ wrapped: true });
    fake.set('login', login);
    const abort = new AbortController();
    const running = loginCodex(fake.cli, { mode: 'browser', signal: abort.signal, use: async () => true, ...opts });
    await until(() => fake.pid() > 0 && alive(fake.pid()), 5000, 'the inner process');
    if (login === 'linger') await until(() => existsSync(join(fake.home(), 'auth.json')), 5000, 'saved');
    return { abort, running };
  }

  it('Cancel ends the real program too, so a later approval saves nothing', async () => {
    const { abort, running } = await signingIn('');
    abort.abort();
    expect(await running).toEqual({ ok: false, reason: 'cancelled' });
    await until(() => !alive(fake.pid()), 2000, 'the inner process ended');
    expect(existsSync(fake.home())).toBe(false);
  });

  it('quitting ends it, and the removed folder stays removed after an approval', async () => {
    const { running } = await signingIn('');
    removeOpenCodexHomes();
    fake.set('login', 'approve');
    await until(() => !alive(fake.pid()), 2000, 'the inner process ended');
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(fake.home())).toBe(false);
    expect(await running).toEqual({ ok: false, reason: 'failed' });
  });

  it('a sign-in that runs out of time is ended', async () => {
    const { running } = await signingIn('', { timeoutMs: 1000 });
    expect(await running).toEqual({ ok: false, reason: 'failed' });
    await until(() => !alive(fake.pid()), 2000, 'the inner process ended');
  });

  it('a login saved before Cancel landed is signed out; one that ran out of time too', async () => {
    const { abort, running } = await signingIn('linger');
    abort.abort();
    expect(await running).toEqual({ ok: false, reason: 'cancelled', signedOut: true });
    expect(fake.calls()).toEqual(['login-browser', 'logout fake-refresh-not-real-login']);

    fake.remove();
    const late = await signingIn('linger', { timeoutMs: 1000 });
    fake.set('logout', 'fail');
    expect(await late.running).toEqual({ ok: false, reason: 'failed', signedOut: false });
  });

  it('a saved login survives a quit, and the next start signs it out and removes it', async () => {
    const { running } = await signingIn('linger');
    const home = fake.home();
    removeOpenCodexHomes();
    expect([existsSync(join(home, 'auth.json')), existsSync(join(home, UNHELD_MARKER))]).toEqual([true, true]);
    await running;
  });

  it('the sweep signs out a login nobody holds, removes it either way, and leaves one handed on signed in', async () => {
    fake = fakeCodex({ wrapped: true });
    const base = mkdtempSync(join(tmpdir(), 'cloud-sweep-'));
    const gone = spawnSync(process.execPath, ['-e', '']).pid!;
    /** What an app that quit or was killed left behind. */
    const left = (name: string, n: number, unheld: boolean) => {
      const home = join(base, `sb-codex-${gone}-${name}`);
      mkdirSync(home);
      writeFileSync(join(home, 'auth.json'), fakeCodexAuth(n));
      if (unheld) writeFileSync(join(home, UNHELD_MARKER), '');
      return home;
    };
    try {
      const signedOut = left('unheld', 1, true);
      const held = left('handed-on', 2, false);
      await sweepCodexHomes(() => fake.cli, base);
      expect(fake.calls()).toEqual(['logout fake-refresh-not-real-1']);
      expect([existsSync(signedOut), existsSync(held)]).toEqual([false, false]);

      fake.set('logout', 'fail');
      const unreached = left('unreached', 3, true);
      await sweepCodexHomes(() => fake.cli, base);
      expect(fake.calls().at(-1)).toBe('logout fake-refresh-not-real-3');
      expect(existsSync(unreached)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('a login being handed on is not marked as nobody’s', async () => {
    fake = fakeCodex({ wrapped: true });
    let marked: boolean | null = null;
    const use = async () => ((marked = existsSync(join(fake.home(), UNHELD_MARKER))), true);
    expect(await loginCodex(fake.cli, { mode: 'browser', use })).toEqual({ ok: true });
    expect(marked).toBe(false);
  });

  it('a refresh and a sign-out answer, and leave no process behind', async () => {
    fake = fakeCodex({ wrapped: true });
    const auth = parseCodexAuth(fakeCodexAuth(1))!;
    expect(await refreshCodexLogin(fake.cli, auth, 10_000)).toMatchObject({ kind: 'refreshed' });
    await until(() => !alive(fake.pid()), 2000, 'the refresh ended');
    expect(await logoutCodex(fake.cli, auth, 10_000)).toBe(true);
    await until(() => !alive(fake.pid()), 2000, 'the sign-out ended');
  });
});
