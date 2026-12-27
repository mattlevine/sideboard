import type { AppMessage } from '../channel.js';
import { journalHash, journalIdValid, type JournalEntry } from '../op-envelope.js';
import type { CloudClientState, HostCard } from './client-state.js';
import { readTurnAsk } from '../turn-ask.js';
import { applyWorkspaceEntry, type CloudRow } from '../workspace-rows.js';

/**
 * Catch-up from the cloud host's journal (docs/system/self-hosted-cloud.md
 * §18.2, §19.1 R1), step 5 of the reconnect order, after the log, the
 * attestation and the audit chain, which never depend on it.
 *
 * - `resume { cursor: {gen, seq, hash} }` → `journal-page` frames until
 *   `more: false`, or `snapshot-required { reason }`.
 * - Each entry must chain from the cursor (same `gen`, next `seq`, its
 *   `prevHash` the cursor's hash, its own hash recomputed). Anything else ends
 *   the session; the cursor is never moved past what was verified.
 * - A page's entries and the cursor advance are saved together. Applying an
 *   entry twice by `id` is harmless (cards are replaced by `askId`).
 * - The snapshot (`snapshot-page`s sharing one `boundary`) replaces the open
 *   cards and moves the cursor to the boundary. It never moves the audit position.
 */

export type JournalClient = {
  state: CloudClientState;
  save(): void;
  send(message: Record<string, unknown>): void;
  request(message: Record<string, unknown>, replyTypes: string[], timeoutMs?: number): Promise<AppMessage>;
  /** Journal frames (and the end of the session) while a catch-up runs. */
  journalPage: ((message: AppMessage) => void) | null;
  emit(event: { kind: 'journal'; seqs: number[]; head: number | null }): void;
  /** Leave the channel after a frame that does not verify. */
  abandon(reason: string): void;
};

export type CatchUpResult = { path: 'pages' | 'snapshot'; applied: number; snapshotReason?: string };

/** What a card shows beside its signed fields (S3: "Allow `<tool>` on `<server>`?"); never signed. */
function displayOf(raw: unknown): HostCard['display'] | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (typeof d.title !== 'string') return null;
  const consent = consentOf(d.consent);
  // `origin` tells a workspace's own merge card from an assistant's (mcp-asks.ts).
  return { title: d.title.slice(0, 200), ...(typeof d.detail === 'string' ? { detail: d.detail.slice(0, 400) } : {}), ...(d.origin === 'workspace' ? { origin: 'workspace' as const } : {}), ...(consent ? { consent } : {}) };
}

/** A card's words come beside its journal page: the journal holds none of them (§26.1). A snapshot's cards already have them. */
function fillCards(state: CloudClientState, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const texts = raw as Record<string, unknown>;
  state.cards = state.cards.map((c) => {
    if (c.resolvedBy || !c.display || !Object.hasOwn(texts, c.askId)) return c;
    const display = displayOf({ ...c.display, ...(texts[c.askId] as Record<string, unknown>) });
    return display ? { ...c, display } : c;
  });
}

/** S3b: a consent card's display (never signed): exactly three codes, the redirect host, how the app was identified, its own name. */
function consentOf(raw: unknown): NonNullable<HostCard['display']>['consent'] | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const strs = (v: unknown, max: number, n: number) => (Array.isArray(v) && v.length <= n && v.every((x) => typeof x === 'string' && x.length <= max) ? (v as string[]) : null);
  const codes = strs(c.codes, 16, 3);
  if (!codes || codes.length !== 3 || typeof c.redirectHost !== 'string' || typeof c.clientName !== 'string') return null;
  if (c.verification !== 'cimd' && c.verification !== 'dcr') return null;
  return {
    codes,
    redirectHost: c.redirectHost.slice(0, 253),
    verification: c.verification,
    clientName: c.clientName.slice(0, 80),
    scopes: strs(c.scopes, 64, 8) ?? [],
    projectNames: strs(c.projectNames, 80, 64) ?? [],
  };
}

function card(e: JournalEntry): HostCard {
  return {
    askId: String(e.body.askId),
    kind: String(e.body.kind ?? ''),
    boot: typeof e.body.boot === 'string' ? e.body.boot : null,
    fields: (e.body.fields as Record<string, unknown>) ?? {},
    ...(displayOf(e.body.display) ? { display: displayOf(e.body.display)! } : {}),
    seq: e.seq,
    resolvedBy: null,
  };
}

const DIGEST_SEEN = 2000;

/**
 * The journal carries an ask's ids only (F2, §26.1), and a note for the Mac, an
 * unsent first message or a chat's auto title without its words: what was asked, answered or
 * written comes with the host's current row, which it keeps out of the journal.
 * The saved row says what is still missing, so a failed fetch is tried again.
 */
async function fillText(client: JournalClient, timeoutMs = 10_000): Promise<void> {
  const wants = (r: CloudRow) =>
    r.lifecycle === 'live' &&
    (Object.values(r.asks).some((a) => (a.resolvedBy ? a.answerDue : !a.content)) ||
      Object.values(r.notes ?? {}).some((n) => !n.text && !r.chats[n.chatId]?.archived) ||
      Object.values(r.unsent ?? {}).some((u) => !u.text) ||
      Object.values(r.chats).some((c) => c.titleDue));
  let filled = false;
  const asked = new Set<string>();
  for (const { workspaceId } of Object.values(client.state.rows ?? {}).filter(wants)) {
    const reply = await client.request({ type: 'workspace-row', workspaceId }, ['workspace-row'], timeoutMs);
    const fresh = reply.row as CloudRow | null;
    const row = client.state.rows?.[workspaceId];
    // Replies match by type only: another workspace's row is left for the next pass.
    if (!row || (reply.workspaceId !== undefined && reply.workspaceId !== workspaceId)) continue;
    asked.add(workspaceId);
    if (fresh?.workspaceId !== workspaceId) continue;
    for (const from of Object.values(fresh.notes ?? {})) {
      const note = row.notes?.[from.noteId];
      if (!note || note.text || !from.text) continue;
      note.text = from.text;
      filled = true;
    }
    for (const from of Object.values(fresh.chats)) {
      const chat = row.chats[from.chatId];
      if (!chat?.titleDue || !from.title) continue;
      chat.title = from.title;
      delete chat.titleDue;
      filled = true;
    }
    for (const from of Object.values(fresh.unsent ?? {})) {
      const lost = row.unsent?.[from.chatId];
      if (!lost || lost.text || lost.opId !== from.opId || !from.text) continue;
      lost.title = from.title;
      lost.text = from.text;
      filled = true;
    }
    for (const from of Object.values(fresh.asks)) {
      const ask = row.asks[from.askId];
      if (!ask) continue; // not in this device's journal yet: its entry brings it
      if (ask.resolvedBy) {
        ask.answer ??= from.answer;
        ask.header ||= from.header;
      } else if (!from.resolvedBy) {
        ask.header ||= from.header;
        if (ask.options.length === 0) ask.options = from.options;
        const content = readTurnAsk(from.content);
        if (content) ask.content = content;
      }
      filled = true;
    }
  }
  // Asked once per answer or title: a host that no longer holds one (it restarted, or locked) has nothing more to say.
  for (const chat of Object.values(client.state.rows ?? {}).flatMap((r) => (asked.has(r.workspaceId) ? Object.values(r.chats) : []))) {
    if (!chat.titleDue) continue;
    delete chat.titleDue;
    filled = true;
  }
  for (const ask of Object.values(client.state.rows ?? {}).flatMap((r) => (asked.has(r.workspaceId) ? Object.values(r.asks) : []))) {
    if (!ask.answerDue) continue;
    delete ask.answerDue;
    filled = true;
  }
  if (!filled) return;
  client.save();
  client.emit({ kind: 'journal', seqs: [], head: null });
}

function apply(state: CloudClientState, e: JournalEntry): void {
  // S2: a workspace's entries build its row, and the Lead's facts queue with the same save as the cursor.
  if (typeof e.body?.workspace === 'string') {
    state.rows ??= {};
    const fact = applyWorkspaceEntry(state.rows, e);
    const resolved = e.kind === 'ask-resolved' && e.body.withdrawn !== true ? state.rows[e.body.workspace]?.asks[String(e.body.askId)] : undefined;
    if (resolved && !resolved.answer) resolved.answerDue = true;
    const seen = new Set(state.digestSeen ?? []);
    if (fact && !seen.has(fact.id)) {
      state.digestQueue = [...(state.digestQueue ?? []), fact];
      state.digestSeen = [...(state.digestSeen ?? []), fact.id].slice(-DIGEST_SEEN);
    }
    return;
  }
  if (e.kind === 'ask') state.cards = [...state.cards.filter((c) => c.askId !== e.body.askId), card(e)];
  else if (e.kind === 'ask-resolved') {
    state.cards = state.cards.map((c) =>
      c.askId === e.body.askId && !c.resolvedBy ? { ...c, resolvedBy: String(e.body.by ?? 'unknown'), ...(e.body.decision ? { decision: String(e.body.decision) } : {}) } : c,
    );
  }
  // `owner`, the `log` and `audit` pointers, and kinds from a later release: kept for display, no state here.
}

/** Wait for journal frames until `done` says so; rejects when the session ends. */
function stream<T>(client: JournalClient, start: Record<string, unknown>, onFrame: (msg: AppMessage) => T | undefined, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.journalPage = null;
      reject(new Error('journal catch-up timed out'));
    }, timeoutMs);
    const end = (fn: () => void) => {
      clearTimeout(timer);
      client.journalPage = null;
      fn();
    };
    client.journalPage = (msg) => {
      if (msg.type === 'closed') return end(() => reject(new Error(String(msg.reason ?? 'session closed'))));
      try {
        const done = onFrame(msg);
        if (done !== undefined) end(() => resolve(done));
      } catch (err) {
        end(() => reject(err));
      }
    };
    client.send(start);
  });
}

export async function catchUp(client: JournalClient, timeoutMs = 30_000): Promise<CatchUpResult | { path: 'held' }> {
  const cursor = client.state.cursor;
  let applied = 0;
  const pages = await stream<{ ok: true } | { ok: false; reason: string } | { held: true }>(
    client,
    { type: 'resume', cursor },
    (msg) => {
      if (msg.type === 'held') return { held: true };
      if (msg.type === 'snapshot-required') return { ok: false, reason: String(msg.reason ?? '') };
      if (msg.type !== 'journal-page') return undefined;
      const entries = Array.isArray(msg.entries) ? (msg.entries as JournalEntry[]) : [];
      let at = client.state.cursor;
      const seqs: number[] = [];
      for (const e of entries) {
        const chains = at && e.gen === at.gen && e.seq === at.seq + 1 && e.prevHash === at.hash && journalIdValid(e) && journalHash(e) === e.hash;
        if (!chains) {
          client.abandon('a journal entry does not chain from this device’s cursor');
          throw new Error('a journal entry does not chain from this device’s cursor');
        }
        apply(client.state, e);
        at = { gen: e.gen, seq: e.seq, hash: e.hash };
        seqs.push(e.seq);
      }
      fillCards(client.state, msg.cardText);
      // The page and the cursor advance are one save.
      client.state.cursor = at;
      client.save();
      applied += entries.length;
      if (seqs.length) client.emit({ kind: 'journal', seqs, head: null });
      return msg.more === true ? undefined : { ok: true };
    },
    timeoutMs,
  );
  if ('held' in pages) return { path: 'held' };
  if (pages.ok) {
    if (client.state.cursor) await client.request({ type: 'journal-ack', seq: client.state.cursor.seq }, ['journal-acked']);
    // Retried at the next catch-up: the cursor has moved, and the rows say which asks still lack their text.
    await fillText(client).catch(() => {});
    return { path: 'pages', applied };
  }
  // The snapshot: every page carries the same boundary; nothing applies until the last arrives.
  let boundary: { gen: string; seq: number; hash: string } | null = null;
  const open: HostCard[] = [];
  const rows: Record<string, CloudRow> = {};
  const missed: JournalEntry[] = [];
  const got = await stream<'done' | 'held'>(
    client,
    // The cursor, so a host that chained its journal again can say what this device had not read.
    { type: 'snapshot', cursor: client.state.cursor },
    (msg) => {
      if (msg.type === 'held') return 'held';
      if (msg.type !== 'snapshot-page') return undefined;
      const b = msg.boundary as { gen: string; seq: number; hash: string };
      if (boundary && (b.gen !== boundary.gen || b.seq !== boundary.seq || b.hash !== boundary.hash)) {
        client.abandon('snapshot pages with different boundaries');
        throw new Error('snapshot pages with different boundaries');
      }
      boundary = b;
      for (const e of (msg.openAsks as JournalEntry[]) ?? []) open.push(card(e));
      for (const e of (msg.missed as JournalEntry[]) ?? []) if (typeof e?.body?.workspace === 'string') missed.push(e);
      for (const r of (Array.isArray(msg.rows) ? msg.rows : []) as CloudRow[]) if (r && typeof r.workspaceId === 'string') rows[r.workspaceId] = r;
      return msg.last === true ? 'done' : undefined;
    },
    timeoutMs,
  );
  if (got === 'held') return { path: 'held' };
  const ids = new Set(open.map((c) => c.askId));
  client.state.cards = [...client.state.cards.filter((c) => !ids.has(c.askId)).map((c) => (c.resolvedBy ? c : { ...c, resolvedBy: 'unknown' })), ...open];
  // Onto the rows as they stood at the cursor, for the Lead's facts only: the snapshot's rows replace them next.
  for (const e of missed) apply(client.state, e);
  // The snapshot's rows replace this device's, as of its boundary: a row it held that the host no longer has is gone.
  client.state.rows = rows;
  client.state.cursor = boundary!;
  client.save();
  client.emit({ kind: 'journal', seqs: [], head: boundary!.seq });
  await client.request({ type: 'journal-ack', seq: boundary!.seq }, ['journal-acked']);
  return { path: 'snapshot', applied: 0, snapshotReason: pages.reason };
}

/** A row marked out of date (a gap or a new workspace generation): fetch the host's current row and replace it. */
export async function refreshRows(client: JournalClient, timeoutMs = 10_000): Promise<number> {
  const stale = Object.values(client.state.rows ?? {}).filter((r) => r.outOfDate);
  for (const r of stale) {
    const reply = await client.request({ type: 'workspace-row', workspaceId: r.workspaceId }, ['workspace-row'], timeoutMs);
    // Replies match by type only: another workspace's row is left for the next pass.
    if (reply.workspaceId !== undefined && reply.workspaceId !== r.workspaceId) continue;
    const fresh = reply.row as CloudRow | null;
    client.state.rows ??= {};
    if (fresh) client.state.rows[r.workspaceId] = { ...fresh, outOfDate: false };
    else delete client.state.rows[r.workspaceId];
    client.save();
  }
  return stale.length;
}
