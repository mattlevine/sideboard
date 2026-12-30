import { readAskedBy, type AskedBy } from './asked-by.js';
import { isWorkspaceKind, type WorkspaceKind } from './workspace/wire.js';
import type { CloudDocKind, CloudRowDoc, CloudRowNote } from './cloud-docs.js';
import { keepNotes, parseNote, type CloudNote } from './mac-note-wire.js';
import type { JournalEntry } from './op-envelope.js';
import { readTurnAsk, type TurnAsk } from './turn-ask.js';

/**
 * Cloud workspace rows from the cloud host's journal (docs/system/self-hosted-cloud.md
 * §18.1–18.3): one reducer, run by the cloud host (for snapshots) and by
 * every client (for pages), so both arrive at the same view. No Node APIs:
 * the phone imports it.
 *
 * - Workspace entries carry source ids `<workspaceId>:<wgen>:<seq>`. A jump
 *   within one `wgen`, or a new `wgen` (every workspace start draws one),
 *   marks the row out of date; the client fetches the row again.
 * - What the Lead may hear (§17.3, T11i) is structured facts only: a turn's
 *   outcome, an archive, a question waiting. Never a title, a reply or an
 *   ask's text. Each fact carries its source id, so a digest takes it once.
 */

/** `titleDue`: the journal said the chat has an auto title, whose words come with the host's row (§26.1). */
export type CloudChatView = { chatId: string; title?: string; titleDue?: true; turn: { turnId: string; state: string } | null; archived: boolean; owner: string | null; queued: number; planMode?: boolean; startedBy?: AskedBy;
  /** What it presented and what it told its orchestrator, oldest first (cloud-docs.ts). */
  docs?: CloudRowDoc[]; notes?: CloudRowNote[] };
/** `content`: what an open ask shows and what its answer signs (turn-ask.ts). `withdrawn`: taken back, never answered. */
export type CloudAskView = { askId: string; chatId: string; header: string; options: string[]; content?: TurnAsk; resolvedBy: string | null; answer: string | null; withdrawn?: boolean; answerDue?: boolean; at: number; resolvedAt: number | null };
/** A new chat's first message that was never delivered and will not be sent (§25.7, C11). */
export type CloudUnsent = { chatId: string; opId: string; title: string; text: string; startedBy?: AskedBy; at: number };
export type CloudRow = {
  workspaceId: string;
  title: string;
  /** GitHub `owner/name`, when the host's machine registry has one. */
  repo?: string;
  /** The branch its checkout started from, and the harness its chats run. */
  branch?: string;
  harness?: string;
  /** §26.6: an orchestration chat, with no repository. Absent: a repository's workspace. */
  kind?: WorkspaceKind;
  /** The prompt automation that runs there. */
  promptAutomation?: string;
  /** Who asked for the workspace (§26.3). */
  startedBy?: AskedBy;
  machine: string | null;
  /** The machine's id, when the registry has one. On Sprites it is the Sprite's name. */
  machineId?: string;
  /** `archiving`: waiting for a device to keep the chat record; `archived`: the machine and volume are gone. */
  lifecycle: 'live' | 'archiving' | 'archived';
  setup: string | null;
  chats: Record<string, CloudChatView>;
  asks: Record<string, CloudAskView>;
  /** The cloud host turned this workspace away: the two are on different stack protocols. */
  upgrade?: boolean;
  /** F11: a copy of a Mac workspace kept in the cloud to finish what stopped there. */
  kept?: boolean;
  /** §25.3: created while the owner Mac was away, for it to take back. */
  forMac?: boolean;
  /** F11: its work is on the Mac, and it takes nothing more. */
  returned?: boolean;
  /** F11: a Lead's workspace: `mac:<device>/<Lead chat>`, whom a chat with no owner of its own reports to. */
  lead?: string;
  /** By chat id. The chat is not among `chats`: the workspace never had it. */
  unsent?: Record<string, CloudUnsent>;
  /** C5: notes this workspace's turns left for the Mac. */
  notes?: Record<string, CloudNote>;
  /** The newest source seq seen per workspace generation. */
  sources: Record<string, number>;
  outOfDate: boolean;
  updatedAt: number;
};

export type CloudDigestFact = {
  id: string;
  workspaceId: string;
  /** S3b: 'started by an assistant' when a chat's owner becomes a connector grant (§17.3 "created while you were away"). */
  fact: 'turn completed' | 'turn failed' | 'turn stopped' | 'archived' | 'waits on the person' | 'started by an assistant' | 'sent you a note';
  /** With a note only: what a cloud agent wrote with `notify_orchestrator`. Untrusted text. */
  noteId?: string; chatId?: string; note?: string;
  // `chatId` is on turn and question facts too: whose worker it is decides who is woken (lead-wake.ts).
};

const DOC_KINDS = new Set(['artifact', 'schema']);

const SOURCE_ID = /^(ws_[A-Za-z0-9_-]+):([A-Za-z0-9_-]+):(\d+)$/;

function rowFor(rows: Record<string, CloudRow>, workspaceId: string, at: number): CloudRow {
  rows[workspaceId] ??= { workspaceId, title: '', machine: null, lifecycle: 'live', setup: null, chats: {}, asks: {}, sources: {}, outOfDate: false, updatedAt: at };
  return rows[workspaceId]!;
}

function chatFor(row: CloudRow, chatId: string): CloudChatView {
  row.chats[chatId] ??= { chatId, turn: null, archived: false, owner: null, queued: 0 };
  return row.chats[chatId]!;
}

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');

const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);

/** Newest last, one per id, so many at most. */
const upsert = <T extends { id: string }>(list: T[] | undefined, item: T, max: number): T[] => [...(list ?? []).filter((x) => x.id !== item.id), item].slice(-max);

/**
 * A presented document or a note for the orchestrator: ids only, never a title
 * or text, which stay in the chat (cloud-docs.ts). A note is the Lead's to
 * hear; a document is not.
 */
function applyShown(c: CloudChatView, b: Record<string, unknown>, id: string, workspaceId: string): CloudDigestFact | null {
  const doc = obj(b.presented);
  if (doc && typeof doc.id === 'string' && DOC_KINDS.has(String(doc.kind))) {
    c.docs = upsert(c.docs, { id: str(doc.id, 100), kind: doc.kind as CloudDocKind }, 10);
  }
  const note = obj(b.note);
  if (!note || typeof note.id !== 'string') return null;
  const noteId = str(note.id, 100);
  c.notes = upsert(c.notes, { id: noteId, reason: note.reason === 'input-required' ? 'input-required' : 'blocked' }, 3);
  // Never from a chat an outside assistant started (§26.3).
  return c.owner?.startsWith('connector:') ? null : { id, workspaceId, fact: 'sent you a note', chatId: c.chatId, noteId };
}

/** The host's notice of an undelivered first message, or its end. */
function applyUnsent(row: CloudRow, value: unknown): void {
  const u = obj(value);
  const chatId = str(u?.chatId, 128);
  if (!u || !chatId) return;
  if (u.gone === true) return void delete row.unsent?.[chatId];
  const opId = str(u.opId, 128);
  // The journal says which message, not its words (§26.1): a row that already has them keeps them.
  const had = row.unsent?.[chatId]?.opId === opId ? row.unsent[chatId] : undefined;
  (row.unsent ??= {})[chatId] = { chatId, opId, title: str(u.title) || had?.title || '', text: str(u.text, 200_000) || had?.text || '', ...(typeof u.startedBy === 'string' ? { startedBy: readAskedBy(u.startedBy) } : {}), at: typeof u.at === 'number' ? u.at : 0 };
}

/** An archived chat lists nothing: what it showed went with it. */
function forget(c: CloudChatView): void {
  delete c.docs;
  delete c.notes;
}

/** Apply one journal entry. Returns the Lead's fact for it, if it has one. Applying an entry twice is harmless. */
export function applyWorkspaceEntry(rows: Record<string, CloudRow>, e: JournalEntry): CloudDigestFact | null {
  const b = e.body ?? {};
  const workspaceId = typeof b.workspace === 'string' ? b.workspace : null;
  if (!workspaceId) return null;
  const row = rowFor(rows, workspaceId, e.at);
  // A backfill says nothing happened to the workspace: the list does not reorder.
  if (b.backfill !== true) row.updatedAt = Math.max(row.updatedAt, e.at);
  const src = SOURCE_ID.exec(e.id);
  if (src) {
    const [, , wgen, seqText] = src;
    const seq = Number(seqText);
    const last = row.sources[wgen!];
    if (last !== undefined && seq <= last) return null; // seen
    if ((last !== undefined && seq !== last + 1) || (last === undefined && Object.keys(row.sources).length > 0) || (last === undefined && seq !== 1)) row.outOfDate = true;
    row.sources[wgen!] = seq;
  }
  const chatId = str(b.chatId, 64);
  switch (e.kind) {
    case 'row':
      // A chat's auto title (its first message's opening) is not the workspace's title (S3b, §17.2), on the host or a client.
      if (typeof b.title === 'string' && b.autoTitle !== true) row.title = str(b.title);
      if (chatId && typeof b.title === 'string') {
        chatFor(row, chatId).title = str(b.title);
        delete chatFor(row, chatId).titleDue;
      } else if (chatId && b.autoTitle === true && !chatFor(row, chatId).title) chatFor(row, chatId).titleDue = true;
      // A Stop took messages out of the queue.
      if (chatId && typeof b.queued === 'number') chatFor(row, chatId).queued = b.queued;
      if (typeof b.machine === 'string') row.machine = str(b.machine, 40);
      if (typeof b.machineId === 'string' && b.machineId) row.machineId = str(b.machineId, 80);
      if (typeof b.repo === 'string' && b.repo) row.repo = str(b.repo);
      if (typeof b.branch === 'string' && b.branch) row.branch = str(b.branch);
      if (typeof b.harness === 'string' && b.harness) row.harness = str(b.harness, 40);
      if (isWorkspaceKind(b.kind)) row.kind = b.kind;
      if (typeof b.promptAutomation === 'string') row.promptAutomation = b.promptAutomation.slice(0, 64);
      if (typeof b.askedBy === 'string') row.startedBy ??= readAskedBy(b.askedBy);
      // Set once, by the chat's first message (§26.3): nothing later changes who started it.
      if (chatId && typeof b.startedBy === 'string') chatFor(row, chatId).startedBy ??= readAskedBy(b.startedBy);
      if (typeof b.setup === 'string') row.setup = str(b.setup, 40);
      if (typeof b.upgrade === 'boolean') row.upgrade = b.upgrade;
      if (typeof b.lead === 'string' && b.lead) row.lead = str(b.lead);
      if (b.kept === true) row.kept = true;
      else if (b.kept === false) delete row.kept;
      if (b.forMac === true) row.forMac = true;
      else if (b.forMac === false) delete row.forMac;
      if (b.returned === true) row.returned = true;
      else if (b.returned === false) delete row.returned;
      if (b.archiving === true && row.lifecycle === 'live') row.lifecycle = 'archiving';
      applyUnsent(row, b.unsent);
      return chatId ? applyShown(chatFor(row, chatId), b, e.id, workspaceId) : null;
    case 'send': {
      if (!chatId) return null;
      const c = chatFor(row, chatId);
      if (b.queued === true) c.queued += 1;
      if (typeof b.planMode === 'boolean') c.planMode = b.planMode;
      return null;
    }
    case 'turn': {
      if (!chatId) return null;
      const c = chatFor(row, chatId);
      const state = str(b.state, 20);
      if (state === 'running' && c.queued > 0 && c.turn && c.turn.turnId !== b.turnId) c.queued -= 1;
      c.turn = { turnId: str(b.turnId, 40), state };
      // Only a workspace that honours Plan mode says whether it is on.
      if (typeof b.planMode === 'boolean') c.planMode = b.planMode;
      const fact = state === 'done' ? 'turn completed' : state === 'failed' ? 'turn failed' : state === 'stopped' || state === 'killed' ? 'turn stopped' : null;
      return fact ? { id: e.id, workspaceId, fact, chatId } : null;
    }
    case 'archived':
      if (chatId) {
        const chat = chatFor(row, chatId);
        chat.archived = true;
        forget(chat);
        return null;
      }
      if (b.final === true) {
        Object.values(row.chats).forEach(forget);
        row.lifecycle = 'archived';
        return { id: e.id, workspaceId, fact: 'archived' };
      }
      row.lifecycle = 'archiving';
      return null;
    case 'owner': {
      const owner = typeof b.owner === 'string' ? str(b.owner) : null;
      if (chatId) chatFor(row, chatId).owner = owner;
      // S3b (§17.3): the Lead learns, as a fact with an origin and never a name, that an assistant started work here.
      return owner?.startsWith('connector:') ? { id: e.id, workspaceId, fact: 'started by an assistant' } : null;
    }
    case 'ask': {
      const askId = str(b.askId, 64);
      if (!askId) return null;
      const content = readTurnAsk(b.content);
      row.asks[askId] = { askId, chatId, header: str(b.header, 200), options: Array.isArray(b.options) ? (b.options as unknown[]).map((o) => str(o, 100)).slice(0, 8) : [], ...(content ? { content } : {}), resolvedBy: null, answer: null, at: e.at, resolvedAt: null };
      return { id: e.id, workspaceId, fact: 'waits on the person', ...(chatId ? { chatId } : {}) };
    }
    case 'ask-resolved': {
      const askId = str(b.askId, 64);
      if (!askId) return null;
      // Kept even when the question's own entry is gone (journal retention): the answer must not be lost (S2d review 12).
      const ask = (row.asks[askId] ??= { askId, chatId, header: '', options: [], resolvedBy: null, answer: null, at: e.at, resolvedAt: null });
      if (!ask.resolvedBy) Object.assign(ask, { resolvedBy: str(b.by, 100) || 'unknown', answer: str(b.answer, 200) || null, resolvedAt: e.at, ...(b.withdrawn === true ? { withdrawn: true } : {}) });
      // Nothing left to sign: a row does not keep every question it ever showed.
      delete ask.content;
      return null;
    }
    case 'note': {
      const note = parseNote(b, e.at);
      if (!note) return null;
      row.notes = keepNotes({ ...row.notes, [note.noteId]: note });
      return { id: e.id, workspaceId, fact: 'waits on the person' };
    }
    default:
      return null;
  }
}

/** An open ask, a note or an unsent notice that a device holds only the ids of (§26.1) would be a blank card. */
export const askHasText = (a: CloudAskView) => Boolean(a.resolvedBy || a.content || a.header || a.options.length);

/**
 * Rows to show: archived ones go, an ask, a note or an unsent notice waits for
 * its text, and asks already answered elsewhere leave Needs you (their note
 * stays on the row).
 */
export function visibleRows(rows: Record<string, CloudRow>): CloudRow[] {
  return Object.values(rows)
    .filter((r) => r.lifecycle !== 'archived')
    .map((r) => {
      const notes = Object.entries(r.notes ?? {});
      const unsent = Object.entries(r.unsent ?? {});
      if (Object.values(r.asks).every(askHasText) && notes.every(([, n]) => n.text) && unsent.every(([, u]) => u.text)) return r;
      const asks = Object.fromEntries(Object.entries(r.asks).filter(([, a]) => askHasText(a)));
      return { ...r, asks, ...(r.notes ? { notes: Object.fromEntries(notes.filter(([, n]) => n.text)) } : {}), ...(r.unsent ? { unsent: Object.fromEntries(unsent.filter(([, u]) => u.text)) } : {}) };
    });
}

/** "Answered on your phone at 10:42", for an ask a device other than this one answered. */
export function answeredText(ask: CloudAskView, labels: Record<string, string>, me: string, at: (ms: number) => string): string | null {
  if (!ask.resolvedBy || ask.resolvedBy === me || ask.withdrawn) return null;
  const label = labels[ask.resolvedBy];
  const where = label ? (/phone/i.test(label) ? 'on your phone' : `on ${label}`) : 'on another device';
  return `Answered ${where}${ask.resolvedAt ? ` at ${at(ask.resolvedAt)}` : ''}${ask.answer ? `: ${ask.answer}` : ''}`;
}
