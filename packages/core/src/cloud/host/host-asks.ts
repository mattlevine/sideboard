import { readTurnAsk } from '../turn-ask.js';
import { applyWorkspaceEntry, type CloudRow } from '../workspace-rows.js';
import type { CloudHost } from './cloud-host.js';
import { noteChatEvent } from './host-chats.js';
import { resolveWorkspaceCards } from './host-journal-ops.js';
import type { JournalEntry, JournalKind } from './host-journal.js';
import { mirrorState } from './host-mirror-ops.js';
import { hashName } from './host-mirror-store.js';
import { fillNotes, forgetNotes, sealNote } from './host-notes.js';
import { carriesAutoTitle, fillTitles, forgetTitles, sealTitle } from './host-titles.js';
import type { HostWorkspaces } from './host-workspaces.js';

/**
 * What a cloud turn asks never enters the cloud host's journal
 * (docs/system/self-hosted-cloud.md §26.1): the journal is plaintext and Lock
 * keeps it. An ask is journaled as ids. Its header, choices and content are
 * kept in one encrypted file per chat, under the mirror key, so Lock deletes
 * them; they also go when the ask is answered or taken back (expired
 * included), and with their chat or workspace. An answer's words are held in
 * memory only. Devices get the text on the rows the host serves them.
 */

type Kept = { header: string; options: string[]; content?: unknown };
type Chat = Record<string, Kept>;

/** Answers still in memory, so another device can say what was picked. */
const ANSWERS = 200;
const answers = new WeakMap<HostWorkspaces, Map<string, string>>();

/** Lock: the answers still in memory go too. */
export const forgetAnswers = (w: HostWorkspaces): boolean => answers.delete(w);

const dirOf = (workspaceId: string) => `asks/${hashName(workspaceId)}`;
const fileOf = (workspaceId: string, chatId: string) => `${dirOf(workspaceId)}/${hashName(chatId)}`;
const filesOf = (w: HostWorkspaces) => mirrorState(w.host).mirror.files;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

function kept(w: HostWorkspaces, file: string): Chat {
  try {
    return filesOf(w).json<Chat>(file) ?? {};
  } catch {
    w.host.say('the copy of a chat’s questions could not be read');
    return {};
  }
}

function remember(w: HostWorkspaces, key: string, answer: string): void {
  const map = answers.get(w) ?? new Map<string, string>();
  answers.set(w, map.set(key, answer));
  if (map.size > ANSWERS) map.delete(map.keys().next().value!);
}

/**
 * The body the journal keeps for one event: for an ask, its ids only. Keeps or
 * deletes the text as the event says. Call it before the append, so a journaled
 * ask never lacks its text.
 */
export function sealAsks(w: HostWorkspaces, workspaceId: string, kind: string, body: Record<string, unknown>): Record<string, unknown> {
  const chatId = str(body.chatId, 64);
  if (kind === 'archived') filesOf(w).remove(chatId ? fileOf(workspaceId, chatId) : dirOf(workspaceId));
  if (kind === 'note') return sealNote(w, workspaceId, body);
  if (kind === 'row') return sealTitle(w, workspaceId, body);
  // Why a prompt run could not be made is a model's words: the journal keeps which run it was, and that it could not.
  if (kind === 'turn' && body.promptRun) {
    const { run, cannot, loud } = body.promptRun as { run?: unknown; cannot?: unknown; loud?: unknown };
    return { ...body, promptRun: { run, ...(cannot ? { cannot: 'it could not do its work' } : {}), ...(loud === 'words' || loud === 'none' ? { loud } : {}) } };
  }
  if (kind !== 'ask' && kind !== 'ask-resolved') return body;
  const askId = str(body.askId, 64);
  const file = fileOf(workspaceId, chatId);
  const chat = kept(w, file);
  if (kind === 'ask') {
    const row = w.rows[workspaceId];
    // Nothing is kept for a chat or a workspace that has been archived.
    if (askId && (row?.lifecycle ?? 'live') === 'live' && !row?.chats[chatId]?.archived) {
      const options = Array.isArray(body.options) ? body.options.slice(0, 8).map((o) => str(o, 100)) : [];
      chat[askId] = { header: str(body.header, 200), options, ...(body.content !== undefined ? { content: body.content } : {}) };
      // Past the mirror's cap too: a question nobody can read holds its turn.
      filesOf(w).writeJson(file, chat, true);
    }
    return { chatId, askId };
  }
  if (chat[askId]) {
    delete chat[askId];
    if (Object.keys(chat).length) filesOf(w).writeJson(file, chat, true);
    else filesOf(w).remove(file);
  }
  const withdrawn = body.withdrawn === true;
  if (!withdrawn && typeof body.answer === 'string') remember(w, `${workspaceId}:${askId}`, body.answer.slice(0, 200));
  return { chatId, askId, by: str(body.by, 100), ...(withdrawn ? { withdrawn } : {}) };
}

const TEXT = ['header', 'options', 'content', 'answer'];
const carriesText = (e: JournalEntry) =>
  typeof e.body.workspace === 'string' && (((e.kind === 'ask' || e.kind === 'ask-resolved') && TEXT.some((k) => k in e.body)) || (e.kind === 'note' && Boolean(e.body.text)) || (e.kind === 'row' && carriesAutoTitle(e.body)));

/**
 * Releases up to 0.1.399 journaled what a turn asked and the words of its notes
 * for the Mac, and releases before this a chat's auto title. Once, at start: the text of open asks and of notes moves to the
 * encrypted files, and none of it stays in the journal. The events are gone
 * through in order, so one answered or archived since keeps nothing.
 */
export function sealOldAsks(w: HostWorkspaces): void {
  if (!w.host.journal.all().some(carriesText)) return;
  w.host.journal.redact((e) => {
    const { workspace, ...body } = e.body;
    if (typeof workspace !== 'string') return null;
    if (carriesText(e)) return { ...sealAsks(w, workspace, e.kind, body), workspace };
    if (e.kind === 'archived') {
      sealAsks(w, workspace, e.kind, body);
      forgetNotes(w, workspace, str(body.chatId, 64));
      forgetTitles(w, workspace, str(body.chatId, 64));
    }
    return null;
  });
  w.host.audit('journal-asks-sealed', {});
}

type Listener = (workspaceId: string, kind: JournalKind, body: Record<string, unknown>) => void;

const listeners = new WeakMap<CloudHost, Set<Listener>>();

/** Hear each fact as it is journaled, with its body as the workspace sent it. */
export function onJournaled(host: CloudHost, listener: Listener): void {
  listeners.set(host, (listeners.get(host) ?? new Set()).add(listener));
}

/**
 * One fact about a workspace into the journal (an ask as ids), then onto the
 * host's rows and its copies of the chats. The one way such a fact is written.
 */
export function journalSealed(w: HostWorkspaces, workspaceId: string, kind: JournalKind, body: Record<string, unknown>, id?: string): void {
  const entry = w.host.journal.append(kind, { ...sealAsks(w, workspaceId, kind, body), workspace: workspaceId }, id);
  applyWorkspaceEntry(w.rows, entry);
  noteChatEvent(w, workspaceId, kind, body); // an archived workspace keeps no chat copy
  for (const listener of listeners.get(w.host) ?? []) listener(workspaceId, kind, body);
  if (kind !== 'archived') return;
  // Not in `sealAsks`: a lost machine's replacement keeps its notes for the Mac, which point at pushed commits.
  forgetNotes(w, workspaceId, str(body.chatId, 64));
  forgetTitles(w, workspaceId, str(body.chatId, 64));
  if (!str(body.chatId, 64)) resolveWorkspaceCards(w.host, workspaceId);
}

/** The rows devices read: notes, auto titles and open asks with their text again, and the answers still in memory. `rows` are copies. */
export function withSealedText(w: HostWorkspaces, rows: CloudRow[]): CloudRow[] {
  fillNotes(w, rows);
  fillTitles(w, rows);
  const chats = new Map<string, Chat>();
  const chatAt = (file: string) => chats.get(file) ?? chats.set(file, kept(w, file)).get(file)!;
  for (const row of rows) {
    for (const ask of Object.values(row.asks)) {
      if (ask.resolvedBy) {
        if (!ask.withdrawn) ask.answer ??= answers.get(w)?.get(`${row.workspaceId}:${ask.askId}`) ?? null;
        continue;
      }
      const text = chatAt(fileOf(row.workspaceId, ask.chatId))[ask.askId];
      if (!text) continue;
      ask.header ||= text.header;
      if (ask.options.length === 0) ask.options = text.options;
      const content = readTurnAsk(text.content);
      if (content) ask.content ??= content;
    }
  }
  return rows;
}
