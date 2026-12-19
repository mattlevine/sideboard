import { updateThread } from '../store/thread-store.js';
import { threadsSharingWorktree } from '../threads/chat-tabs.js';
import type { Thread } from '../types/thread.js';
import { threadPrChecksFailedPatch } from './pr-merge-archive.js';
import { getPrHeadSha } from './worktree.js';

/**
 * Write one CI read to every live chat on the checkout (`fallback` when none is
 * found). A failure also records the head commit those checks ran on: the CI
 * alert is keyed by (PR, head SHA) (docs/system/attention.md). Returns that SHA.
 */
export async function persistPrChecksRead(opts: {
  worktreePath: string;
  fallback: Thread | null;
  cwd: string;
  selector: string;
  failed: boolean;
}): Promise<string | null> {
  let headSha: string | null = null;
  if (opts.failed) {
    try {
      headSha = await getPrHeadSha(opts.cwd, opts.selector);
    } catch {
      headSha = null;
    }
  }
  const siblings = threadsSharingWorktree(opts.worktreePath);
  const targets = siblings.length > 0 ? siblings : opts.fallback ? [opts.fallback] : [];
  for (const thread of targets) {
    const patch = threadPrChecksFailedPatch(thread, opts.failed, headSha);
    if (Object.keys(patch).length === 0) continue;
    try {
      updateThread(thread.id, patch);
    } catch {
      // A chat removed mid-read; the next read writes the rest.
    }
  }
  return headSha;
}
