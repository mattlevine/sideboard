import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeProjectDirName } from '../mirror/session-files.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { CONTINUE_PROMPT, hostTakeover } from './host/host-takeover.js';
import type { LeadRecord } from './host/host-lead.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';
import { startPool } from './testing/pool-stack.js';

/**
 * F11, a takeover end to end (docs/system/self-hosted-cloud.md §25.3): the
 * Mac's mirror uploads a workspace with a running turn, and the cloud host
 * makes a workspace on it that has the files and session, and goes on. Real
 * git, relay, host and workspace host; a fake Fly; a stand-in agent.
 */

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const APPLY = [process.execPath, '--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, fileURLToPath(new URL('./testing/handoff-apply-main.ts', import.meta.url))];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('F11: a takeover', { timeout: 120_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
  });

  async function setup() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'lead-takeover-')));
    closers.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    // GitHub: a bare repo with one commit on main.
    const hub = join(root, 'hub', 'owner', 'repo.git');
    mkdirSync(hub, { recursive: true });
    git(hub, 'init', '-q', '--bare', '-b', 'main');

    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const env = mirrorMac(() => mac, { repoSlug: () => 'owner/repo' });
    closers.push(() => env.close(), () => mac.close());

    const repo = env.project('app');
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'kept.txt'), 'one\n');
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    git(repo, 'remote', 'add', 'origin', hub);
    git(repo, 'push', '-q', 'origin', 'main');

    // The workspace: its own checkout, a commit GitHub lacks, a staged file and an edit.
    const checkout = join(env.dir, 'worktrees', 'feature');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', checkout);
    writeFileSync(join(checkout, 'committed.txt'), 'not pushed\n');
    git(checkout, 'add', 'committed.txt');
    git(checkout, 'commit', '-q', '-m', 'unpushed');
    writeFileSync(join(checkout, 'staged.txt'), 'staged\n');
    git(checkout, 'add', 'staged.txt');
    writeFileSync(join(checkout, 'kept.txt'), 'one\ntwo\n');
    writeFileSync(join(checkout, 'new.txt'), 'untracked\n');
    writeFileSync(join(checkout, '.env'), 'LOCAL_URL=http://example.test\n');

    const chat = env.chat(repo, { title: 'Fix it', worktreePath: checkout, branchName: 'feature', status: 'running', sessionId: SESSION });
    env.say(chat, userMessage('fix the thing'), agentMessage('Working on it.'));
    const sessionDir = join(env.dir, 'claude', 'projects', claudeProjectDirName(realpathSync(checkout)));
    mkdirSync(sessionDir, { recursive: true });
    const session = `${JSON.stringify({ type: 'user', sessionId: SESSION, message: { role: 'user', content: 'fix the thing' } })}\n`;
    writeFileSync(join(sessionDir, `${SESSION}.jsonl`), session);

    const pool = await startPool(stack, { gitBase: `file://${join(root, 'hub')}/`, handoffArgv: APPLY });
    closers.push(() => pool.close());
    const takeover = hostTakeover(stack.host);
    const workspaceId = () => mirrorState(stack.host).mirror.directory().workspaces[0]!.id;
    const record = (): LeadRecord => ({ epoch: 2, leader: 'cloud', armed: false, running: [chat.id] });
    return { mac, env, repo, checkout, chat, session, pool, takeover, workspaceId, record };
  }

  it('gives a new cloud workspace the unpushed commit, the files and the session, and goes on once', async () => {
    const t = await setup();
    await t.env.pass();
    expect(t.env.mirror.status().error).toBeNull();
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id])).toBeNull();

    await t.takeover.take(t.workspaceId(), t.record());
    const [row] = stack.host.machines.all();
    expect(row).toMatchObject({ repo: 'owner/repo', branch: 'feature', takenOver: true, harness: 'claude' });

    const volume = t.pool.volumeFor(row!.workspaceId)!;
    const cloud = join(volume, 'checkout');
    expect(git(cloud, 'branch', '--show-current')).toBe('feature');
    expect(git(cloud, 'rev-parse', 'HEAD')).toBe(git(t.checkout, 'rev-parse', 'HEAD'));
    expect(git(cloud, 'status', '--porcelain')).toBe(git(t.checkout, 'status', '--porcelain'));
    expect(readFileSync(join(cloud, 'kept.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(readFileSync(join(cloud, 'new.txt'), 'utf8')).toBe('untracked\n');
    const sessions = join(volume, '.claude', 'projects', claudeProjectDirName(realpathSync(cloud)));
    expect(readFileSync(join(sessions, `${SESSION}.jsonl`), 'utf8')).toBe(t.session);

    const host = t.pool.hostFor(row!.workspaceId)!;
    await until(() => host.store.chat(t.chat.id)?.turns.some((turn) => turn.state === 'done') === true, 20_000, 'the cloud turn');
    const said = () => stack.host.machines.all().length === 1 && host.store.messages(t.chat.id).filter((m) => m.role === 'user').map((m) => m.text);
    expect(said()).toEqual(['fix the thing', CONTINUE_PROMPT]);
    // The workspace's env files came with its launch: a linked worktree's, which is what most workspaces are.
    expect(readFileSync(join(cloud, '.env'), 'utf8')).toBe('LOCAL_URL=http://example.test\n');

    // Again, as after a lost answer or a restart of the cloud host: nothing is repeated.
    writeFileSync(join(cloud, 'kept.txt'), 'the cloud’s own work\n');
    await t.takeover.take(t.workspaceId(), t.record());
    expect(said()).toEqual(['fix the thing', CONTINUE_PROMPT]);
    expect(readFileSync(join(cloud, 'kept.txt'), 'utf8')).toBe('the cloud’s own work\n');
  });

  it('does not copy, and does not take over, a change that adds a token', async () => {
    const t = await setup();
    const token = `ghp_${'c4n4ry'.repeat(6)}`;
    writeFileSync(join(t.checkout, 'notes.txt'), `the token is ${token}\n`);
    await t.env.pass();
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id])).toBe('a changed file holds a GitHub, Fly or Sprites token');
    expect(mirrorState(stack.host).mirror.filesSet(t.workspaceId())).toBeNull();
    expect(JSON.stringify(t.env.sent)).not.toContain(token);
    expect(existsSync(join(t.checkout, 'notes.txt'))).toBe(true);
  });
});
