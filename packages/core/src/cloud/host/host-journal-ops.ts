import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASKS_FROM_ROWS, UNSENT_BESIDE_JOURNAL, WORDS_BESIDE_JOURNAL, type AppMessage } from '../channel.js';
import { toB64url } from '../encoding.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { cardTexts, carriesWords, forgetCardText, sealCard, withCardWords, wordless } from './host-card-text.js';
import { type JournalEntry, pageItems, type Cursor } from './host-journal.js';
import { pushOf } from './host-push.js';

/**
 * Journal operations on the cloud host (docs/system/self-hosted-cloud.md
 * §18.2, §19.1 R1), step 5 of the reconnect order:
 *
 * - `resume { cursor }` → `journal-page { gen, entries, more }` frames, paced
 *   at 4 per second per session so one device catching up cannot starve
 *   another; or `snapshot-required { reason }`.
 * - `snapshot` → `snapshot-page { boundary, part, last, rows, openAsks }`.
 *   The boundary and its contents are read in one synchronous step, which is
 *   the journal's append lock; every page carries the same boundary.
 * - `journal-ack { seq }`: status only ("last synced").
 *
 * Also the stack's own cards (`ask` / `ask-resolved`): a persistent registry,
 * re-raised for each boot because an answer is bound to the boot it was made in.
 */

function paced(host: CloudHost, channel: string, row: HostSessionRow, frames: Record<string, unknown>[]): void {
  const session = row.session;
  let i = 0;
  const next = () => {
    if (session.closed || !host.sessions.has(channel) || i >= frames.length) return;
    host.reply(channel, frames[i++]!);
    if (i < frames.length) setTimeout(next, host.journalPageMs).unref?.();
  };
  next();
}

function parseCursor(raw: unknown): Cursor | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  return typeof c.gen === 'string' && typeof c.seq === 'number' && typeof c.hash === 'string' ? { gen: c.gen, seq: c.seq, hash: c.hash } : null;
}

export function handleJournalOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const journal = host.journal;
  if (message.type === 'journal-ack') {
    const head = journal.head?.seq ?? 0;
    const seq = typeof message.seq === 'number' ? Math.min(message.seq, head) : -1;
    if (seq >= 0) journal.ack(row.client!, seq);
    host.reply(channel, { type: 'journal-acked', seq });
    return;
  }
  if (message.type === 'snapshot') {
    // One synchronous read: no append can land between the boundary and the rows it describes.
    const boundary = journal.head ?? { gen: journal.gen, seq: 0, hash: '' };
    // What a device had not read when `redact` chained the journal again: its entries still say what happened, for the Lead's digest.
    const since = message.cursor ? parseCursor(message.cursor) : null;
    const missed = since && journal.redactedFrom(since.gen) ? journal.all().filter((e) => e.seq > since.seq && typeof e.body.workspace === 'string') : [];
    // The stack's open cards, and S2's workspace rows, as of the boundary (same synchronous step), paged under the caps.
    const words = cardTexts(host, openCards(host));
    const items = [
      ...journal.openAsks().filter((ask) => typeof ask.body.workspace !== 'string').map((ask) => ({ t: 'ask' as const, ask: withCardWords(ask, words) })),
      // Copies as of the boundary: pages paced out later never carry a later change (S2d review 11).
      ...(host.workspace?.rows() ?? []).map((r) => ({ t: 'row' as const, row: structuredClone(r) })),
      ...missed.map((entry) => ({ t: 'missed' as const, entry })),
    ];
    const pages = pageItems(items);
    const frames = (pages.length ? pages : [[]]).map((page, part, all) => ({
      type: 'snapshot-page',
      boundary,
      part,
      last: part === all.length - 1,
      rows: page.flatMap((p) => (p.t === 'row' ? [p.row] : [])),
      openAsks: page.flatMap((p) => (p.t === 'ask' ? [p.ask] : [])),
      missed: page.flatMap((p) => (p.t === 'missed' ? [p.entry] : [])),
    }));
    paced(host, channel, row, frames);
    return;
  }
  if (message.type === 'archive-fetch') {
    // A device keeping an archiving workspace's chat record (pool-archive.ts): records and their hash.
    const id = typeof message.workspaceId === 'string' ? message.workspaceId : '';
    if (!host.workspace) return host.reply(channel, { type: 'archive-records', workspaceId: id, error: 'no workspaces on this host' });
    const offset = typeof message.offset === 'number' && Number.isSafeInteger(message.offset) && message.offset >= 0 ? message.offset : 0;
    void host.workspace.archive(id, offset).then((r) => host.reply(channel, { type: 'archive-records', ...r, workspaceId: id }));
    return;
  }
  if (message.type === 'workspace-row') {
    // A row a device marked out of date: the host's current view of it, or null when it is gone.
    const id = typeof message.workspaceId === 'string' ? message.workspaceId : '';
    host.reply(channel, { type: 'workspace-row', workspaceId: id, row: host.workspace?.rows().find((r) => r.workspaceId === id) ?? null });
    return;
  }
  // resume
  const raw = message.cursor;
  const cursor = raw === null || raw === undefined ? null : parseCursor(raw);
  const check = raw !== null && raw !== undefined && !cursor ? ({ ok: false, reason: 'unknown-gen' } as const) : journal.check(cursor);
  if (!check.ok) {
    host.reply(channel, { type: 'snapshot-required', reason: check.reason });
    return;
  }
  journal.ack(row.client!, check.after);
  const session = row.session;
  const level = session.caps?.journal ?? 0;
  // An undelivered first message's notice, not its end.
  const notice = (body: JournalEntry['body']) => Boolean(body.unsent) && !(body.unsent as { gone?: unknown }).gone;
  // What this app would show without its words: an ask, a note or an unsent notice of a workspace, or an open sealed card.
  const blank = (e: JournalEntry, cards: Record<string, CardSpec>) =>
    typeof e.body.workspace === 'string'
      ? (e.kind === 'ask' && level < ASKS_FROM_ROWS) || (e.kind === 'note' && level < WORDS_BESIDE_JOURNAL) || (level < UNSENT_BESIDE_JOURNAL && notice(e.body))
      : e.kind === 'ask' && level < WORDS_BESIDE_JOURNAL && Boolean(cards[String(e.body.askId)]?.display?.sealed);
  let at = check.after;
  const next = () => {
    if (session.closed || !host.sessions.has(channel)) return;
    const cards = openCards(host);
    // An older app would build a blank ask, note, card or notice from the ids: it takes a snapshot, which carries the text.
    if (journal.all().some((e) => e.seq > at && blank(e, cards))) {
      host.reply(channel, { type: 'snapshot-required', reason: 'asks-in-rows' });
      return;
    }
    const entries = journal.after(at);
    const head = journal.head?.seq ?? 0;
    const last = entries[entries.length - 1];
    at = last ? last.seq : at;
    const more = at < head;
    // The words of the cards this page carries, which its entries do not hold (host-card-text.ts).
    const carried = entries.flatMap((e) => (e.kind === 'ask' && cards[String(e.body.askId)] ? [cards[String(e.body.askId)]!] : []));
    host.reply(channel, { type: 'journal-page', gen: journal.gen, entries, more, cardText: cardTexts(host, Object.fromEntries(carried.map((c) => [c.askId, c]))) });
    if (more) setTimeout(next, host.journalPageMs).unref?.();
  };
  next();
}

/**
 * A card the stack raises for a person's answer (S1: "Approve your cloud
 * host"; S3: `mcp-write`; S3b: connector consent). `fields` are exactly what a
 * device signs (§19.1 R5). `display` is what the card shows beside them (S3:
 * "Allow `<tool>` on `<server>`?" and the arguments summarized); it is never
 * signed, so nothing in it can change what an answer approves.
 */
export type CardSpec = { askId: string; kind: string; fields: Record<string, unknown>; display?: { title: string; detail?: string; origin?: 'workspace'; consent?: ConsentDisplay; sealed?: true } };

/**
 * S3b: what a `connector-consent` card shows beside its signed fields (§17.4):
 * three codes to match against the browser's, the redirect host, how the app
 * was identified (`cimd`: metadata fetched from an allowed host; `dcr`:
 * self-registered), its self-reported name, and the scopes and projects.
 */
export type ConsentDisplay = { codes: string[]; redirectHost: string; verification: 'cimd' | 'dcr'; clientName: string; scopes: string[]; projectNames: string[] };

/**
 * Cards that die with their boot instead of being raised again: an
 * `mcp-write` card, or a workspace's `merge` card (`origin: 'workspace'`),
 * holds an agent's call, and that request ended with the process (§2.5,
 * §2.6). The agent asks again in the new boot.
 */
// A consent card (S3b) is raised again: its pending /authorize is kept on disk until it expires (connector/auth.ts).
const BOOT_ONLY_KINDS = new Set(['mcp-write']);

const askBody = (host: CloudHost, card: CardSpec) => ({
  askId: card.askId,
  kind: card.kind,
  boot: host.boot,
  fields: card.fields,
  ...(card.display ? { display: card.display } : {}),
});

function cardsPath(host: CloudHost): string {
  return join(host.store.dir, 'cards.json');
}

export function openCards(host: CloudHost): Record<string, CardSpec> {
  const file = cardsPath(host);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, CardSpec>) : {};
}

function saveCards(host: CloudHost, cards: Record<string, CardSpec>): void {
  writeFileSync(cardsPath(host), `${JSON.stringify(cards)}\n`, { mode: 0o600 });
}

/**
 * A notice says which raise of its id it is (`fields.raised`). Ids are reused
 * (`spend-100-<month>`, after a raised budget), and a device dismisses the
 * raise, not the id. An open card keeps its stamp; a boot re-raises it as kept.
 */
function stamped(card: CardSpec, open: CardSpec | undefined): CardSpec {
  if (card.kind !== 'notice') return card;
  const raised = open ? open.fields.raised : toB64url(randomBytes(6));
  return raised === undefined ? card : { ...card, fields: { ...card.fields, raised } };
}

/** Raise a card for this boot. Its words are sealed first: neither file below holds them. A new one also pushes. */
export function raiseCard(host: CloudHost, card: CardSpec): void {
  const kept = sealCard(host, stamped(card, openCards(host)[card.askId]));
  const cards = openCards(host);
  saveCards(host, { ...cards, [kept.askId]: kept });
  host.journal.append('ask', askBody(host, kept));
  if (!(kept.askId in cards)) pushOf(host).card(kept.askId, kept.kind);
}

/** Resolve a card (answered, bound, or locked). The journal entry comes first: a receipt never claims an answer the journal lacks. */
export function resolveCard(host: CloudHost, askId: string, by: string, extra: Record<string, unknown> = {}): void {
  const cards = openCards(host);
  if (!(askId in cards)) return;
  delete cards[askId];
  host.journal.append('ask-resolved', { askId, by, ...extra });
  saveCards(host, cards);
  forgetCardText(host, askId);
}

/** A workspace being archived takes its MCP write, merge and archive cards with it. */
export function resolveWorkspaceCards(host: CloudHost, workspaceId: string): void {
  for (const card of Object.values(openCards(host))) {
    if ((card.fields.workspace ?? card.fields.workspaceId) === workspaceId && card.kind !== 'notice') resolveCard(host, card.askId, 'archived');
  }
}

/**
 * Releases up to 0.1.399 journaled and saved what a card said. Once, at boot:
 * the words of cards still open move to the encrypted files, and none stay in
 * the journal or `cards.json`.
 */
function sealOldCards(host: CloudHost): void {
  const cards = openCards(host);
  const open = Object.values(cards).filter(carriesWords);
  for (const card of open) cards[card.askId] = sealCard(host, card);
  if (open.length) saveCards(host, cards);
  const redacted = host.journal.redact((e) =>
    e.kind === 'ask' && typeof e.body.workspace !== 'string' && carriesWords(e.body) ? { ...e.body, display: wordless(e.body.display as NonNullable<CardSpec['display']>) } : null,
  );
  if (redacted || open.length) host.audit('journal-cards-sealed', {});
}

export function resolveCards(host: CloudHost, by: string): void {
  for (const askId of Object.keys(openCards(host))) resolveCard(host, askId, by);
}

/**
 * At boot: every card raised in an earlier boot expires there (an answer
 * signed for that boot can never apply) and is raised again for this boot.
 * An unbound host also raises "Approve your cloud host".
 */
export function raiseBootCards(host: CloudHost): void {
  sealOldCards(host);
  for (const ask of host.journal.openAsks()) {
    if (ask.body.boot !== host.boot) host.journal.append('ask-resolved', { askId: ask.body.askId, by: 'expired' });
  }
  const cards = openCards(host);
  for (const [askId, card] of Object.entries(cards)) {
    if (!BOOT_ONLY_KINDS.has(card.kind) && card.display?.origin !== 'workspace') continue;
    delete cards[askId];
    forgetCardText(host, askId);
  }
  if (host.binding !== 'bound' && !host.locked) cards['approve-host'] = { askId: 'approve-host', kind: 'approve-host', fields: {} };
  saveCards(host, cards);
  if (host.locked) return;
  for (const card of Object.values(cards)) host.journal.append('ask', askBody(host, card));
}
