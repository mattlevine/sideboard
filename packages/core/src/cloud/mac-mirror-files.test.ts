import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MacMirrorFiles } from './mac-mirror-files.js';
import type { MirrorCommand } from './mirror-wire.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const WS = 'b'.repeat(32);

describe('F11: what the Mac knows the cloud holds of a checkout', () => {
  it('keeps it through a reconnect, so the workspace stays armed, and drops it when the mirror goes off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirror-files-'));
    dirs.push(dir);
    const checkout = join(dir, 'checkout');
    mkdirSync(checkout);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: checkout });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(checkout, 'a.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    writeFileSync(join(checkout, 'a.txt'), 'two\n');

    const sent: MirrorCommand[] = [];
    const files = new MacMirrorFiles(() => join(dir, 'store'));
    const send = async (command: MirrorCommand) => void sent.push(command);
    expect(await files.send([{ workspaceId: WS, checkout }], send, () => false)).toBeNull();
    const at = files.at(WS);
    expect(at).not.toBeNull();
    expect(sent).toHaveLength(1);

    // A new session: everything is said again, and what the host held is still known meanwhile.
    files.reset();
    expect(files.at(WS)).toBe(at);
    await files.send([{ workspaceId: WS, checkout }], send, () => false);
    expect(sent).toHaveLength(2);
    expect(files.at(WS)).toBeGreaterThanOrEqual(at!);

    files.forget();
    expect(files.at(WS)).toBeNull();
  }, 30_000);
});

describe('what the Mac copies of idle workspaces', () => {
  it('takes a few each pass, looks again only after a change, and leaves alone what the cloud may lead', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirror-files-'));
    dirs.push(dir);
    const targets = [1, 2, 3, 4, 5].map((n) => {
      const checkout = join(dir, `checkout-${n}`);
      mkdirSync(checkout);
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: checkout });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(checkout, 'a.txt'), 'one\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'first');
      return { workspaceId: String(n).repeat(32), checkout, idle: 'as-it-is', ...(n === 5 ? { hold: true as const } : {}) };
    });
    const sent: MirrorCommand[] = [];
    const files = new MacMirrorFiles(() => join(dir, 'store'));
    const pass = async (list = targets) => {
      const before = sent.length;
      expect(await files.send(list, async (command) => void sent.push(command), () => false)).toBeNull();
      return sent.slice(before).map((c) => (c.cmd === 'files' ? c.workspaceId[0] : c.cmd));
    };
    expect(await pass()).toEqual(['1', '2', '3']);
    expect(await pass()).toEqual(['4']);
    expect(await pass()).toEqual([]);
    expect(files.at(targets[4]!.workspaceId)).toBeNull();

    writeFileSync(join(targets[0]!.checkout, 'a.txt'), 'two\n');
    expect(await pass()).toEqual([]);
    expect(await pass([{ ...targets[0]!, idle: 'a chat there changed' }, ...targets.slice(1)])).toEqual(['1']);

    // The project folder itself has no copy, and the host is told why.
    const main = { workspaceId: '6'.repeat(32), checkout: null, idle: 'as-it-is' };
    expect(await pass([...targets, main])).toEqual(['6']);
    expect(sent.at(-1)).toMatchObject({ cmd: 'files', files: null, why: expect.stringContaining('project folder') });
  }, 60_000);
});
