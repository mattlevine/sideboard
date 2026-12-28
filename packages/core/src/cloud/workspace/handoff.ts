import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resumeNoteMessage, resumeNoteText } from '../../mirror/resume-fallback.js';
import { HANDOFF_MAX_PARTS, type HandoffChat, type HandoffPackage } from '../handoff-wire.js';
import type { AgentSpawner } from './agent-spawner.js';
import { cloneNote } from './clone-checkout.js';
import type { CloudChats } from './cloud-chats.js';
import type { ApplyAnswer, ApplyJob } from './handoff-apply.js';
import type { HostToWorkspace, WorkspaceEvent } from './wire.js';
import type { Chat, WorkspaceStore } from './workspace-store.js';

/**
 * A workspace taking over from the person's Mac (docs/system/self-hosted-cloud.md
 * §25.3, F11): the host's package arrives in parts, the files and sessions are
 * written as uid `agent`, the chats get their records, and only then may a
 * turn run.
 */

export const HANDOFF_APPLY = '/app/dist/handoff-apply.js';

/** What was taken over: `from`, the Mac's snapshot applied, and `head`, the commit it was on. */
export type Taken = { takeover: string; from: string | null; head: string | null };

export type HandoffDeps = {
  /** This workspace was booted to take over. */
  needed: boolean;
  storeDir: string;
  checkoutDir: string;
  spawner: AgentSpawner;
  baseEnv: Record<string, string>;
  /** Tests: the program that writes the files. */
  argv?: string[] | undefined;
  store: WorkspaceStore;
  chats: CloudChats;
  row(chat: Chat): Record<string, unknown>;
  forward(events: WorkspaceEvent[]): void;
  /** Resolves once the repo is cloned. */
  checkout(): Promise<void>;
  /** The files are in: setup runs on them. */
  applied(): void;
  /** While it applies, the machine is not idle. */
  busy(on: boolean): void;
  /** A turn is running, or a queued message is about to start one. */
  working(): boolean;
  audit?(events: NonNullable<ApplyAnswer['refused']>): void;
  reply(id: string, body: Record<string, unknown>): void;
  now(): number;
  say(line: string): void;
};

type Part = Extract<HostToWorkspace, { type: 'handoff' }>;

export class Handoff {
  private collecting: { id: string; parts: string[] } | null = null;
  private running: Promise<Record<string, unknown>> | null = null;

  constructor(private readonly deps: HandoffDeps) {}

  private get marker(): string {
    return join(this.deps.storeDir, 'handoff.json');
  }

  /** The takeover already applied here: it is never applied again over the cloud's own work. */
  taken(): Taken | null {
    try {
      return JSON.parse(readFileSync(this.marker, 'utf8')) as Taken;
    } catch {
      return null;
    }
  }

  /** Turns may run: nothing to take over, or it is in. */
  done(): boolean {
    return !this.deps.needed || existsSync(this.marker);
  }

  require(): void {
    if (!this.done()) throw new Error('the files from your Mac have not arrived yet; send again in a minute');
  }

  receive(msg: Part): void {
    if (!Number.isSafeInteger(msg.parts) || msg.parts < 1 || msg.parts > HANDOFF_MAX_PARTS || typeof msg.data !== 'string') return;
    if (msg.part === 0) this.collecting = { id: msg.id, parts: [] };
    const held = this.collecting;
    // In order, on one connection; a part out of place drops the lot, and the host sends it again.
    if (!held || held.id !== msg.id || msg.part !== held.parts.length) return void (this.collecting = null);
    held.parts.push(msg.data);
    if (held.parts.length < msg.parts) return;
    this.collecting = null;
    if (this.taken()?.takeover === msg.takeover) return this.deps.reply(msg.id, { ok: true });
    this.running ??= this.apply(msg.takeover, held.parts.join(''))
      .catch((err: unknown): Record<string, unknown> => ({ ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 500) }))
      .finally(() => (this.running = null));
    void this.running.then((body) => {
      if (body.ok !== true) this.deps.say(`handoff: ${String(body.error)}`);
      this.deps.reply(msg.id, body);
    });
  }

  private async apply(takeover: string, text: string): Promise<Record<string, unknown>> {
    const pkg = JSON.parse(text) as HandoffPackage;
    if (pkg?.v !== 1 || !Array.isArray(pkg.chats)) return { ok: false, error: 'not a handoff' };
    // Another takeover replaces what is here only when the host says the Mac has that back, and nothing runs.
    const again = pkg.again === true;
    if (this.taken() && !again) return { ok: false, error: 'this workspace already took over' };
    if (again && this.deps.working()) return { ok: false, error: 'agents are still working in that cloud workspace' };
    this.deps.busy(true);
    try {
      // No turn starts until the new copy is in.
      if (again) rmSync(this.marker, { force: true });
      await this.deps.checkout();
      // Said as what it is: the programs below would report only that they found no repository.
      if (!existsSync(join(this.deps.checkoutDir, '.git'))) return { ok: false, error: `the repository could not be cloned there${cloneNote(this.deps.storeDir)}` };
      const job: ApplyJob = {
        checkoutDir: this.deps.checkoutDir,
        home: agentHome(this.deps),
        files: pkg.files,
        sessions: pkg.chats.flatMap((c) => (c.session ? [c.session] : [])),
        ...(again ? { again } : {}),
      };
      const answer = await runAsAgent<ApplyAnswer>(this.deps, this.deps.argv ?? [process.execPath, HANDOFF_APPLY], job, 'the files could not be written');
      if (!answer.ok) return { ok: false, error: answer.error ?? 'the files could not be written' };
      if (answer.refused?.length) this.deps.audit?.(answer.refused);
      for (const chat of pkg.chats) this.install(chat, again, answer.sessions);
      const taken: Taken = { takeover, from: pkg.files?.header.snapshotId ?? null, head: pkg.files?.header.head ?? null };
      writeFileSync(this.marker, `${JSON.stringify({ ...taken, at: this.deps.now() })}\n`, { mode: 0o600 });
      this.deps.applied();
      return { ok: true, sessions: answer.sessions.length };
    } finally {
      this.deps.busy(false);
    }
  }

  /** The chat as the Mac had it, and its place in this workspace's list. */
  private install(chat: HandoffChat, again: boolean, sessions: string[]): void {
    const known = this.deps.store.chat(chat.chatId);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(chat.chatId) || (known && !again)) return;
    const title = String(chat.title).slice(0, 200);
    this.deps.chats.install(chat.chatId, title, resumable(chat, again, sessions));
    this.deps.forward(
      this.deps.store.commit(() => {
        const entry: Chat = known ? { ...known, title, state: 'open', queue: [] } : { chatId: chat.chatId, title, state: 'open', owner: null, turns: [], queue: [], createdAt: this.deps.now() };
        this.deps.store.upsertChat(entry);
        return { events: [['row', this.deps.row(entry)]] };
      }),
    );
  }
}

/**
 * The chat to install. Its record names a session; when that one did not arrive
 * whole, or a workspace used before still holds an older one, the name is
 * dropped: the next turn starts from the chat's history, and the chat says so.
 */
function resumable(chat: HandoffChat, again: boolean, sessions: string[]): HandoffChat['record'] {
  const { record, session } = chat;
  if (!record || (session?.files.length && sessions.includes(session.sessionId))) return record;
  const named = typeof record.fields.sessionId === 'string';
  if (!named && !again) return record;
  const messages = named ? [...record.messages, resumeNoteMessage(resumeNoteText('your cloud did not get the whole of it'))] : record.messages;
  return { fields: { ...record.fields, sessionId: null }, messages };
}

export const agentHome = (deps: { baseEnv: Record<string, string>; checkoutDir: string }) => deps.baseEnv.HOME ?? dirname(deps.checkoutDir);

/** One of the programs that touch the checkout as uid `agent`: a job on stdin, a line of JSON back. */
export async function runAsAgent<T>(
  deps: { spawner: AgentSpawner; baseEnv: Record<string, string>; checkoutDir: string },
  argv: string[],
  job: unknown,
  failed: string,
): Promise<T> {
  const proc = deps.spawner.spawn({ argv, env: deps.baseEnv, cwd: dirname(deps.checkoutDir), stdin: JSON.stringify(job) });
  let out = '';
  let err = '';
  proc.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
  proc.stderr.on('data', (d: Buffer) => (err = `${err}${d.toString('utf8')}`.slice(-2000)));
  const code = await proc.exit;
  try {
    return JSON.parse(out.trim().split('\n').at(-1)!) as T;
  } catch {
    throw new Error(`${failed} (exit ${String(code)}${err ? `: ${err.trim().split('\n').at(-1)}` : ''})`);
  }
}
