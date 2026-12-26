import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HANDOFF_MAX_PARTS, type HandoffChat, type HandoffPackage } from '../handoff-wire.js';
import type { AgentSpawner } from './agent-spawner.js';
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

  /** The takeover already applied here: it is never applied again, over the cloud's own work. */
  private taken(): string | null {
    try {
      return (JSON.parse(readFileSync(this.marker, 'utf8')) as { takeover: string }).takeover;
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
    const prior = this.taken();
    if (prior) return this.deps.reply(msg.id, prior === msg.takeover ? { ok: true } : { ok: false, error: 'this workspace already took over' });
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
    this.deps.busy(true);
    try {
      await this.deps.checkout();
      const answer = await this.write({
        checkoutDir: this.deps.checkoutDir,
        home: this.deps.baseEnv.HOME ?? dirname(this.deps.checkoutDir),
        files: pkg.files,
        sessions: pkg.chats.flatMap((c) => (c.session ? [c.session] : [])),
      });
      if (!answer.ok) return { ok: false, error: answer.error ?? 'the files could not be written' };
      for (const chat of pkg.chats) this.install(chat);
      writeFileSync(this.marker, `${JSON.stringify({ takeover, at: this.deps.now() })}\n`, { mode: 0o600 });
      this.deps.applied();
      return { ok: true, sessions: answer.sessions.length };
    } finally {
      this.deps.busy(false);
    }
  }

  private async write(job: ApplyJob): Promise<ApplyAnswer> {
    const proc = this.deps.spawner.spawn({ argv: this.deps.argv ?? [process.execPath, HANDOFF_APPLY], env: this.deps.baseEnv, cwd: dirname(job.checkoutDir), stdin: JSON.stringify(job) });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    proc.stderr.on('data', (d: Buffer) => (err = `${err}${d.toString('utf8')}`.slice(-2000)));
    const code = await proc.exit;
    try {
      return JSON.parse(out.trim().split('\n').at(-1)!) as ApplyAnswer;
    } catch {
      throw new Error(`the files could not be written (exit ${String(code)}${err ? `: ${err.trim().split('\n').at(-1)}` : ''})`);
    }
  }

  /** The chat as the Mac had it, and its place in this workspace's list. */
  private install(chat: HandoffChat): void {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(chat.chatId) || this.deps.store.chat(chat.chatId)) return;
    const title = String(chat.title).slice(0, 200);
    this.deps.chats.install(chat.chatId, title, chat.record);
    this.deps.forward(
      this.deps.store.commit(() => {
        const entry: Chat = { chatId: chat.chatId, title, state: 'open', owner: null, turns: [], queue: [], createdAt: this.deps.now() };
        this.deps.store.upsertChat(entry);
        return { events: [['row', this.deps.row(entry)]] };
      }),
    );
  }
}
