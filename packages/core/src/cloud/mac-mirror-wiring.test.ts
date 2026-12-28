import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudClient } from './client/cloud-client.js';
import { MacCloudAgent } from './mac-agent.js';
import { macMirror, macMirrorSource, watchLeftChats } from './mac-mirror-wiring.js';
import { readMirrorSettings } from './mac-mirror-settings.js';
import { updateMacCloudState } from './mac-state.js';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

/** F12 as the desktop runs it: which projects the cloud reaches, the settings, and the pass the agent makes. */
describe('the Mac’s mirror wiring', { timeout: 30_000 }, () => {
  const made: string[] = [];
  let stack: CloudStack | undefined;
  let agent: MacCloudAgent | undefined;
  afterEach(async () => {
    agent?.stop();
    agent = undefined;
    await stack?.close();
    stack = undefined;
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirror-wiring-'));
    made.push(dir);
    return dir;
  };
  const repo = (origin: string | null) => {
    const dir = temp();
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', dir]);
    if (origin) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
    return dir;
  };

  const check = () => {};

  it('tells the mirror of a listed chat as soon as it is archived', async () => {
    const thread = (title: string) => {
      const made = createEmptyThread({ title, sourceType: 'branch', sourceRef: title, branchName: `thread/${title}`, worktreePath: temp(), repoPath: temp(), agent: 'claude' });
      writeThread(made);
      return made;
    };
    const listed = thread('listed');
    const unlisted = thread('unlisted');
    const left: string[] = [];
    const unwatch = watchLeftChats({ lists: (id) => id === listed.id, left: (id) => void left.push(id) });
    try {
      await new Promise((r) => setTimeout(r, 500));
      updateThread(listed.id, { title: 'renamed' });
      updateThread(unlisted.id, { status: 'archived' });
      await new Promise((r) => setTimeout(r, 500));
      expect(left).toEqual([]);
      updateThread(listed.id, { status: 'archived' });
      await until(() => left.length > 0, 10_000, 'archive seen');
      expect(left[0]).toBe(listed.id);
    } finally {
      unwatch();
    }
  });

  it('counts a project reachable only when the host’s GitHub App is installed on its origin', async () => {
    const yes = repo('https://github.com/Owner/Yes.git');
    const no = repo('https://github.com/owner/no.git');
    const elsewhere = repo('https://gitlab.com/owner/yes.git');
    let view = { apps: [], missing: [{ repo: 'owner/no', owner: 'owner', reason: 'not-installed' }], checked: ['owner/yes'] as string[] };
    const request = vi.fn(async () => ({ type: 'status', github: view }));
    const client = () => ({ role: 'owner', request }) as unknown as CloudClient;
    const dir = temp();
    const source = macMirrorSource(client, () => dir);
    expect([...(await source.reachable([yes, no, elsewhere], check))]).toEqual([yes]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({ type: 'status', githubCheck: ['owner/yes', 'owner/no'] }, ['status'], 30_000);
    // Asked again only after a while.
    await source.reachable([yes, no], check);
    expect(request).toHaveBeenCalledTimes(1);

    // After a restart with GitHub unreachable (nothing confirmed, nothing missing), what was confirmed stands.
    view = { apps: [], missing: [], checked: [] };
    expect([...(await macMirrorSource(client, () => dir).reachable([yes, no], check))]).toEqual([yes]);
    // Uninstalled is said, and then it goes.
    view = { apps: [], missing: [{ repo: 'owner/yes', owner: 'owner', reason: 'not-installed' }], checked: [] };
    expect([...(await macMirrorSource(client, () => dir).reachable([yes], check))]).toEqual([]);
    // For the card: what could be copied, and what the host said it reaches.
    expect(await source.reach(yes)).toEqual({ github: true, reached: true });
    expect(await source.reach(no)).toEqual({ github: true, reached: false });
    expect(await source.reach(elsewhere)).toEqual({ github: false, reached: false });
  });

  it('asks the host about no project once the person chose otherwise', async () => {
    const request = vi.fn();
    const source = macMirrorSource(() => ({ role: 'owner', request }) as unknown as CloudClient, temp);
    await expect(
      source.reachable([repo('https://github.com/owner/yes.git')], () => {
        throw new Error('changed');
      }),
    ).rejects.toThrow('changed');
    expect(request).not.toHaveBeenCalled();
  });

  it('shows a deployed host before approval, where a project can be kept back', async () => {
    const dir = temp();
    const mirror = macMirror(() => null, () => dir);
    updateMacCloudState((s) => ({ ...s, relay: { deviceId: 'd1', relayUrl: 'ws://relay', origin: 'https://relay' } }), dir);
    mirror.change({ keep: { path: '/repos/secret', kept: true } });
    mirror.change({ start: true });
    expect(await mirror.view()).toMatchObject({ approved: false, on: false, stopping: false });
    expect(readMirrorSettings(dir)).toEqual({ v: 1, keep: ['/repos/secret'] });
  });

  it('shows nothing without an approved host, and keeps the person’s choices', async () => {
    const dir = temp();
    const mirror = macMirror(() => null, () => dir);
    expect(await mirror.view()).toBeNull();
    mirror.change({ start: true });
    updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'e1', relayAckAt: 1 } }), dir);
    expect(await mirror.view()).toMatchObject({ on: false, stopping: false, chats: 0 });
    mirror.change({ start: true });
    expect(await mirror.view()).toMatchObject({ on: true });
    mirror.change({ stop: true });
    expect(await mirror.view()).toMatchObject({ on: false, stopping: true });
    updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'another-host', relayAckAt: 2 } }), dir);
    expect(await mirror.view()).toMatchObject({ on: false, stopping: false });
  });

  it('starts copying when the person approves the host, with no restart and no second step', async () => {
    const dir = temp();
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState(
      (state) => ({ ...state, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }),
      dir,
    );
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir, rowsPollMs: 50 });
    const pass = vi.spyOn(agent.mirror, 'pass');
    await agent.start();
    expect(pass).not.toHaveBeenCalled();
    expect(await agent.mirror.view()).toMatchObject({ approved: false, on: false });
    await agent.approve([]);
    expect(await agent.mirror.view()).toMatchObject({ approved: true, on: true });
    // The sheet said so: no notice after it.
    expect(agent.status().copyingNotice).toBe(false);
    await until(() => pass.mock.calls.length > 0, 5000, 'a mirror pass');
    // The host took the list: a pass reached it.
    await vi.waitFor(async () => expect((await agent!.mirror.view())?.syncedAt).toBeTruthy(), { timeout: 10_000 });
    agent.mirror.change({ stop: true });
    expect(await agent.mirror.view()).toMatchObject({ on: false });
  });
});
