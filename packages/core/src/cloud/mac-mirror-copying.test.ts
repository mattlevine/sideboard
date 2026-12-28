import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import { COPYING_OFF, MacMirror } from './mac-mirror.js';
import { macMirror } from './mac-mirror-wiring.js';
import { copyingOn, copyingUndecided, noteProjectsSent, readMirrorSettings, setKeptOnThisMac, startByUpdate, startMirroring, startOnApproval, stopMirroring, writeMirrorSettings } from './mac-mirror-settings.js';
import { updateMacCloudState } from './mac-state.js';

/**
 * F11 moves only what is copied (docs/system/self-hosted-cloud.md §25.7). On
 * the first lid-close test (2026-12-27) the host was approved and copying was
 * never started, so nothing was armed, and nothing said so. Approving the host
 * now starts it.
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
  it('is nothing the cloud could continue while copying is off, and says why', async () => {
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

  it('is not started again after the person stops copying', async () => {
    const t = setup([], []);
    startMirroring(t.dir, 'host-1');
    stopMirroring(t.dir);
    await t.mirror.pass();
    expect(t.sent).toEqual(['directory']);
    expect(readMirrorSettings(t.dir).toldAt).toBeUndefined();
    expect(copyingUndecided(t.dir, 'host-1')).toBe(false);
  });
});

describe('approving the host, or updating after it was approved (T14, 2026-12-27)', () => {
  const approve = (dir: string, host = 'host-1') => updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: host, relayAckAt: 1 } }), dir);
  const mac = () => {
    const dir = temp();
    return { dir, mirror: macMirror(() => null, () => dir) };
  };

  it('starts copying on approval, with no notice', async () => {
    const { dir, mirror } = mac();
    approve(dir);
    mirror.approved();
    expect(await mirror.view()).toMatchObject({ on: true });
    expect(mirror.notice()).toBe(false);
  });

  it('starts a host never answered, and says so once until seen', async () => {
    const { dir, mirror } = mac();
    approve(dir);
    void mirror.pass();
    mirror.stop();
    expect(await mirror.view()).toMatchObject({ on: true });
    expect(mirror.notice()).toBe(true);
    expect(mirror.claimNotice()).toBe(true);
    expect(mirror.claimNotice()).toBe(false);
    mirror.change({ noticed: true });
    expect(mirror.notice()).toBe(false);
    expect(await mirror.view()).toMatchObject({ on: true });
  });

  it('leaves off a host the person said Not now to', async () => {
    const { dir, mirror } = mac();
    approve(dir);
    mirror.change({ stop: true }); // what Not now saved
    expect(startByUpdate(dir, 'host-1')).toBe(false);
    expect(await mirror.view()).toMatchObject({ on: false, stopping: false });
    expect(mirror.notice()).toBe(false);
  });

  it('leaves off copying an older version stopped, which kept no record but the projects sent', () => {
    const dir = temp();
    noteProjectsSent(dir, ['/repos/app']);
    writeMirrorSettings(dir, { v: 1, keep: [] });
    expect(startByUpdate(dir, 'host-1')).toBe(false);
    expect(copyingOn(dir, 'host-1')).toBe(false);
  });

  it('keeps a Stop an older version had not finished', async () => {
    const t = setup([], []);
    writeMirrorSettings(t.dir, { v: 1, toldAt: 1, host: 'host-1', off: true, keep: [] });
    await t.mirror.pass();
    expect(startByUpdate(t.dir, 'host-1')).toBe(false);
  });

  it('starts nothing by itself over a choices file it cannot read', () => {
    const dir = temp();
    writeFileSync(join(dir, 'mirror.json'), '{ not json');
    startOnApproval(dir, 'host-1');
    expect(startByUpdate(dir, 'host-1')).toBe(false);
    expect(copyingOn(dir, 'host-1')).toBe(false);
  });

  it('never sends a project kept on this Mac, not even its name', async () => {
    const root = temp();
    const [kept, open] = [join(root, 'kept-project'), join(root, 'open-project')];
    const frames: string[] = [];
    const t = setup([chat('a', kept), chat('b', open)], [kept, open], frames);
    setKeptOnThisMac(t.dir, kept, true);
    startOnApproval(t.dir, 'host-1');
    await t.mirror.pass();
    expect(frames.join()).toContain('open-project');
    expect(frames.join()).not.toContain('kept-project');
  });
});
