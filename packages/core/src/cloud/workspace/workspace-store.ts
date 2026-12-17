import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sha256B64url, toB64url, utf8 } from '../encoding.js';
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
 *
 * One transition is one commit (§18.4): its events, the chats, the asks and
 * the receipt are written together as a write-ahead record (`commit.wal`,
 * fsynced and renamed into place), then applied to `events-<wgen>.jsonl`,
 * `state.json` and `meta.json`, and the record removed. A crash before the
 * record is in place loses the whole transition; after it, the next start
 * applies the rest. No reader ever sees an answered ask without its receipt.
 */

export type Turn = { turnId: string; state: 'running' | 'done' | 'failed' | 'stopped' | 'killed'; startedAt: number; endedAt?: number; launchId?: string; exitCode?: number | null };
export type QueuedSend = { opId: string; text: string; at: number };
export type Chat = {
  chatId: string;
  title: string;
  /** The title is the first message's opening, not one a sender gave: it never becomes the workspace's title (S3b, §17.2). */
  autoTitle?: boolean;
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
type State = { chats: Record<string, Chat>; asks: Record<string, WorkspaceAsk>; receipts: Record<string, WsReceipt> };
type CommitRecord = { events: WorkspaceEvent[]; meta: Meta; state: State };

/** Archive's frozen copy (pool-archive.ts): every chat's record, as the exact bytes a device keeps and acknowledges. */
export type FrozenCopy = { hash: string; total: number; chats: number };

function fsyncFile(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Cut a JSONL file back to its last complete line: what an append torn by a crash leaves is not an event. */
function cutTornTail(path: string): void {
  if (!existsSync(path)) return;
  const bytes = readFileSync(path);
  if (bytes.length === 0 || bytes[bytes.length - 1] === 0x0a) return;
  // Truncated in place at the end of the last complete line, never rewritten: an interrupt
  // during the repair can only leave the torn tail in place, never lose a committed event.
  truncateSync(path, bytes.lastIndexOf(0x0a) + 1);
  fsyncFile(path);
}

function writeAtomic(path: string, body: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, body, { mode: 0o600 });
  fsyncFile(tmp);
  renameSync(tmp, path);
}

/**
 * Archive pages: 48 K characters. Even if every character took six bytes once escaped into a
 * frame, a page stays near 300 KB, under the 1 MiB control-channel and edge-tunnel frame caps.
 */
export const ARCHIVE_PAGE_CHARS = 48 * 1024;

export const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;
const TRANSCRIPT_PAGE_BYTES = 180 * 1024;

export class WorkspaceStore {
  readonly wgen: string;
  private meta: Meta;
  private chats: Record<string, Chat>;
  private receipts: Record<string, WsReceipt>;
  private asks: Record<string, WorkspaceAsk>;
  private isFrozen: boolean;

  constructor(
    readonly dir: string,
    readonly workspaceId: string,
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(join(dir, 'transcripts'), { recursive: true, mode: 0o700 });
    // A commit the last run wrote but did not finish applying is applied first, in its own generation.
    this.recoverCommit();
    const metaFile = join(dir, 'meta.json');
    this.meta = existsSync(metaFile) ? (JSON.parse(readFileSync(metaFile, 'utf8')) as Meta) : { generations: [] };
    const state = this.loadState();
    this.chats = state.chats;
    this.asks = state.asks;
    this.receipts = state.receipts;
    this.isFrozen = existsSync(join(dir, 'archive-copy.json'));
    this.wgen = toB64url(randomBytes(12));
    this.meta.generations.push({ wgen: this.wgen, lastSeq: 0 });
    // A turn that was running when the machine stopped did not finish.
    for (const chat of Object.values(this.chats)) for (const t of chat.turns) if (t.state === 'running') Object.assign(t, { state: 'stopped', endedAt: this.now() });
    this.apply({ events: [], meta: this.meta, state: this.state() });
  }

  private state(): State {
    return { chats: this.chats, asks: this.asks, receipts: this.receipts };
  }

  /** `state.json`, or (a volume from before it) the three files it replaced. */
  private loadState(): State {
    const read = <T>(name: string): T | null => (existsSync(join(this.dir, name)) ? (JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as T) : null);
    const state = read<State>('state.json');
    if (state) return state;
    return { chats: read<Record<string, Chat>>('chats.json') ?? {}, asks: read<Record<string, WorkspaceAsk>>('asks.json') ?? {}, receipts: read<Record<string, WsReceipt>>('receipts.json') ?? {} };
  }

  private recoverCommit(): void {
    const wal = join(this.dir, 'commit.wal');
    if (!existsSync(wal)) return;
    let record: CommitRecord;
    try {
      record = JSON.parse(readFileSync(wal, 'utf8')) as CommitRecord;
    } catch {
      // Torn before its rename completed cannot happen (it is renamed into place); a corrupt one is evidence, kept aside.
      renameSync(wal, `${wal}.corrupt-${Date.now()}`);
      return;
    }
    // An append the crash tore (a last line without its newline) is cut first; the record re-appends that event whole.
    for (const wgen of new Set(record.events.map((e) => e.wgen))) cutTornTail(join(this.dir, `events-${wgen}.jsonl`));
    // Events already appended before the crash are not appended twice.
    const have = new Map<string, number>();
    for (const e of record.events) {
      if (!have.has(e.wgen)) have.set(e.wgen, Math.max(0, ...this.eventsAfter(e.wgen, 0).map((x) => x.seq)));
    }
    this.apply({ ...record, events: record.events.filter((e) => e.seq > (have.get(e.wgen) ?? 0)) });
  }

  /** Apply a commit record: events, then state, then meta; the record goes last. */
  private apply(record: CommitRecord): void {
    for (const e of record.events) {
      const file = join(this.dir, `events-${e.wgen}.jsonl`);
      appendFileSync(file, `${JSON.stringify(e)}\n`, { mode: 0o600 });
      fsyncFile(file);
    }
    writeAtomic(join(this.dir, 'state.json'), `${JSON.stringify(record.state)}\n`);
    writeAtomic(join(this.dir, 'meta.json'), `${JSON.stringify(record.meta)}\n`);
    rmSync(join(this.dir, 'commit.wal'), { force: true });
  }

  generations(): { wgen: string; lastSeq: number }[] {
    return this.meta.generations.map((g) => ({ ...g }));
  }

  /**
   * One transition: the chat change, its events, the ask state and the
   * receipt, committed as one record before anything is acknowledged
   * (§18.3, §18.4). Returns the events to forward.
   */
  commit(change: () => { events: [WorkspaceEvent['kind'], Record<string, unknown>][]; receipt?: WsReceipt }): WorkspaceEvent[] {
    const { events, receipt } = change();
    const gen = this.meta.generations[this.meta.generations.length - 1]!;
    const out = events.map(([kind, body]): WorkspaceEvent => {
      const seq = ++gen.lastSeq;
      return { id: `${this.workspaceId}:${this.wgen}:${seq}`, wgen: this.wgen, seq, kind, at: this.now(), body };
    });
    if (receipt) {
      for (const [id, r] of Object.entries(this.receipts)) if (this.now() - r.at > RECEIPT_TTL_MS) delete this.receipts[id];
      this.receipts[receipt.opId] = receipt;
    }
    const record: CommitRecord = { events: out, meta: this.meta, state: this.state() };
    // The commit point: one fsynced, renamed record holds the whole transition.
    writeAtomic(join(this.dir, 'commit.wal'), JSON.stringify(record));
    this.apply(record);
    return out;
  }

  ask(askId: string): WorkspaceAsk | null {
    return this.asks[askId] ?? null;
  }

  allAsks(): WorkspaceAsk[] {
    return Object.values(this.asks);
  }

  putAsk(ask: WorkspaceAsk): void {
    this.asks[ask.askId] = ask;
  }

  // ── Archive's frozen copy (§18.5, T12j) ──────────────────────────────────

  /** The copy made when archive froze this workspace, or null. Kept on the volume, so a restart serves the same bytes. */
  frozen(): FrozenCopy | null {
    const file = join(this.dir, 'archive-copy.json');
    if (!existsSync(file)) return null;
    const text = readFileSync(file, 'utf8');
    return { hash: sha256B64url(utf8(text)), total: text.length, chats: (JSON.parse(text) as unknown[]).length };
  }

  /** Freeze once: every chat's record, as it stands now. A second call returns the first copy. */
  freeze(): FrozenCopy {
    const prior = this.frozen();
    this.isFrozen = true;
    if (prior) return prior;
    const records = this.allChats().map((chat) => ({ chat, transcript: this.transcript(chat.chatId) }));
    writeAtomic(join(this.dir, 'archive-copy.json'), JSON.stringify(records));
    return this.frozen()!;
  }

  /** A page of the frozen copy, by character offset, under the control channel's frame cap. */
  frozenPage(offset: number, max = ARCHIVE_PAGE_CHARS): { chunk: string; offset: number; total: number; hash: string } | null {
    const file = join(this.dir, 'archive-copy.json');
    if (!existsSync(file)) return null;
    const text = readFileSync(file, 'utf8');
    const at = Math.max(0, Math.min(Math.floor(offset), text.length));
    return { chunk: text.slice(at, at + max), offset: at, total: text.length, hash: sha256B64url(utf8(text)) };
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
    writeAtomic(join(this.dir, 'meta.json'), `${JSON.stringify(this.meta)}\n`);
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
    // Frozen for archive: the kept copy is final, and nothing is added after it.
    if (this.isFrozen) return;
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
