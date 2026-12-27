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
