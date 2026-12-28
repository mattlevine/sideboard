import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import type { ResumeStep } from '../../packages/core/src/cloud/client/client-resume';
import type { AuditBreak, OutboxOp } from '../../packages/core/src/cloud/client/client-state';
import type { PhoneMirrorView } from './phone-cloud-mirror';

/**
 * Why this phone has not reached its cloud host, in the person's words
 * (docs/system/self-hosted-cloud.md §25.7): what the row of a new chat says
 * instead of "Starting…" for as long as it is waiting. No React Native here.
 */

export const RELAY_SILENT = 'the relay did not answer';
export const RELAY_REFUSED = 'the relay did not accept this phone’s pairing for your cloud host';
export const HOST_NOT_LISTED = 'the relay does not list your cloud host';
export const HOST_OFFLINE = 'your cloud host is offline';
export const HOST_SILENT = 'your cloud host has not answered';
export const HOST_HELD = 'your cloud host is waiting for one of your devices to check in';
export const KEY_CHANGED = 'your cloud host’s key changed, so this phone did not connect';
/** The host's history no longer matches this phone's copy. Only removing the phone starts that copy over, with all it has not sent. */
export const AUDIT_MISMATCH =
  'your cloud host’s audit history doesn’t match this phone’s copy (it was rolled back or rewritten), so nothing is sent. Removing this phone in Settings → Cloud on your Mac and adding it again starts over, but this message and anything else not yet sent from this phone will be lost';
/** The host's own log no longer checks out, which every phone is told, a newly added one too (host-audit-ops.ts). */
export const AUDIT_DAMAGED = 'your cloud host’s own audit log is damaged, so nothing is sent. Removing this phone would not fix it, and would lose this message';

const auditWhy = (brk: AuditBreak | null): string => (brk?.reason === 'corrupt' ? AUDIT_DAMAGED : AUDIT_MISMATCH);

/** A message from the connection or from a queued operation, as a reason. */
const KNOWN: [RegExp, string][] = [
  [/^relay (unreachable|attach timed out|not connected|connection closed)$/, RELAY_SILENT],
  [/^(cloud host not found|sign in required|relay attach failed)$/, RELAY_REFUSED],
  [/^cloud host offline$/, HOST_OFFLINE],
  [/^(handshake|op|mirror-list|op-status) timed out$/, HOST_SILENT],
  [/^no open session$/, 'the connection to your cloud host closed'],
  [/^held$/, HOST_HELD],
];

/** A known cause in the person's words, else undefined. */
export const known = (message: string) => KNOWN.find(([re]) => re.test(message))?.[1];

const STEPS: Record<ResumeStep, string> = {
  connect: 'connecting',
  session: 'opening a session',
  sync: 'checking this phone’s record',
  attest: 'checking this phone’s record',
  audit: 'reading the audit log',
  journal: 'catching up',
  outbox: 'sending what was waiting',
};

/** A connection that failed: a known cause as it is, anything else with the step, so it can be reported. */
export function phoneConnectWhy(err: unknown, step: ResumeStep): string {
  const message = err instanceof Error ? err.message : String(err);
  return known(message) ?? `the connection to your cloud host failed while ${STEPS[step]} (${message})`;
}

/** A resume that ended without an error can still be unable to send. */
export function phoneSessionWhy(client: CloudClient): string | null {
  if (client.restricted) return auditWhy(client.state.auditBreak);
  if (!client.role) return 'the connection to your cloud host closed';
  return client.hold ? HOST_HELD : null;
}

/** Why a saved create or send is still queued; else what an older operation ahead of them waits on. */
export function phoneQueuedWhy(ops: OutboxOp[], createOpId: string, sendOpId: string): string | undefined {
  const mine = ops.find((o) => o.op.opId === createOpId) ?? ops.find((o) => o.op.opId === sendOpId);
  if (!mine) return undefined;
  const why = mine.why ?? ops.find((o) => o.op.target === mine.op.target)?.why;
  return why === undefined ? undefined : (known(why) ?? why);
}

/** Long enough for a new machine to start: past it, silence is said too. */
export const STARTING_QUIET_MS = 3 * 60_000;

/** What a new chat's row says while it has not started. `waiting`: its own reason; `blocked`: why the host is not reached. */
export function phoneStartingText(chat: { at: number; failed?: string; unsure?: true; waiting?: string }, blocked: string | undefined, now = Date.now()): string {
  if (chat.failed) return chat.unsure ? chat.failed : `Did not start: ${chat.failed}`;
  const why = blocked ?? chat.waiting ?? (now - chat.at >= STARTING_QUIET_MS ? 'no answer from your cloud host yet' : undefined);
  return why ? `Not started yet: ${why.replace(/\.$/, '')}.` : 'Starting in your cloud…';
}

/** Each new chat still starting, with what its create or message is queued on. */
export function withQueuedWhy(mirror: PhoneMirrorView, ops: OutboxOp[]): PhoneMirrorView {
  if (!mirror.starting) return mirror;
  return { ...mirror, starting: mirror.starting.map((c) => ({ ...c, waiting: phoneQueuedWhy(ops, c.createOpId, c.sendOpId) ?? c.waiting })) };
}
