import type { AskedBy } from '../asked-by.js';
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sha256B64url, toB64url, utf8 } from '../encoding.js';
import type { TurnAsk } from '../turn-ask.js';
import type { ThreadMessage } from '../../types/thread.js';
import { keepNotes, type CloudNote } from '../mac-note-wire.js';
import { runEnd, type QueuedRun, type TurnRun } from './prompt-run.js';
import type { WorkspaceEvent } from './wire.js';

/**
 * The single-workspace host's store on the workspace volume
 * (`/work/.sideboard/host`, 0700 `sideboard`; docs/system/self-hosted-cloud.md
 * §7, §18). It is canonical for this workspace's ownership, turns, asks and
 * receipts; each chat's messages and queue are core's thread record beside it
 * (cloud-chats.ts, under `app/`). It never holds a credential: launch env lives only in the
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

export type Turn = { turnId: string; state: 'running' | 'done' | 'failed' | 'stopped' | 'killed'; startedAt: number; endedAt?: number; launchId?: string; exitCode?: number | null; sendOpId?: string; /** A prompt automation's run (prompt-run.ts). */ run?: TurnRun };
export type QueuedSend = { opId: string; text: string; at: number; run?: QueuedRun };
export type Chat = {
  chatId: string;
  title: string;
  /** The title is the first message's opening, not one a sender gave: it never becomes the workspace's title (S3b, §17.2). */
  autoTitle?: boolean;
  state: 'open' | 'archived';
  owner: string | null;
  /** Who sent its first message (§26.3); absent on a chat from before it was kept. */
  startedBy?: AskedBy;
  turns: Turn[];
  /** Sends whose turn has not started, by operation: the messages themselves are queued on the thread record. */
  queue: QueuedSend[];
  createdAt: number;
  /**
   * F11: the messages a completed return took out of the queue, the takeover they belong to, and the chat's last
   * turn when the first of them was taken (handback.ts).
   */
  given?: { since: string; texts: string[]; after: string };
};
/**
 * A question this workspace waits on (§18.4): the first valid answer wins, committed with its receipt.
 * `from`, `closes`: ask-desk.ts. `nonce`: the signed answer's. `withdrawn`: taken back, never answered.
 */
export type WorkspaceAsk = {
  askId: string;
  chatId: string;
  header: string;
  options: string[];
  content: TurnAsk;
  from: 'turn' | 'host';
  closes: 'turn' | 'answer';
  state: 'open' | 'answered' | 'withdrawn';
  answer?: string;
  by?: string;
  nonce?: string;
  at: number;
  answeredAt?: number;
};

export type WsReceipt = { opId: string; fp: string; owner: string; state: 'accepted' | 'applied' | 'refused' | 'forwarded' | 'unknown'; outcome?: Record<string, unknown>; at: number };

type Meta = { generations: { wgen: string; lastSeq: number }[] };
type State = { chats: Record<string, Chat>; asks: Record<string, WorkspaceAsk>; receipts: Record<string, WsReceipt>; notes?: Record<string, CloudNote> };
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

export class WorkspaceStore {
  readonly wgen: string;
  private meta: Meta;
  private chats: Record<string, Chat>;
  private receipts: Record<string, WsReceipt>;
  private asks: Record<string, WorkspaceAsk>;
  /** C5: what was left for the Mac. */
  private notes: Record<string, CloudNote>;
  /** Where a chat's messages are read from: its thread record. */
  messages: (chatId: string) => ThreadMessage[] = () => [];

  constructor(
    readonly dir: string,
    readonly workspaceId: string,
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A commit the last run wrote but did not finish applying is applied first, in its own generation.
    this.recoverCommit();
    const metaFile = join(dir, 'meta.json');
    this.meta = existsSync(metaFile) ? (JSON.parse(readFileSync(metaFile, 'utf8')) as Meta) : { generations: [] };
    const state = this.loadState();
    this.chats = state.chats;
    this.asks = state.asks;
    this.receipts = state.receipts;
    this.notes = state.notes ?? {};
    this.wgen = toB64url(randomBytes(12));
    this.meta.generations.push({ wgen: this.wgen, lastSeq: 0 });
    // A turn that was running when the machine stopped did not finish. It is said as well as kept: a machine that
    // died said nothing, and every device would go on reading the turn as running. A prompt run's end goes with it,
    // so the cloud host does not wait out the run's limit.
    this.commit(() => ({
      events: Object.values(this.chats).flatMap((chat) =>
        chat.turns
          .filter((t) => t.state === 'running')
          .map((t): [WorkspaceEvent['kind'], Record<string, unknown>] => {
            Object.assign(t, { state: 'stopped', endedAt: this.now() });
            if (t.run) t.run = { ...t.run, cannot: t.run.cannot ?? 'the workspace stopped during the run' };
            return ['turn', { chatId: chat.chatId, turnId: t.turnId, state: 'stopped', ...runEnd(t) }];
          }),
      ),
    }));
  }

  private state(): State {
    return { chats: this.chats, asks: this.asks, receipts: this.receipts, notes: this.notes };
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

  /** A receipt saved with the next commit, beside the committing operation's own. */
  putReceipt(receipt: WsReceipt): void {
    this.receipts[receipt.opId] = receipt;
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

  allNotes(): Record<string, CloudNote> {
    return this.notes;
  }

  putNote(note: CloudNote): void {
    this.notes = keepNotes({ ...this.notes, [note.noteId]: note });
  }

  // ── Archive's frozen copy (§18.5, T12j) ──────────────────────────────────

  /** The copy, read once: it never changes, and a page of it must not read and hash the whole file again. */
  private copy: { text: string; hash: string; chats: number } | null = null;

  private frozenCopy(): { text: string; hash: string; chats: number } | null {
    const file = join(this.dir, 'archive-copy.json');
    if (this.copy || !existsSync(file)) return this.copy;
    const text = readFileSync(file, 'utf8');
    return (this.copy = { text, hash: sha256B64url(utf8(text)), chats: (JSON.parse(text) as unknown[]).length });
  }

  /** The copy made when archive froze this workspace, or null. Kept on the volume, so a restart serves the same bytes. */
  frozen(): FrozenCopy | null {
    const copy = this.frozenCopy();
    return copy && { hash: copy.hash, total: copy.text.length, chats: copy.chats };
  }

  /** Freeze once: every chat's record, as it stands now. A second call returns the first copy. */
  freeze(): FrozenCopy {
    const prior = this.frozen();
    if (prior) return prior;
    const records = this.allChats().map((chat) => ({ chat, transcript: this.transcript(chat.chatId) }));
    writeAtomic(join(this.dir, 'archive-copy.json'), JSON.stringify(records));
    return this.frozen()!;
  }

  /** A page of the frozen copy, by character offset, under the control channel's frame cap. */
  frozenPage(offset: number, max = ARCHIVE_PAGE_CHARS): { chunk: string; offset: number; total: number; hash: string } | null {
    const copy = this.frozenCopy();
    if (!copy) return null;
    const at = Math.max(0, Math.min(Math.floor(offset), copy.text.length));
    return { chunk: copy.text.slice(at, at + max), offset: at, total: copy.text.length, hash: copy.hash };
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

  transcript(chatId: string): ThreadMessage[] {
    return this.messages(chatId);
  }
}

export function newId(prefix: string): string {
  return `${prefix}${toB64url(randomBytes(12))}`;
}
