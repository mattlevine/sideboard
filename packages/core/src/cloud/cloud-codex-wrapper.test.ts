import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCodexAuth } from './codex-auth.js';
import { loginCodex, logoutCodex, refreshCodexLogin, removeOpenCodexHomes, type CodexLogin } from './codex-cli.js';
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

describe('a codex that is a wrapper around the real program', { timeout: 20_000 }, () => {
  let fake: FakeCodex;
  afterEach(() => {
    removeOpenCodexHomes();
    if (fake.pid() && alive(fake.pid())) process.kill(fake.pid(), 'SIGKILL');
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

  it('a refresh and a sign-out answer, and leave no process behind', async () => {
    fake = fakeCodex({ wrapped: true });
    const auth = parseCodexAuth(fakeCodexAuth(1))!;
    expect(await refreshCodexLogin(fake.cli, auth, 10_000)).toMatchObject({ kind: 'refreshed' });
    await until(() => !alive(fake.pid()), 2000, 'the refresh ended');
    expect(await logoutCodex(fake.cli, auth, 10_000)).toBe(true);
    await until(() => !alive(fake.pid()), 2000, 'the sign-out ended');
  });
});
