import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { deliveredEnv } from '../env-files/place.js';
import { handoffParts, HANDOFF_MAX_PARTS, type HandbackPackage } from '../handoff-wire.js';
import type { HandbackAnswer } from '../handback-wire.js';
import type { AgentSpawner } from './agent-spawner.js';
import { clonedAt } from './clone-checkout.js';
import type { CloudChats } from './cloud-chats.js';
import type { ExportAnswer, ExportJob } from './handback-export.js';
import { agentHome, runAsAgent, type Taken } from './handoff.js';
import type { HostToWorkspace } from './wire.js';
import type { Chat, WorkspaceStore } from './workspace-store.js';

/**
 * A workspace giving its work back to the person's Mac
 * (docs/system/self-hosted-cloud.md §25.3, F11): the files and sessions as
 * they are between turns, and each chat with what is still queued. The package
 * is good only while nothing here has moved since it was made; once the Mac
 * says it is in, the queues are emptied, so nothing here runs what now runs
 * there. What was in them is kept: the reply that says so can be lost before the
 * host records the return, and the next package must still carry them.
 */

export const HANDBACK_EXPORT = '/app/dist/handback-export.js';
const STOP_WAIT_MS = 60_000;

export type HandbackDeps = {
  checkoutDir: string;
  /** The host's own folder, where what was delivered is remembered. */
  storeDir: string;
  spawner: AgentSpawner;
  baseEnv: Record<string, string>;
  /** An orchestration workspace (§26.6): chats and sessions only. */
  noCheckout?: boolean | undefined;
  /** Tests: the program that reads the files. */
  argv?: string[] | undefined;
  store: WorkspaceStore;
  chats: CloudChats;
  taken(): Taken | null;
  /** A turn is running, or a queued message is about to start one. */
  working(): boolean;
  /** Stop the turns, keeping the queues. */
  stopTurns(): void;
  /** Where turns ran while a run's files were laid out (run-folder.ts): their sessions are there. */
  sessionsAt?(): Promise<{ home: string; cwd: string } | null>;
  busy(on: boolean): void;
  reply(id: string, body: Record<string, unknown>): void;
};

type Ask = Extract<HostToWorkspace, { type: 'handback' }>;

const lastTurn = (chat: Chat): string => chat.turns.at(-1)?.turnId ?? '';
type Made = { package: string; parts: string[]; mark: string };

export class Handback {
  private made: Made | null = null;
  private building: Promise<HandbackAnswer> | null = null;

  constructor(private readonly deps: HandbackDeps) {}

  receive(msg: Ask): void {
    void this.answer(msg)
      .catch((err: unknown): HandbackAnswer => ({ ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 500) }))
      .then((body) => this.deps.reply(msg.id, body));
  }

  private async answer(msg: Ask): Promise<HandbackAnswer> {
    if (msg.step === 'part') {
      const data = this.made && this.made.package === msg.package ? (this.made.parts[Number(msg.part)] ?? null) : null;
      return { ok: true, package: msg.package ?? '', parts: this.made?.parts.length ?? 0, data };
    }
    if (msg.step === 'done') return { ok: true, current: this.done(msg.package ?? '') };
    this.building ??= this.build(msg.stop === true, msg.born === true).finally(() => (this.building = null));
    return this.building;
  }

  /** What would make the package stale: a turn, or a message added or taken. */
  private mark(): string {
    return JSON.stringify(this.deps.store.allChats().map((c) => [c.chatId, c.turns.length, this.deps.chats.queued(c.chatId)]));
  }

  private async build(stop: boolean, born: boolean): Promise<HandbackAnswer> {
    if (this.deps.working()) {
      if (!stop) return { ok: true, busy: true };
      this.deps.stopTurns();
      for (let waited = 0; this.deps.working(); waited += 100) {
        if (waited >= STOP_WAIT_MS) return { ok: false, error: 'the turns there did not stop' };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    this.deps.busy(true);
    try {
      const mark = this.mark();
      const pkg = await this.collect(born);
      const parts = handoffParts(pkg);
      if (parts.length > HANDOFF_MAX_PARTS) return { ok: false, error: 'the chats and files there are too large to bring back' };
      const id = createHash('sha256').update(parts.join('')).digest('hex').slice(0, 32);
      this.made = { package: id, parts, mark };
      return { ok: true, package: id, parts: parts.length, data: parts[0] ?? null };
    } finally {
      this.deps.busy(false);
    }
  }

  private async collect(forMac: boolean): Promise<HandbackPackage> {
    const taken = this.deps.taken();
    // Created here for the Mac: everything since the clone is the work it takes back.
    const born = !taken && forMac ? (this.deps.noCheckout ? ('no-checkout' as const) : clonedAt(this.deps.storeDir)) : null;
    if (!taken && forMac && !born) throw new Error('this cloud workspace has no record of where it was cloned from, so it stays here');
    // Nothing was ever taken over here: its files are not the Mac's work, and must not be read as changes to it.
    if (!taken && !born) return { v: 1, files: null, chats: [], from: null };
    const chats = this.deps.store.allChats().flatMap((c) => this.deps.chats.exportChat(c.chatId) ?? []);
    const { checkoutDir } = this.deps;
    const at = await this.deps.sessionsAt?.().catch(() => null);
    const job: ExportJob = {
      ...(at ? { sessionsAt: { home: at.home, cwd: at.cwd } } : {}),
      // Without a checkout, where its turns ran (cloud-spawn.ts), which names their sessions.
      checkoutDir: born === 'no-checkout' && !existsSync(checkoutDir) ? dirname(checkoutDir) : checkoutDir,
      ...(born === 'no-checkout' ? { noCheckout: true as const } : {}),
      home: agentHome(this.deps),
      have: taken ? taken.head : born === 'no-checkout' ? null : born!.head,
      delivered: deliveredEnv(this.deps.storeDir),
      sessions: chats.flatMap((c) => (c.harness && c.sessionId ? [{ harness: c.harness, sessionId: c.sessionId }] : [])),
    };
    const answer = await runAsAgent<ExportAnswer>(this.deps, this.deps.argv ?? [process.execPath, HANDBACK_EXPORT], job, 'the files could not be read');
    if (!answer.ok) throw new Error(answer.error ?? 'the files could not be read');
    return {
      v: 1,
      from: taken?.from ?? null,
      ...(born ? { born } : {}),
      files: answer.files,
      ...(answer.env?.length ? { env: answer.env } : {}),
      ...(answer.envError ? { envError: answer.envError.slice(0, 200) } : {}),
      chats: chats.map((c) => {
        const chat = this.deps.store.chat(c.chatId);
        const last = chat?.turns.at(-1)?.state;
        const queued = chat ? this.waiting(chat, c.queued) : c.queued;
        // Taken from its queue for a return the host never recorded, and the chat has run on since: run by
        // itself on the Mac, it would come after that, or again. It waits for the person there.
        const given = chat ? this.given(chat) : null;
        const passed = given !== null && given.after !== lastTurn(chat!);
        // The Mac reads the queue from the record's fields first.
        const record = queued.length ? { ...c.record, fields: { ...c.record.fields, queue: queued } } : c.record;
        return { ...(chat?.state === 'archived' ? { archived: true as const } : {}), ...(this.deps.chats.stoppedThere(c.chatId) || passed ? { parked: true as const } : {}), chatId: c.chatId, title: c.title, record, queued, ...(last ? { last } : {}), session: answer.sessions.find((s) => s.sessionId === c.sessionId) ?? null };
      }),
    };
  }

  /** What earlier returns took out of this chat's queue. A newer takeover replaced the chats: none of it then. */
  private given(chat: Chat): NonNullable<Chat['given']> | null {
    return chat.given?.since === this.takeover() && chat.given.texts.length > 0 ? chat.given : null;
  }

  /** What still waits to run for this chat: what was taken from its queue, then what is in it. */
  private waiting(chat: Chat, queued: string[]): string[] {
    const taken = this.given(chat)?.texts ?? [];
    return [...taken, ...queued.filter((text) => !taken.includes(text))];
  }

  private takeover(): string {
    return this.deps.taken()?.takeover ?? '';
  }

  /** The Mac applied it: true when nothing moved here since. */
  private done(id: string): boolean {
    if (!this.made || this.made.package !== id || this.deps.working() || this.made.mark !== this.mark()) return false;
    for (const chat of this.deps.store.allChats()) {
      const texts = this.waiting(chat, this.deps.chats.queued(chat.chatId));
      // Kept first, emptied second: a stop between the two leaves them in both, and they are sent once.
      if (texts.length || chat.queue.length) this.deps.store.commit(() => (this.deps.store.upsertChat({ ...chat, queue: [], given: { since: this.takeover(), texts, after: this.given(chat)?.after ?? lastTurn(chat) } }), { events: [] }));
      this.deps.chats.emptyQueue(chat.chatId);
    }
    return true;
  }
}
