import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectDirName } from '../mirror/session-files.js';
import { appendMessage, listThreads, updateThread } from '../store/thread-store.js';
import { createThread } from '../threads/create.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { hostTakeover } from './host/host-takeover.js';
import { allowIdleCopies } from './mac-mirror-settings.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { mirrorMac, userMessage } from './testing/mirror-mac.js';
import { startPool } from './testing/pool-stack.js';

/**
 * There is one kind of workspace: New workspace makes it on the Mac, and the
 * mirror is what lets the cloud carry it (docs/system/self-hosted-cloud.md
 * §26.5). This starts from the Mac's real create, not a hand-made chat.
 */

vi.mock('../detect/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../detect/detect.js')>()),
  requireAgent: vi.fn(async () => ({ kind: 'claude', installed: true, authenticated: true })),
}));

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const APPLY = [process.execPath, '--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, fileURLToPath(new URL('./testing/handoff-apply-main.ts', import.meta.url))];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('a workspace made by New workspace on the Mac', { timeout: 120_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
  });

  it('is listed in the cloud at once, and continued there when a turn is running', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mac-new-workspace-')));
    closers.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    // This Mac's own store and workspaces folder.
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(root, 'app-data'));

    const hub = join(root, 'hub', 'owner', 'repo.git');
    mkdirSync(hub, { recursive: true });
    git(hub, 'init', '-q', '--bare', '-b', 'main');

    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const env = mirrorMac(() => mac, { repoSlug: () => 'owner/repo', stored: () => listThreads() });
    closers.push(() => env.close(), () => mac.close());

    const repo = env.project('app');
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'kept.txt'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    git(repo, 'remote', 'add', 'origin', hub);
    git(repo, 'push', '-q', 'origin', 'main');

    const made = await createThread({ sourceType: 'branch', sourceRef: 'default', repoPath: repo, agent: 'claude' });
    const checkout = made.worktreePath;
    expect(realpathSync(checkout)).not.toBe(realpathSync(repo));
    // Its branch is new: GitHub has never heard of it.
    expect(git(hub, 'branch', '--list', made.branchName)).toBe('');

    const pool = await startPool(stack, { gitBase: `file://${join(root, 'hub')}/`, handoffArgv: APPLY });
    closers.push(() => pool.close());
    const takeover = hostTakeover(stack.host);
    const mirrored = () => mirrorState(stack!.host).mirror;

    await env.pass();
    const [listed] = mirrored().directory().workspaces;
    expect(listed).toMatchObject({ repo: 'owner/repo', branch: made.branchName });
    expect(listed!.chats.map((c) => c.chatId)).toEqual([made.id]);
    // Idle, and copying is on without a yes to idle workspaces: none of its changes go.
    writeFileSync(join(checkout, 'draft.txt'), 'not committed, nothing running\n');
    appendMessage(made.id, userMessage('a note to myself'));
    await env.pass();
    expect(mirrored().filesSet(listed!.id)).toBeNull();
    expect(env.sent.filter((c) => c.cmd === 'files')).toEqual([]);

    // The yes: they go with nothing running, so a message could start it in the cloud.
    allowIdleCopies(env.settingsDir, 'host-1', true);
    await env.pass();
    expect(mirrored().filesSet(listed!.id)).toMatchObject({ header: expect.anything() });

    // A turn starts in it, edits a file and keeps a session.
    writeFileSync(join(checkout, 'new.txt'), 'from the turn\n');
    appendMessage(made.id, userMessage('fix the thing'));
    updateThread(made.id, { status: 'running', sessionId: SESSION });
    const sessionDir = join(env.dir, 'claude', 'projects', claudeProjectDirName(realpathSync(checkout)));
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, `${SESSION}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: SESSION, message: { role: 'user', content: 'fix the thing' } })}\n`);

    await env.pass();
    expect(takeover.blocker(listed!.id, [made.id], 0)).toBeNull();
    await takeover.take(listed!.id, { epoch: 2, leader: 'cloud', armed: false, running: [made.id] }, { made: () => {}, sent: () => {} });
    const [row] = stack.host.machines.all();
    expect(row).toMatchObject({ repo: 'owner/repo', branch: made.branchName, takenOver: true });
    const cloud = join(pool.volumeFor(row!.workspaceId)!, 'checkout');
    expect(git(cloud, 'branch', '--show-current')).toBe(made.branchName);
    expect(readFileSync(join(cloud, 'new.txt'), 'utf8')).toBe('from the turn\n');
    expect(readFileSync(join(cloud, 'draft.txt'), 'utf8')).toBe('not committed, nothing running\n');
  });
});
