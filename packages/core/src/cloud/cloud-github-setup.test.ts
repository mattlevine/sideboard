import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentRpcDispatcher } from '../agent-rpc/handlers.js';
import { setCloudGithubSetup, type GithubSetup } from './cloud-github-setup.js';
import { macGithubApp } from './mac-github-setup.js';
import { until } from './testing/cloud-stack.js';
import { startGithubEnv, type GithubEnv } from './testing/github-env.js';
import { approvedHost } from './testing/host-state.js';

/**
 * The GitHub App steps as an agent calls them (docs/system/self-hosted-cloud.md
 * §16 S4): agent RPC → the Mac's cloud client → the cloud host → a fake
 * GitHub. The person's part is the browser; nothing secret comes back.
 */

let env: GithubEnv | undefined;
let cloudDir = '';
beforeEach(() => {
  cloudDir = mkdtempSync(join(tmpdir(), 'cloud-gh-setup-'));
  vi.stubEnv('SIDEBOARD_CLOUD_DIR', cloudDir);
});
afterEach(async () => {
  setCloudGithubSetup(null);
  vi.unstubAllEnvs();
  await env?.close();
  env = undefined;
  rmSync(cloudDir, { recursive: true, force: true });
});

const rpc = (method: 'cloud.githubStatus' | 'cloud.githubSetUp', params: unknown = {}) => createAgentRpcDispatcher()[method]!(params, { cwd: '/', notify: () => {} }) as Promise<GithubSetup>;

describe('cloud.githubStatus and cloud.githubSetUp', () => {
  it('are refused without an approved host, without the desktop, or with a repo that is not owner/name', async () => {
    expect(await rpc('cloud.githubSetUp')).toMatchObject({ ok: false, state: 'unavailable', next: expect.stringContaining('No approved cloud host') });
    approvedHost();
    expect(await rpc('cloud.githubStatus')).toMatchObject({ ok: false, next: expect.stringContaining('desktop') });
    expect(await rpc('cloud.githubStatus', { repo: 'https://github.com/o/r' })).toMatchObject({ ok: false, next: expect.stringContaining('owner/name') });
  });

  it('send the person to upgrade a host too old to hold GitHub Apps', async () => {
    env = await startGithubEnv({ app: false, repos: ['owner/repo'] });
    approvedHost();
    const github = macGithubApp(() => env!.mac, () => () => {}, { githubApi: env.fake.url });
    setCloudGithubSetup({ status: github.status, setUp: github.setUp });
    // Such a host's status has no `github` in it.
    const spy = vi.spyOn(env.mac, 'request').mockResolvedValue({ type: 'status' } as never);
    expect(await rpc('cloud.githubStatus')).toMatchObject({ ok: false, next: 'Your cloud host is from an older release. The person runs: sideboard cloud upgrade.' });
    spy.mockRestore();
  });

  it('take a person through create and install, one page at a time, safely repeated and resumed, with no key, code or token in any answer', async () => {
    env = await startGithubEnv({ app: false, repos: ['owner/repo', 'acme/site'], organizations: ['acme'] });
    approvedHost();
    env.fake.installed.delete('acme/site');
    const browser: string[] = [];
    const tracker = () => {
      const github = macGithubApp(() => env!.mac, () => (url) => void browser.push(url), { githubApi: env!.fake.url, timeoutMs: 10_000 });
      setCloudGithubSetup({ status: github.status, setUp: github.setUp });
      return github;
    };
    let github = tracker();
    const answers: GithubSetup[] = [];
    const secrets = ['127.0.0.1', 'fake-client-secret', 'fake-webhook-secret', 'ghs_', 'BEGIN '];
    const call = async (method: Parameters<typeof rpc>[0], params: unknown = {}) => {
      const answer = await rpc(method, params);
      answers.push(answer);
      return answer;
    };
    /** The person presses Create GitHub App: GitHub sends the browser back to the Mac. */
    const press = async (start: string, owner: string) => {
      const form = await (await fetch(start)).text();
      const state = new URL(/action="([^"]+)"/.exec(form)![1]!).searchParams.get('state')!;
      const back = (JSON.parse(/name="manifest" value="([^"]+)"/.exec(form)![1]!.replace(/&quot;/g, '"')) as { redirect_url: string }).redirect_url;
      const code = env!.fake.code(owner);
      secrets.push(state, code, env!.fake.appFor(owner).pem.split('\n')[1]!);
      expect((await fetch(`${back}?code=${code}&state=${state}`, { redirect: 'manual' })).status).toBe(302);
    };

    expect(await call('cloud.githubStatus')).toMatchObject({ ok: true, state: 'no-repos', repos: [], apps: [] });
    expect(await call('cloud.githubStatus', { repo: 'acme/site' })).toMatchObject({ state: 'needs-app', repos: [{ repo: 'acme/site', owner: 'acme', state: 'needs-app' }], next: expect.stringContaining('set_up_cloud_github') });
    expect(browser).toEqual([]); // status opens nothing

    // Two calls at once start one registration.
    const [first, twice] = await Promise.all([call('cloud.githubSetUp', { repo: 'acme/site' }), call('cloud.githubSetUp', { repo: 'acme/site' })]);
    await until(() => browser.length > 0, 5000, 'the browser');
    expect([first.opened, twice.opened].filter(Boolean)).toEqual(['create-app']);
    expect(await call('cloud.githubSetUp', { repo: 'acme/site' })).toMatchObject({ state: 'waiting-for-app' });
    // Another owner waits its turn: it does not cancel the page the person is on.
    expect(await call('cloud.githubSetUp', { repo: 'owner/repo' })).toMatchObject({ state: 'needs-app', next: expect.stringContaining('for acme is open') });
    expect(browser).toHaveLength(1);
    // A closed tab: the same page again.
    expect(await call('cloud.githubSetUp', { repo: 'acme/site', reopen: true })).toMatchObject({ opened: 'create-app' });
    expect(browser).toEqual([browser[0], browser[0]]);

    await press(browser[0]!, 'acme');
    const install = 'https://github.com/apps/sideboard-cloud-acme/installations/new';
    expect(await call('cloud.githubStatus', { repo: 'acme/site' })).toMatchObject({ state: 'needs-install', apps: [{ owner: 'acme' }], repos: [{ state: 'needs-install', installUrl: install }], note: expect.stringContaining('created for acme') });
    // GitHub's redirect already showed the install page, so it is not opened again unasked.
    expect((await call('cloud.githubSetUp', { repo: 'acme/site' })).opened).toBeUndefined();
    expect(browser).toHaveLength(2);
    expect(await call('cloud.githubSetUp', { repo: 'acme/site', reopen: true })).toMatchObject({ opened: 'install-app' });
    expect(browser.at(-1)).toBe(install);

    env.fake.installed.add('acme/site'); // the person presses Install
    expect(await call('cloud.githubStatus', { repo: 'acme/site' })).toMatchObject({ state: 'ready' });
    expect((await call('cloud.githubSetUp', { repo: 'acme/site' })).opened).toBeUndefined();

    // After a restart the host and GitHub alone say where things stand.
    github = tracker();
    await env.machine({ project: '/repo/b', repo: 'acme/site' });
    expect(await call('cloud.githubStatus')).toMatchObject({ state: 'ready', repos: [{ repo: 'acme/site', state: 'ready' }] });
    // Uninstalled later: seen without an agent having to fail first, and cleared the same way in Settings.
    env.fake.installed.delete('acme/site');
    expect(await call('cloud.githubStatus')).toMatchObject({ state: 'needs-install' });
    expect(await call('cloud.githubSetUp')).toMatchObject({ opened: 'install-app' });
    env.fake.installed.add('acme/site');
    expect(await github.read()).toMatchObject({ missing: [] });

    const said = JSON.stringify(answers);
    for (const secret of secrets) expect(said).not.toContain(secret);
  }, 60_000);
});
