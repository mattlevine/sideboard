import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claimOf, readyForAsk } from './lead/eligibility.js';
import { allowIdleCopies } from './mac-mirror-settings.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';

/** When an idle workspace is said to be ready for a message (docs/system/self-hosted-cloud.md §25.3). */

describe('an idle workspace while the upload budget is spent', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
  });

  it('is not ready until its chat and session, as they are now, are on the host, however fresh its files', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const env = mirrorMac(() => mac, { passBytes: 20_000 });
    closers.push(() => env.close(), () => mac.close());
    allowIdleCopies(env.settingsDir, 'host-1', true);

    const repo = env.project('app');
    const chat = (title: string, sessionId: string) => {
      const made = env.chat(repo, { title, sessionId });
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: made.worktreePath });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(made.worktreePath, 'a.txt'), 'one\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'first');
      env.say(made, userMessage('go'), agentMessage('Done.'));
      return made;
    };
    const lines = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'user', i, text: 'x'.repeat(1000) }));
    // Sent first, and big enough to use a whole pass up.
    const big = chat('big', '0f8fad5b-d9cb-469f-a165-70867728950e');
    env.writeSession(big, lines(1));
    const target = chat('target', '1f8fad5b-d9cb-469f-a165-70867728950e');
    env.writeSession(target, lines(1));

    const workspace = () => env.mirror.workspaces()!.find((w) => w.path === target.worktreePath)!;
    const claim = () => claimOf(workspace(), env.threads, { ownTurn: () => true, usedMacOnly: () => false, localModel: false });
    const ready = () => readyForAsk(claim(), env.mirror.idleCopyAt(workspace().id, claim().chats));
    for (let i = 0; i < 3; i++) await env.pass();
    expect(ready()).toEqual({ ready: true });

    env.writeSession(big, lines(100));
    target.planMode = true;
    env.touch(target);
    await env.pass();
    // Its files went, after the change; the chat saying Plan mode is on did not.
    expect(env.mirror.filesAt(workspace().id)).toBeGreaterThanOrEqual(claim().quietSince!);
    expect(ready()).toEqual({});

    for (let i = 0; i < 3; i++) await env.pass();
    expect(ready()).toEqual({ ready: true });
  });
});
