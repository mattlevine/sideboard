import type { SecretRef } from './client/client-state.js';
import { forgetCloudMcpGrant, steadyMcpRevision } from './mac-mcp.js';
import { readMacCloudState, updateMacCloudState } from './mac-state.js';

/**
 * What this Mac pushed: the version and the local revision it came from. Never
 * a value, nor a hash of one (T12k). `localRevision` is the exact reference
 * recorded (an MCP push's includes its one-off grant part), so the reply and
 * the outbox event record it once.
 */
export type Pushed = Record<string, { version: number; revision: string; localRevision?: string; cloudOnly?: boolean }>;

export function readPushed(dir?: string): Pushed {
  return (readMacCloudState(dir).stack?.pushed ?? {}) as Pushed;
}

/**
 * Record what the host stored from one push. Idempotent by revision: the same
 * push may be recorded from its reply and from its event. `force`: a re-push
 * of the same revision (S2b's cloud-only confirmation) is a new version.
 * `cloudOnly`: the person's §2.5 mark, kept with the record.
 */
export function recordPushed(refs: SecretRef[], stored: string[], dir: string, opts: { force?: boolean; cloudOnly?: (id: string) => boolean } = {}): void {
  updateMacCloudState((s) => {
    const pushed = { ...((s.stack?.pushed ?? {}) as Pushed) };
    for (const ref of refs) {
      // An MCP server is recorded without its grant part: the Mac forgets the cloud's grant once stored.
      const revision = ref.itemId.startsWith('mcp:') ? steadyMcpRevision(ref.localRevision) : ref.localRevision;
      if (!stored.includes(ref.itemId) || (!opts.force && (pushed[ref.itemId]?.localRevision ?? pushed[ref.itemId]?.revision) === ref.localRevision)) continue;
      pushed[ref.itemId] = { version: (pushed[ref.itemId]?.version ?? 0) + 1, revision, localRevision: ref.localRevision, cloudOnly: opts.cloudOnly?.(ref.itemId) === true };
    }
    return { ...s, stack: { ...(s.stack ?? {}), pushed } };
  }, dir);
  for (const ref of refs) if (ref.itemId.startsWith('mcp:') && stored.includes(ref.itemId)) forgetCloudMcpGrant(ref, dir);
}
