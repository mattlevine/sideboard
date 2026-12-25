import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveGithubRepoSlug } from '../git/worktree.js';
import { asPerson } from '../store/person-send.js';
import { isGlobalRepoPath } from '../store/global-workspace.js';
import { getDefaultAgent } from '../store/thread-option-defaults.js';
import { listThreads } from '../store/thread-store.js';
import { isRemovedWorkspace, listWorkspaces } from '../store/workspaces.js';
import type { Thread } from '../types/thread.js';
import type { CloudClient } from './client/cloud-client.js';
import { workspaceOp } from './client/client-flows.js';
import { noteBranch, noteText, type CloudNote } from './mac-note-wire.js';
import type { CloudRow } from './workspace-rows.js';

/**
 * What the owner Mac does for a cloud workspace's repo
 * (docs/system/self-hosted-cloud.md §25.3, §25.9, C5): run a note its agent
 * left, when the person taps Run and at no other time, and ask for its setup
 * again. Which notes were run or dismissed is kept here (`notes.json`), so one
 * never runs twice.
 */

type Ledger = Record<string, { state: 'run' | 'dismissed'; at: number }>;
type Result = { ok: boolean; message: string };

const file = (dir: string) => join(dir, 'notes.json');
const keyOf = (workspaceId: string, noteId: string) => `${workspaceId}/${noteId}`;

function load(dir: string): Ledger {
  try {
    return JSON.parse(readFileSync(file(dir), 'utf8')) as Ledger;
  } catch {
    return {};
  }
}

/** A row's notes still waiting for the person, oldest first. */
export function openNotes(dir: string, row: CloudRow): CloudNote[] {
  const done = load(dir);
  return Object.values(row.notes ?? {})
    .filter((n) => !done[keyOf(row.workspaceId, n.noteId)])
    .sort((a, b) => a.at - b.at);
}

/** What the Mac's agent is sent. The note is quoted: it is the cloud agent's words, which the person read. */
export function noteMessage(note: CloudNote, title: string): string {
  return [
    `[Sideboard: your cloud agent left this note for the Mac from “${noteText(title) || 'a cloud workspace'}”, and you tapped Run.]`,
    '',
    `> ${note.text}`,
    '',
    `Its work is on branch \`${note.branch}\`${note.sha ? ` at commit ${note.sha}` : ''}. Bring that into this checkout first (fetch it from origin; keep any work already here), then do what the note says, using the repo's run scripts.`,
  ].join('\n');
}

export type NoteTarget = { repo: string; branch: string; title: string; message: string };

/** The newest open chat on that repo and branch; with none, a new workspace from the branch. */
export async function runOnThisMac(
  target: NoteTarget,
  deps: { send(thread: Thread, message: string): Promise<void>; create(repoPath: string, target: NoteTarget): Promise<void> },
): Promise<Result> {
  const repo = target.repo.toLowerCase();
  const isRepo = async (path: string) => (await resolveGithubRepoSlug(path).catch(() => null))?.toLowerCase() === repo;
  const onBranch = listThreads()
    .filter((t) => t.status !== 'archived' && t.branchName === target.branch && t.worktreePath && !isGlobalRepoPath(t.repoPath) && !isRemovedWorkspace(t.repoPath))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const thread of onBranch) {
    if (!(await isRepo(thread.repoPath))) continue;
    await deps.send(thread, target.message);
    return { ok: true, message: `Sent to “${thread.title}”.` };
  }
  for (const project of listWorkspaces()) {
    if (isGlobalRepoPath(project.path) || !(await isRepo(project.path))) continue;
    await deps.create(project.path, target);
    return { ok: true, message: `Started a workspace from ${target.branch}.` };
  }
  return { ok: false, message: `No project on this Mac is ${target.repo}. Add it, then tap Run.` };
}

const defaults = {
  send: async (thread: Thread, message: string) => {
    const { getOrchestrator } = await import('../orchestrator/orchestrator.js');
    // The person's tap: it does not wait for a turn slot. Not `recordPersonSend`: these are not their words.
    await asPerson(() => getOrchestrator().send(thread.id, message, { followUp: 'queue', attachments: [] }));
  },
  create: async (repoPath: string, target: NoteTarget) => {
    const { getOrchestrator } = await import('../orchestrator/orchestrator.js');
    await asPerson(() => getOrchestrator().createThread({ sourceType: 'branch', sourceRef: target.branch, repoPath, agent: getDefaultAgent(), title: target.title || undefined, prompt: target.message, reuseExisting: false }));
  },
};

export class MacCloudRepo {
  private readonly busy = new Set<string>();

  constructor(
    private readonly opts: {
      dir: () => string;
      client: () => CloudClient | null;
      changed?: (() => void) | undefined;
      run?: (target: NoteTarget) => Promise<Result>;
    },
  ) {}

  private row(workspaceId: string): CloudRow | undefined {
    return this.opts.client()?.state.rows?.[workspaceId];
  }

  private settle(key: string, state: 'run' | 'dismissed'): void {
    const dir = this.opts.dir();
    const ledger = load(dir);
    // Kept as long as a row can hold the note: the newest few per workspace.
    const kept = Object.entries({ ...ledger, [key]: { state, at: Date.now() } }).sort((a, b) => b[1].at - a[1].at).slice(0, 2000);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${file(dir)}.tmp`, JSON.stringify(Object.fromEntries(kept)), { mode: 0o600 });
    renameSync(`${file(dir)}.tmp`, file(dir));
    this.opts.changed?.();
  }

  /** The person's Run or Dismiss on a note. */
  async decideNote(workspaceId: string, noteId: string, run: boolean): Promise<Result> {
    const row = this.row(workspaceId);
    const note = row?.notes?.[noteId];
    const key = keyOf(workspaceId, noteId);
    if (!row || !note || load(this.opts.dir())[key] || this.busy.has(key)) return { ok: false, message: 'That note is no longer waiting.' };
    if (!run) {
      this.settle(key, 'dismissed');
      return { ok: true, message: 'Dismissed.' };
    }
    const branch = noteBranch(note.branch);
    if (!row.repo || !branch) return { ok: false, message: 'Sideboard does not know which branch this note is about.' };
    this.busy.add(key);
    try {
      const target: NoteTarget = { repo: row.repo, branch, title: row.title, message: noteMessage(note, row.title) };
      const result = await (this.opts.run ?? ((t) => runOnThisMac(t, defaults)))(target);
      if (result.ok) this.settle(key, 'run');
      return result;
    } catch (err) {
      return { ok: false, message: `Not started: ${err instanceof Error ? err.message : 'the Mac could not start it'}. The note is still here.` };
    } finally {
      this.busy.delete(key);
    }
  }

  /** Run setup again, by hand (§25.4). Wakes the workspace's machine. */
  async runSetup(workspaceId: string): Promise<Result> {
    const client = this.opts.client();
    if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
    try {
      const done = await workspaceOp(client, workspaceId, 'setup', {});
      if (done.view === 'applied') return { ok: true, message: 'Setup is running again.' };
      return { ok: false, message: done.view === 'queued' ? 'The workspace is out of reach; setup will run when it answers.' : (done.reason ?? done.view) };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Not started.' };
    }
  }
}
