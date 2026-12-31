import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { refreshRows } from './client/client-journal.js';
import { keepArchiveCopy } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { resolveLeadAgent } from '../store/lead-agent.js';
import { wakeCloudLeads } from './lead-wake.js';
import type { CloudNote } from './mac-note-wire.js';
import { macCloudCopies, type MacCloudCopies } from './mac-chat-cloud.js';
import { copyKey, copyWorking } from './cloud-copies.js';
import { openNotes } from './mac-repo.js';
import { recordCloudSyncEvents } from '../store/orchestrator-sync.js';
import { CLOUD_NOTES } from '../store/orchestrator-sync-file.js';
import { macCloudDocs } from './mac-docs.js';
import { answeredText, visibleRows, type CloudDigestFact, type CloudRow } from './workspace-rows.js';

/**
 * What the owner Mac does with cloud workspace rows after each catch-up
 * (docs/system/self-hosted-cloud.md §18.3):
 * - rows marked out of date are fetched again;
 * - a cloud worker's news wakes its Lead (lead-wake.ts); the other facts go to
 *   the Lead's digest. Each once by source event id, and they leave the queue
 *   in the same save (structured facts only, §17.3);
 * - an archiving workspace's chat record is written durably here
 *   (`~/.sideboard/cloud/archive/<workspace>.json`, 0600, fsynced) and only
 *   then acknowledged, so the host may delete its volume (T12j).
 */

export function archivePath(dir: string, workspaceId: string): string {
  return join(dir, 'archive', `${workspaceId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

function writeDurable(path: string, body: string): void {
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

/**
 * The queued facts ready for the Lead. A note's text is read from its chat (the
 * journal has none), each workspace's newest few only; `spent` leave unsaid. A
 * note whose chat cannot be read yet waits for the next round.
 */
async function withNotes(client: CloudClient, queue: CloudDigestFact[]): Promise<{ ready: CloudDigestFact[]; spent: string[] }> {
  const ready: CloudDigestFact[] = [];
  const spent: string[] = [];
  const count = new Map<string, number>();
  const docs = macCloudDocs(() => client);
  for (const fact of [...queue].reverse()) {
    if (!fact.noteId || !fact.chatId) {
      ready.unshift(fact);
      continue;
    }
    const n = (count.get(fact.workspaceId) ?? 0) + 1;
    count.set(fact.workspaceId, n);
    if (n > CLOUD_NOTES) {
      spent.push(fact.id);
      continue;
    }
    const read = await docs.shown(fact.workspaceId, fact.chatId, { notes: [fact.noteId] });
    if (!read.ok) continue;
    const note = read.notes.find((x) => x.id === fact.noteId)?.message;
    ready.unshift(note ? { ...fact, note } : fact);
  }
  return { ready, spent };
}

export async function processCloudRows(client: CloudClient, opts: { dir: string; leadId?: () => string | null }): Promise<{ refreshed: number; digested: number; archived: string[] }> {
  let refreshed = 0;
  try {
    refreshed = await refreshRows(client as unknown as Parameters<typeof refreshRows>[0]);
  } catch {
    // retried after the next catch-up
  }
  let digested = 0;
  const queue = client.state.digestQueue ?? [];
  const lead = (opts.leadId ?? (() => resolveLeadAgent()?.id ?? null))();
  if (queue.length > 0) {
    // Only what was delivered leaves the queue; a failed write or the cap keeps the rest (§18.3).
    const { ready, spent } = await withNotes(client, queue);
    // A worker's news wakes its own Lead; the rest waits in the digest of the person's Lead.
    const woken = await wakeCloudLeads(ready, client.state.rows ?? {}, client.device?.publicKey ?? '');
    const held = new Set(lead ? recordCloudSyncEvents(lead, ready.filter((f) => !woken.has(f.id))) : []);
    digested = held.size;
    // Read again: facts may have queued while a note was fetched.
    client.state.digestQueue = (client.state.digestQueue ?? []).filter((f) => !held.has(f.id) && !woken.has(f.id) && !spent.includes(f.id));
    client.save();
  }
  const archived: string[] = [];
  for (const row of Object.values(client.state.rows ?? {}) as CloudRow[]) {
    if (row.lifecycle !== 'archiving') continue;
    const done = await keepArchiveCopy(client, row.workspaceId, async (records, hash) => {
      mkdirSync(join(opts.dir, 'archive'), { recursive: true, mode: 0o700 });
      // Whose run chats these are, so those not home yet still come (automation/mac-run-chats.ts).
      const whose = row.promptAutomation ? { promptAutomation: row.promptAutomation } : {};
      writeDurable(archivePath(opts.dir, row.workspaceId), `${JSON.stringify({ workspaceId: row.workspaceId, ...whose, hash, records, keptAt: Date.now() })}\n`);
    }).catch(() => null);
    if (done?.deleted) archived.push(row.workspaceId);
  }
  return { refreshed, digested, archived };
}

export { visibleRows };

/**
 * `own`: by chat id, the chat of this Mac that copy is; its cards belong there.
 * `alone`: chats with none, for which the row is the only entry; `working`: those of them a turn is running in.
 */
export type BoardRow = CloudRow & { answered: Record<string, string>; waitingNotes: CloudNote[]; own: Record<string, string>; alone: string[]; working: string[] };

/**
 * Rows the desktop shows something of (handed-back, stopped and chatless copies
 * are left out, with their questions, unless a note for this Mac is still open),
 * with "Answered on your phone at …" for asks another device answered, and the
 * notes still waiting here (C5).
 */
export function boardRows(
  rows: Record<string, CloudRow>,
  labels: Record<string, string>,
  me: string,
  dir: string,
  // Left out: no chat of this Mac stands for any of them.
  copies: MacCloudCopies = macCloudCopies({ rows, links: {}, chat: () => null, leads: () => false, notes: (r) => openNotes(dir, r) }),
): BoardRow[] {
  const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const mine = new Map<string, Record<string, string>>();
  for (const [threadId, c] of copies.own) mine.set(c.workspaceId, { ...mine.get(c.workspaceId), [c.chatId]: threadId });
  // A row with none of these is only here for a note left behind: nothing else of it is shown.
  const inUse = new Set(mine.keys());
  for (const l of copies.left) mine.set(l.workspaceId, { [l.chatId]: l.threadId, ...mine.get(l.workspaceId) });
  return visibleRows(rows).flatMap((r): BoardRow[] => {
    const own = mine.get(r.workspaceId) ?? {};
    const prefix = copyKey(r.workspaceId, '');
    const alone = [...copies.alone].flatMap((k) => (k.startsWith(prefix) ? [k.slice(prefix.length)] : []));
    if (alone.length === 0 && Object.keys(own).length === 0) return [];
    const used = (chatId: string) => !copies.retired.has(copyKey(r.workspaceId, chatId));
    const asks = Object.fromEntries(Object.entries(r.asks).filter(([, a]) => used(a.chatId)));
    return [{
      ...r,
      ...(inUse.has(r.workspaceId) || alone.length ? {} : { upgrade: false, setup: null, chats: {} }),
      asks,
      own,
      alone,
      working: alone.filter((chatId) => copyWorking(r, chatId)),
      // All of them: a request for this Mac is not lost because the chat that made it is archived or handed back.
      waitingNotes: openNotes(dir, r),
      answered: Object.fromEntries(
        Object.values(asks).flatMap((a) => {
          const text = answeredText(a, labels, me, clock);
          return text ? [[a.askId, text]] : [];
        }),
      ),
    }];
  });
}
