import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import type { WorkspaceEvent } from './wire.js';

/**
 * The single-workspace host's store on the workspace volume
 * (`/work/.sideboard/host`, 0700 `sideboard`; docs/system/self-hosted-cloud.md
 * §7, §18). It is canonical for this workspace's chats, turns, transcripts
 * and receipts. It never holds a credential: launch env lives only in the
 * process tree that uses it (§6.3).
 *
 * Events get source ids `<workspaceId>:<wgen>:<seq>` (§18.2). `wgen` is drawn
 * at **every start**, so a volume restored to an earlier point can never
 * reuse an id a client already holds. Events of an earlier generation are
 * kept until the cloud host has journaled them.
 */

export type Turn = { turnId: string; state: 'running' | 'done' | 'failed' | 'stopped' | 'killed'; startedAt: number; endedAt?: number; launchId?: string; exitCode?: number | null };
export type QueuedSend = { opId: string; text: string; at: number };
export type Chat = {
  chatId: string;
  title: string;
  state: 'open' | 'archived';
  owner: string | null;
  turns: Turn[];
  queue: QueuedSend[];
  createdAt: number;
};
/** A question this workspace waits on (§18.4): the first valid answer wins, committed with its receipt. */
export type WorkspaceAsk = { askId: string; chatId: string; header: string; options: string[]; state: 'open' | 'answered'; answer?: string; by?: string; at: number; answeredAt?: number };

export type WsReceipt = { opId: string; fp: string; owner: string; state: 'accepted' | 'applied' | 'refused' | 'forwarded' | 'unknown'; outcome?: Record<string, unknown>; at: number };
export type TranscriptLine = { at: number; role: 'user' | 'agent' | 'system'; text: string; turnId?: string };

type Meta = { generations: { wgen: string; lastSeq: number }[] };

function writeAtomic(path: string, body: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, body, { mode: 0o600 });
  const fd = openSync(tmp, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;
const TRANSCRIPT_PAGE_BYTES = 180 * 1024;

export class WorkspaceStore {
  readonly wgen: string;
  private meta: Meta;
  private chats: Record<string, Chat>;
  private receipts: Record<string, WsReceipt>;
  private asks: Record<string, WorkspaceAsk>;

  constructor(
    readonly dir: string,
    readonly workspaceId: string,
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(join(dir, 'transcripts'), { recursive: true, mode: 0o700 });
    const metaFile = join(dir, 'meta.json');
    this.meta = existsSync(metaFile) ? (JSON.parse(readFileSync(metaFile, 'utf8')) as Meta) : { generations: [] };
    this.wgen = toB64url(randomBytes(12));
    this.meta.generations.push({ wgen: this.wgen, lastSeq: 0 });
    this.saveMeta();
    this.chats = existsSync(join(dir, 'chats.json')) ? (JSON.parse(readFileSync(join(dir, 'chats.json'), 'utf8')) as Record<string, Chat>) : {};
    this.asks = existsSync(join(dir, 'asks.json')) ? (JSON.parse(readFileSync(join(dir, 'asks.json'), 'utf8')) as Record<string, WorkspaceAsk>) : {};
    this.receipts = existsSync(join(dir, 'receipts.json')) ? (JSON.parse(readFileSync(join(dir, 'receipts.json'), 'utf8')) as Record<string, WsReceipt>) : {};
    // A turn that was running when the machine stopped did not finish.
    for (const chat of Object.values(this.chats)) for (const t of chat.turns) if (t.state === 'running') Object.assign(t, { state: 'stopped', endedAt: this.now() });
    this.saveChats();
  }

  private saveMeta(): void {
    writeAtomic(join(this.dir, 'meta.json'), `${JSON.stringify(this.meta)}\n`);
  }

  private saveChats(): void {
    writeAtomic(join(this.dir, 'chats.json'), `${JSON.stringify(this.chats)}\n`);
  }

  generations(): { wgen: string; lastSeq: number }[] {
    return this.meta.generations.map((g) => ({ ...g }));
  }

  /** Commit an event durably and return it. The receipt for the same transition is written in {@link commit}. */
  private event(kind: WorkspaceEvent['kind'], body: Record<string, unknown>): WorkspaceEvent {
    const gen = this.meta.generations[this.meta.generations.length - 1]!;
    const seq = gen.lastSeq + 1;
    const event: WorkspaceEvent = { id: `${this.workspaceId}:${this.wgen}:${seq}`, wgen: this.wgen, seq, kind, at: this.now(), body };
    const file = join(this.dir, `events-${this.wgen}.jsonl`);
    appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    const fd = openSync(file, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    gen.lastSeq = seq;
    this.saveMeta();
    return event;
  }

  /**
   * One transition: the chat change, its events and the receipt, saved
   * together before anything is acknowledged (§18.3: the receipt is written
   * with the effect). Returns the events to forward.
   */
  commit(change: () => { events: [WorkspaceEvent['kind'], Record<string, unknown>][]; receipt?: WsReceipt }): WorkspaceEvent[] {
    const { events, receipt } = change();
    const out = events.map(([k, b]) => this.event(k, b));
    // The ask's new state before its receipt: a crash between them can never let a second answer commit.
    writeAtomic(join(this.dir, 'asks.json'), `${JSON.stringify(this.asks)}\n`);
    if (receipt) {
      for (const [id, r] of Object.entries(this.receipts)) if (this.now() - r.at > RECEIPT_TTL_MS) delete this.receipts[id];
      this.receipts[receipt.opId] = receipt;
      writeAtomic(join(this.dir, 'receipts.json'), `${JSON.stringify(this.receipts)}\n`);
    }
    this.saveChats();
    return out;
  }

  ask(askId: string): WorkspaceAsk | null {
    return this.asks[askId] ?? null;
  }

  putAsk(ask: WorkspaceAsk): void {
    this.asks[ask.askId] = ask;
  }

  /** Events after `afterSeq` in generation `wgen` (the cloud host asks for what it never journaled). */
  eventsAfter(wgen: string, afterSeq: number): WorkspaceEvent[] {
    const file = join(this.dir, `events-${wgen}.jsonl`);
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as WorkspaceEvent)
      .filter((e) => e.seq > afterSeq);
  }

  /** The cloud host has journaled through `lastSeq` of `wgen`: an older generation fully journaled can go. */
  journaled(wgen: string, lastSeq: number): void {
    const gen = this.meta.generations.find((g) => g.wgen === wgen);
    if (!gen || wgen === this.wgen || lastSeq < gen.lastSeq) return;
    this.meta.generations = this.meta.generations.filter((g) => g.wgen !== wgen);
    this.saveMeta();
  }

  receipt(opId: string): WsReceipt | null {
    const r = this.receipts[opId];
    return r && this.now() - r.at <= RECEIPT_TTL_MS ? r : null;
  }

  chat(chatId: string): Chat | null {
    return this.chats[chatId] ?? null;
  }

  allChats(): Chat[] {
    return Object.values(this.chats);
  }

  upsertChat(chat: Chat): void {
    this.chats[chat.chatId] = chat;
  }

  appendTranscript(chatId: string, line: TranscriptLine): void {
    appendFileSync(join(this.dir, 'transcripts', `${chatId.replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  }

  transcript(chatId: string): TranscriptLine[] {
    const file = join(this.dir, 'transcripts', `${chatId.replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`);
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as TranscriptLine);
  }

  /** The newest lines that fit one 180 KB page (§18.7). */
  transcriptTail(chatId: string): { lines: TranscriptLine[]; more: boolean } {
    const all = this.transcript(chatId);
    const out: TranscriptLine[] = [];
    let bytes = 0;
    for (let i = all.length - 1; i >= 0; i--) {
      const size = Buffer.byteLength(JSON.stringify(all[i]));
      if (bytes + size > TRANSCRIPT_PAGE_BYTES && out.length > 0) return { lines: out.reverse(), more: true };
      out.push(all[i]!);
      bytes += size;
    }
    return { lines: out.reverse(), more: false };
  }
}

export function newId(prefix: string): string {
  return `${prefix}${toB64url(randomBytes(12))}`;
}
