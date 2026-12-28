import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import { COPYING_OFF, MacMirror } from './mac-mirror.js';
import { macMirror } from './mac-mirror-wiring.js';
import { readMirrorSettings, startMirroring, stopMirroring, copyingUndecided, setKeptOnThisMac, startFromAgent } from './mac-mirror-settings.js';
import { updateMacCloudState } from './mac-state.js';

/**
 * F11 moves only what is copied (docs/system/self-hosted-cloud.md §25.7). On
 * the first lid-close test (2026-12-27) the host was approved and copying was
 * never started, so nothing was armed, and nothing said so.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mirror-copying-'));
  dirs.push(dir);
  return dir;
};

const chat = (id: string, repoPath: string, extra: Partial<Thread> = {}): Thread =>
  ({ id, agent: 'claude', title: id, status: 'running', repoPath, worktreePath: `${repoPath}-${id}`, branchName: id, createdAt: '2026-12-27T10:00:00.000Z', updatedAt: '2026-12-27T10:00:00.000Z', messages: [], ...extra }) as Thread;

function setup(threads: Thread[], reached: string[], frames: string[] = []) {
  const dir = temp();
  const sent: string[] = [];
  const mirror = new MacMirror({
    dir: () => dir,
    host: () => 'host-1',
    send: async (command) => {
      sent.push(command.cmd);
      frames.push(JSON.stringify(command));
      return { messages: [], fieldsHash: '' };
    },
    source: { threads: () => threads, projectName: (p) => p, reachable: async (repos) => new Set(repos.filter((r) => reached.includes(r))), configHome: () => dir },
  });
  return { dir, mirror, sent };
}

describe('a running chat the cloud has no copy of', () => {
  it('is nothing the cloud could continue until copying starts, and says why', async () => {
    const repo = join(temp(), 'app');
    mkdirSync(repo, { recursive: true });
    const threads = [chat('a', repo), chat('idle', repo, { status: 'idle' })];
    const t = setup(threads, [repo]);
    await t.mirror.pass();
    expect(t.mirror.workspaces()).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(t.mirror.notCopied()).toEqual([{ path: `${repo}-a`, why: COPYING_OFF }]);

    startMirroring(t.dir, 'host-1');
    await t.mirror.pass();
    expect(t.mirror.workspaces()!.map((w) => w.path).sort()).toEqual([`${repo}-a`, `${repo}-idle`]);
    expect(t.mirror.notCopied()).toEqual([]);
  });

  it('says when its project is kept here, or the GitHub App does not reach it', async () => {
    const root = temp();
    const [kept, unreached] = [join(root, 'kept'), join(root, 'unreached')];
    const t = setup([chat('a', kept), chat('b', unreached)], [kept]);
    startMirroring(t.dir, 'host-1');
    setKeptOnThisMac(t.dir, kept, true);
    await t.mirror.pass();
    expect(t.mirror.notCopied()).toEqual([
      { path: `${kept}-a`, why: 'its project is kept on this Mac' },
      { path: `${unreached}-b`, why: 'your cloud host’s GitHub App does not reach its repository' },
    ]);
  });

  it('is asked about until the person says yes or no, and again only for another host', async () => {
    const dir = temp();
    const mirror = macMirror(() => null, () => dir);
    expect(mirror.ask()).toBe(false);
    updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'host-1', relayAckAt: 1 } }), dir);
    expect(mirror.ask()).toBe(true);
    mirror.change({ stop: true }); // Not now
    expect(mirror.ask()).toBe(false);
    expect(await mirror.view()).toMatchObject({ on: false, stopping: false });
    mirror.change({ start: true });
    expect(mirror.ask()).toBe(false);
    expect(readMirrorSettings(dir).declined).toBeUndefined();
    expect(copyingUndecided(dir, 'host-2')).toBe(true);
  });

  it('is not asked about again after the person stops copying', async () => {
    const t = setup([], []);
    startMirroring(t.dir, 'host-1');
    stopMirroring(t.dir);
    await t.mirror.pass();
    expect(t.sent).toEqual(['directory']);
    expect(readMirrorSettings(t.dir).toldAt).toBeUndefined();
    expect(copyingUndecided(t.dir, 'host-1')).toBe(false);
  });
});

describe('copying an agent turned on, on the person’s card', () => {
  const approved = () => {
    const dir = temp();
    updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'host-1', relayAckAt: 1 } }), dir);
    return { dir, mirror: macMirror(() => null, () => dir) };
  };

  it('tells the person once, until they have seen it', async () => {
    const { dir, mirror } = approved();
    startFromAgent(dir, 'host-1');
    expect(await mirror.view()).toMatchObject({ on: true });
    expect(mirror.ask()).toBe(false);
    expect(mirror.notice()).toBe(true);
    expect(mirror.claimNotice()).toBe(true);
    expect(mirror.claimNotice()).toBe(false);
    mirror.change({ noticed: true });
    expect(mirror.notice()).toBe(false);
    expect(await mirror.view()).toMatchObject({ on: true });
  });

  it('says nothing for the person’s own button, or once copying stopped', () => {
    const { dir, mirror } = approved();
    mirror.change({ start: true });
    expect(mirror.notice()).toBe(false);
    startFromAgent(dir, 'host-1');
    stopMirroring(dir);
    expect(mirror.notice()).toBe(false);
    expect(mirror.claimNotice()).toBe(false);
  });

  it('never sends a project kept on this Mac, not even its name', async () => {
    const root = temp();
    const [kept, open] = [join(root, 'kept-project'), join(root, 'open-project')];
    const frames: string[] = [];
    const t = setup([chat('a', kept), chat('b', open)], [kept, open], frames);
    setKeptOnThisMac(t.dir, kept, true);
    startFromAgent(t.dir, 'host-1');
    await t.mirror.pass();
    expect(frames.join()).toContain('open-project');
    expect(frames.join()).not.toContain('kept-project');
  });
});

