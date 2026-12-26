import { cloudDocsIn, cloudNotesIn, rowDocId, type CloudDoc, type CloudNote } from './cloud-docs.js';
import type { CloudClient } from './client/cloud-client.js';
import { readWorkspacePage } from './client/queue-client.js';
import type { ThreadMessage } from '../types/thread.js';

/** How many pages back a document or note is looked for. Older than the newest needs the machine running. */
const PAGES = 5;

export type CloudShownIds = { docs?: string[]; notes?: string[] };
export type CloudShownText = { ok: true; docs: CloudDoc[]; notes: CloudNote[] } | { ok: false; reason: string };

/**
 * The Mac reads what a cloud chat showed (its titles, documents and notes) from
 * the chat's pages on the cloud host, as the phone does
 * (docs/system/self-hosted-cloud.md §26.1). The journal holds ids only.
 * Reading wakes nothing.
 */
export function macCloudDocs(client: () => CloudClient | null) {
  return {
    async shown(workspaceId: string, chatId: string, want: CloudShownIds = {}): Promise<CloudShownText> {
      const to = client();
      if (!to?.role) return { ok: false, reason: 'Your cloud host is not connected.' };
      try {
        let messages: ThreadMessage[] = [];
        let before: number | undefined;
        for (let i = 0; i < PAGES; i++) {
          const read = await readWorkspacePage(to, workspaceId, chatId, before);
          if (!read) break;
          messages = [...read.page.messages, ...messages];
          if (read.page.from <= 0) break;
          before = read.page.from;
          // A log goes on from earlier pages, so it is read as far back as the rest may be.
          const docs = cloudDocsIn(messages);
          const notes = cloudNotesIn(messages);
          if ((want.docs ?? []).every((id) => docs.some((d) => rowDocId(d.id) === id && !d.log)) && (want.notes ?? []).every((id) => notes.some((n) => n.id === id))) break;
        }
        return { ok: true, docs: cloudDocsIn(messages), notes: cloudNotesIn(messages) };
      } catch {
        return { ok: false, reason: 'Your cloud host is not reachable.' };
      }
    },
  };
}
