import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudClient } from './client/cloud-client.js';
import { workspaceOp } from './client/client-flows.js';
import { defaultNoteHost, planNote, runNotePlan, type NoteAction, type NoteHost, type NotePlan } from './mac-note-run.js';
import type { CloudNote, NotePreview } from './mac-note-wire.js';
import type { CloudRow } from './workspace-rows.js';

/**
 * What the owner Mac does for a cloud workspace's repo
 * (docs/system/self-hosted-cloud.md §25.3, §25.9, C5): act on a note its agent
 * left when the person taps (`mac-note-run.ts`), and ask for its cloud setup
 * again. Which notes were run or dismissed, and the workspace made for each
 * cloud one, are kept here (`notes.json`), so a note never runs twice.
 */

type Ledger = { notes: Record<string, { state: 'run' | 'dismissed'; at: number }>; targets: Record<string, string> };
type Result = { ok: boolean; message: string };

const file = (dir: string) => join(dir, 'notes.json');
const keyOf = (workspaceId: string, noteId: string) => `${workspaceId}/${noteId}`;

function load(dir: string): Ledger {
  try {
    const read = JSON.parse(readFileSync(file(dir), 'utf8')) as Partial<Ledger>;
    return { notes: read.notes ?? {}, targets: read.targets ?? {} };
  } catch {
    return { notes: {}, targets: {} };
  }
}

function save(dir: string, ledger: Ledger): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(`${file(dir)}.tmp`, JSON.stringify(ledger), { mode: 0o600 });
  renameSync(`${file(dir)}.tmp`, file(dir));
}

/** A row's notes still waiting for the person, oldest first. */
export function openNotes(dir: string, row: CloudRow): CloudNote[] {
  const done = load(dir).notes;
  return Object.values(row.notes ?? {})
    .filter((n) => !done[keyOf(row.workspaceId, n.noteId)])
    .sort((a, b) => a.at - b.at);
}

export class MacCloudRepo {
  private readonly busy = new Set<string>();

  constructor(
    private readonly opts: {
      dir: () => string;
      client: () => CloudClient | null;
      changed?: (() => void) | undefined;
      host?: NoteHost;
    },
  ) {}

  private row(workspaceId: string): CloudRow | undefined {
    return this.opts.client()?.state.rows?.[workspaceId];
  }

  /** A waiting note and what a tap on it would do, or null when it is not waiting. */
  private async plan(workspaceId: string, noteId: string): Promise<NotePlan | null> {
    const row = this.row(workspaceId);
    const note = row?.notes?.[noteId];
    const ledger = load(this.opts.dir());
    if (!row || !note || ledger.notes[keyOf(workspaceId, noteId)]) return null;
    return planNote(row, note, ledger.targets[workspaceId]);
  }

  private settle(key: string, state: 'run' | 'dismissed'): void {
    const ledger = load(this.opts.dir());
    ledger.notes[key] = { state, at: Date.now() };
    save(this.opts.dir(), ledger);
    this.opts.changed?.();
  }

  /** What the card shows before a tap: the Mac's command, the workspace, the commit, and what stays out. */
  async previewNote(workspaceId: string, noteId: string): Promise<NotePreview | null> {
    const plan = await this.plan(workspaceId, noteId);
    if (!plan) return null;
    const { script, command, setup, commit, target, held, lfs, problem, seen } = plan;
    return { script, command, setup, commit, target, held, lfs, problem, seen };
  }

  /**
   * The person's tap: Run the script, run this Mac's setup, or dismiss. `seen`
   * is what the card showed; if that is no longer what would happen, nothing does.
   */
  async decideNote(workspaceId: string, noteId: string, action: NoteAction | 'dismiss', seen?: string): Promise<Result> {
    const key = keyOf(workspaceId, noteId);
    if (this.busy.has(key)) return { ok: false, message: 'That note is being started.' };
    this.busy.add(key);
    try {
      if (action === 'dismiss') {
        if (!this.row(workspaceId)?.notes?.[noteId] || load(this.opts.dir()).notes[key]) return { ok: false, message: 'That note is no longer waiting.' };
        this.settle(key, 'dismissed');
        return { ok: true, message: 'Dismissed.' };
      }
      const plan = await this.plan(workspaceId, noteId);
      if (!plan) return { ok: false, message: 'That note is no longer waiting.' };
      if (!plan.problem && plan.seen !== seen) return { ok: false, message: 'What this would run has changed. Read the card again, then tap.' };
      const result = await runNotePlan(plan, action, this.opts.host ?? defaultNoteHost, (threadId) => {
        const ledger = load(this.opts.dir());
        ledger.targets[workspaceId] = threadId;
        save(this.opts.dir(), ledger);
      });
      if (result.ok && action === 'run') this.settle(key, 'run');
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
