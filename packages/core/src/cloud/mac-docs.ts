import { cloudDocsIn, type CloudDoc } from './cloud-docs.js';
import type { CloudClient } from './client/cloud-client.js';
import { readWorkspacePage } from './client/queue-client.js';

/** How many pages back a document is looked for. Older than the newest needs the machine running. */
const PAGES = 5;

/**
 * The Mac reads one document a cloud chat presented, from the chat's pages on
 * the cloud host, as the phone does (docs/system/self-hosted-cloud.md §26.1).
 * Reading wakes nothing.
 */
export function macCloudDocs(client: () => CloudClient | null) {
  return {
    async read(workspaceId: string, chatId: string, docId: string): Promise<{ ok: true; doc: CloudDoc } | { ok: false; reason: string }> {
      const to = client();
      if (!to?.role) return { ok: false, reason: 'Your cloud host is not connected.' };
      try {
        let before: number | undefined;
        for (let i = 0; i < PAGES; i++) {
          const read = await readWorkspacePage(to, workspaceId, chatId, before);
          if (!read) break;
          const doc = cloudDocsIn(read.page.messages).find((d) => d.id === docId);
          if (doc) return { ok: true, doc };
          if (read.page.from <= 0) break;
          before = read.page.from;
        }
        return { ok: false, reason: 'This Mac cannot read that far back. An older document needs the workspace running.' };
      } catch {
        return { ok: false, reason: 'Your cloud host is not reachable.' };
      }
    },
  };
}
