import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readThread, updateThread } from '../store/thread-store.js';
import type { ThreadCloud } from '../types/thread-cloud.js';
import { copyAsks, copyChatIds, copyKey, copyWorking } from './cloud-copies.js';
import { cloudLinks } from './cloud-led.js';
import { stalledNote } from './lead/lead-views.js';
import type { LeadView } from './lead/mac-lead-types.js';
import { openNotes } from './mac-repo.js';
import { macCloudDir } from './mac-state.js';
import type { CloudNote } from './mac-note-wire.js';
import type { CloudAskView, CloudRow } from './workspace-rows.js';

/**
 * Which chat of this Mac each cloud copy is, and what the cloud is doing with
 * it (docs/system/self-hosted-cloud.md, "One entry per agent"). The answer is
 * written onto the chat's own record (`Thread.cloud`), so every surface that
 * reads a chat's attention state sees it.
 */

/** What the rule needs of a chat here. */
export type MacCopyChat = { archived: boolean; running: boolean; worktreePath: string };

export type MacCloudCopies = {
  /** Copies that are a chat of this Mac and still in use, by thread id. */
  own: Map<string, { workspaceId: string; chatId: string; cloud: ThreadCloud | null }>;
  /**
   * Run-script notes no copy above shows: the cloud handed that work back or is done with it. The request stays with
   * the chat here, or it would be lost with the copy.
   */
  left: { threadId: string; workspaceId: string; chatId: string; noteId: string; reason: string; at: number }[];
  /** Chats no chat here stands for, as `workspaceId/chatId`: the copy is the only one. */
  alone: Set<string>;
  /** Copies that are no one's entry and never ask: handed back, stopped, or their chat here is archived or deleted. */
  retired: Set<string>;
  /** Copies a chat here stands for, in use or not: remembered, so one whose chat is deleted is not taken for cloud-only. */
  here: Set<string>;
};

const line = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 200);
const scriptAsk = (note: CloudNote) => line(`Asks to run ${note.script} on this Mac`);

function askText(a: CloudAskView): string {
  const c = a.content;
  const asked = c?.kind === 'question' ? c.questions[0]?.question : c?.kind === 'permission' ? c.title : c?.kind === 'plan' ? 'Approve the plan' : a.header;
  return line(asked || a.header || 'A question in your cloud');
}

export function macCloudCopies(input: {
  rows: Record<string, CloudRow>;
  /** `cloudLinks()`: chats the cloud runs that this Mac shows as its own, by thread id. */
  links: Record<string, { workspaceId: string; chatId: string }>;
  chat: (threadId: string) => MacCopyChat | null;
  /** The cloud took this checkout over (F11) and has not given it back. */
  leads: (worktreePath: string) => boolean;
  /** Notes still waiting on this Mac (C5). */
  notes: (row: CloudRow) => CloudNote[];
  /** Why work started in this workspace keeps failing to come back. */
  failing?: (workspaceId: string) => string | undefined;
  /** Copies that have had a chat here (`here`, from earlier passes). */
  had?: ReadonlySet<string>;
}): MacCloudCopies {
  const out: MacCloudCopies = { own: new Map(), left: [], alone: new Set(), retired: new Set(), here: new Set() };
  const linked = new Map(Object.entries(input.links).map(([threadId, l]) => [copyKey(l.workspaceId, l.chatId), threadId]));
  const newest = new Map<string, number>();
  // A chat taken over keeps its id; one this Mac took on from the cloud is linked.
  const threadOf = (row: CloudRow, chatId: string) => linked.get(copyKey(row.workspaceId, chatId)) ?? (input.chat(chatId) ? chatId : null);
  const open = (threadId: string) => input.chat(threadId)?.archived === false;
  for (const row of Object.values(input.rows)) {
    const ids = row.lifecycle === 'archived' || (row.returned && !row.kept) ? [] : copyChatIds(row);
    for (const chatId of Object.keys(row.chats)) if (!ids.includes(chatId)) out.retired.add(copyKey(row.workspaceId, chatId));
    // Handed back or not: its chat here may be gone by the next time it is in use.
    for (const chatId of new Set([...ids, ...Object.keys(row.chats)])) if (input.chat(threadOf(row, chatId) ?? '')) out.here.add(copyKey(row.workspaceId, chatId));
    const notes = ids.length ? input.notes(row) : [];
    // Said once, on the first chat here: it is the workspace's work that is not back.
    let failing = ids.length ? input.failing?.(row.workspaceId) : undefined;
    for (const [i, chatId] of ids.entries()) {
      const key = copyKey(row.workspaceId, chatId);
      const link = linked.get(key);
      const threadId = threadOf(row, chatId);
      if (!threadId) {
        // Its chat here was deleted, or aged out of History: as dead as when it was archived.
        (input.had?.has(key) ? out.retired : out.alone).add(key);
        continue;
      }
      const thread = input.chat(threadId);
      if (!thread || thread.archived) {
        out.retired.add(key);
        continue;
      }
      const asks = copyAsks(row, chatId);
      const working = copyWorking(row, chatId) || Boolean(link && thread.running);
      if (!link && !(working || input.leads(thread.worktreePath) || (row.kept && asks.length > 0))) {
        out.retired.add(key);
        continue;
      }
      // A note whose chat the row does not list is the first chat's to show.
      const note = notes.find((n) => n.chatId === chatId || (i === 0 && !ids.includes(n.chatId)));
      const kind = asks[0]?.content?.kind;
      const waits: Pick<ThreadCloud, 'waits' | 'reason'> & { at?: number } = asks[0]
        ? { waits: kind === 'plan' || kind === 'permission' ? kind : 'question', reason: askText(asks[0]), at: asks[0].at }
        : note
          ? { waits: 'script', reason: scriptAsk(note), at: note.at }
          : failing
            ? { waits: 'return', reason: line(failing) }
            : row.upgrade && i === 0
            ? { waits: 'update', reason: 'Cannot run until your cloud host is upgraded' }
            : {};
      failing = undefined;
      const { at, ...why } = waits;
      const cloud: ThreadCloud | null =
        working || waits.waits
          ? { workspaceId: row.workspaceId, chatId, ...(working ? { working: true as const } : {}), ...why, at: new Date(at ?? row.updatedAt).toISOString() }
          : null;
      // Two copies of one chat: the one doing something, else the newer.
      const had = out.own.get(threadId);
      if (had && (had.cloud ? !cloud : !cloud && (newest.get(threadId) ?? 0) >= row.updatedAt)) continue;
      newest.set(threadId, row.updatedAt);
      out.own.set(threadId, { workspaceId: row.workspaceId, chatId, cloud });
    }
  }
  // After every copy is placed: what a note's own copy does not show goes to a chat here, without the cloud.
  for (const row of Object.values(input.rows)) {
    if (row.lifecycle === 'archived') continue;
    const ids = row.returned && !row.kept ? [] : copyChatIds(row);
    for (const note of input.notes(row)) {
      const home = ids.includes(note.chatId) ? note.chatId : ids[0];
      if (home && out.alone.has(copyKey(row.workspaceId, home))) continue;
      const shown = home ? out.own.get(threadOf(row, home) ?? '') : undefined;
      if (shown?.workspaceId === row.workspaceId && shown.chatId === home) continue;
      const chatId = [note.chatId, ...ids, ...Object.keys(row.chats)].find((id) => open(threadOf(row, id) ?? ''));
      if (!chatId) continue;
      out.left.push({ threadId: threadOf(row, chatId)!, workspaceId: row.workspaceId, chatId, noteId: note.noteId, reason: scriptAsk(note), at: note.at });
    }
  }
  return out;
}

/** A cloud-made return that keeps failing (mac-handback.ts `unfinished`). */
type Stalled = readonly { path: string; why: string; workspaceId: string }[];

/** Marks the failing returns a chat here says (`Thread.cloud`), so Needs you does not list them a second time. */
export function markOnChat(views: LeadView[], stalled: Stalled): LeadView[] {
  const said = new Set(Object.entries(cloudLinks()).flatMap(([id, link]) => ((readThread(id)?.status ?? 'archived') === 'archived' ? [] : [link.workspaceId])));
  const onChat = (v: LeadView) => v.pending && stalled.some((s) => said.has(s.workspaceId) && s.path === v.path && stalledNote(s.why) === v.note);
  return views.map((v) => (onChat(v) ? { ...v, onChat: true as const } : v));
}

/** This Mac's copies, from its saved rows, its links and its own chats. `leadViews`: the mirror's (F11). */
export function readMacCopies(dir: string, rows: Record<string, CloudRow> | null, leadViews: readonly { path: string; state: string }[], stalled: Stalled = []): MacCloudCopies {
  const bare = (path: string) => path.replace(/\/+$/, '');
  const taken = new Set(leadViews.flatMap((v) => (v.state === 'cloud' ? [bare(v.path)] : [])));
  const failing = new Map(stalled.map((s) => [s.workspaceId, stalledNote(s.why)]));
  return macCloudCopies({
    failing: (workspaceId) => failing.get(workspaceId),
    had: new Set(readWritten(dir).had),
    rows: rows ?? {},
    links: rows ? cloudLinks() : {},
    chat: (id) => {
      const t = readThread(id);
      return t ? { archived: t.status === 'archived', running: t.status === 'running' || t.status === 'queued', worktreePath: t.worktreePath } : null;
    },
    leads: (path) => taken.has(bare(path)),
    notes: (row) => openNotes(dir, row),
  });
}

/** What was last written, so clearing needs no pass over every chat, and other processes can read what was retired. */
type Written = { marked: string[]; retired: string[]; had: string[] };

const file = (dir: string) => join(dir, 'chat-cloud.json');

function readWritten(dir: string): Written {
  try {
    const got = JSON.parse(readFileSync(file(dir), 'utf8')) as Partial<Written>;
    return { marked: Array.isArray(got.marked) ? got.marked : [], retired: Array.isArray(got.retired) ? got.retired : [], had: Array.isArray(got.had) ? got.had : [] };
  } catch {
    return { marked: [], retired: [], had: [] };
  }
}

/** `workspaceId/chatId` of copies that are no one's entry: what the phone and the Lead's list leave out. */
export function retiredCloudCopies(dir = macCloudDir()): string[] {
  return readWritten(dir).retired;
}

/** Same state: the time alone is not a change, so a record is not rewritten every pass. */
const same = (a: ThreadCloud | null | undefined, b: ThreadCloud | null) =>
  (a?.workspaceId ?? null) === (b?.workspaceId ?? null) && a?.chatId === b?.chatId && a?.working === b?.working && a?.here === b?.here && a?.waits === b?.waits && a?.reason === b?.reason;

/** Put each chat's cloud state on its record, and take it off those the cloud is done with. True when something changed. */
export function writeChatCloud(dir: string, copies: MacCloudCopies): boolean {
  const before = readWritten(dir);
  const want = new Map([...copies.own].flatMap(([id, own]) => (own.cloud ? [[id, own.cloud] as const] : [])));
  for (const { threadId, workspaceId, chatId, reason, at } of copies.left) {
    const had = want.get(threadId);
    if (had?.waits) continue;
    const ask = { waits: 'script' as const, reason, at: new Date(at).toISOString() };
    // Another copy may still be working on the chat: then it keeps the Cloud mark.
    want.set(threadId, had ? { ...had, ...ask } : { workspaceId, chatId, here: true, ...ask });
  }
  let changed = false;
  for (const id of new Set([...before.marked, ...want.keys()])) {
    const thread = readThread(id);
    const next = want.get(id) ?? null;
    if (!thread || same(thread.cloud, next)) continue;
    updateThread(id, { cloud: next });
    changed = true;
  }
  // `had` only grows: a pass with no rows yet must not forget it.
  const after: Written = { marked: [...want.keys()].sort(), retired: [...copies.retired].sort(), had: [...new Set([...before.had, ...copies.here])].sort() };
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file(dir)}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(after)}\n`, { mode: 0o600 });
    renameSync(tmp, file(dir));
  }
  return changed;
}
