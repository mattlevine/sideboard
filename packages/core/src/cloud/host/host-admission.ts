import { isKnownLogKind, type KnownLogKind } from '../revocation-log.js';
import { RELAY_FEATURE_LOG_KINDS_OPEN, type CloudPushKind } from '../../relay/cloud-protocol.js';

/**
 * The cloud host's admission contract (docs/system/self-hosted-cloud.md
 * §19.1 R4). Every entry point asks it first: E2E operations, outbox replay,
 * and later the connector's endpoints (S3b) and workspace launches (S2).
 *
 * States: `booting → hold → serving → (draining) → stopped`, and `locked`,
 * which is terminal. It fails closed: an unknown kind, or any state but
 * `serving`, is denied, except that `hold` admits the steps a device needs to
 * attest (handshake, log `sync`, `attest`, `audit`) and `draining` admits only
 * the completion of work already admitted.
 */

export type HostState = 'booting' | 'hold' | 'serving' | 'draining' | 'stopped' | 'locked';

export const ADMISSION_KINDS = [
  'handshake',
  // The owner binding: part of the pairing handshake (§2.3), so a fresh host in hold can be approved.
  'pairing',
  'sync',
  'attest',
  'audit',
  'status',
  'resume',
  'op',
  'op-status',
  'connector',
  'workspace-launch',
  // S3: a request to the MCP broker on 8791, and minting an MCP launch bearer.
  'mcp',
] as const;
export type AdmissionKind = (typeof ADMISSION_KINDS)[number];

export type Admission = { allow: true } | { allow: false; reason: string; retryAfter?: number };

const IN_HOLD = new Set<AdmissionKind>(['handshake', 'pairing', 'sync', 'attest', 'audit']);

export function admission(state: HostState, kind: string, opts: { admitted?: boolean } = {}): Admission {
  if (!(ADMISSION_KINDS as readonly string[]).includes(kind)) return { allow: false, reason: `unknown operation kind: ${kind}` };
  const k = kind as AdmissionKind;
  switch (state) {
    case 'serving':
      return { allow: true };
    case 'hold':
      return IN_HOLD.has(k) ? { allow: true } : { allow: false, reason: 'held: waiting for one of your devices', retryAfter: 30 };
    case 'draining':
      return opts.admitted ? { allow: true } : { allow: false, reason: 'draining: finishing work already admitted', retryAfter: 30 };
    case 'booting':
      return { allow: false, reason: 'booting', retryAfter: 5 };
    case 'stopped':
      return { allow: false, reason: 'stopped' };
    case 'locked':
      return { allow: false, reason: 'locked' };
  }
}

/**
 * What a host may ask the relay to push in each state. Held, it says only its
 * fixed "waiting" sentence, which releases nothing and opens nothing; its cards
 * wait until a device has attested.
 */
export function pushAllowed(state: HostState, kind: CloudPushKind): boolean {
  if (kind === 'waiting') return state === 'hold';
  return state === 'serving' || state === 'draining';
}

/**
 * The owner Mac's heartbeat counts as work already admitted: a draining host
 * that refused it would pause a Mac that is online (§25.3). So does its
 * automations' beat and claim, or it would hold a firing for the same reason.
 */
export const isHeartbeat = (type: string): boolean =>
  ['lead-beat', 'lead-stopped', 'automation-beat', 'automation-stopped', 'automation-claim'].includes(type);

/** What an E2E message asks admission for. Anything not listed is an unknown kind, and denied. */
export function admissionKindOf(type: string): string {
  switch (type) {
    case 'bind':
    case 'bind-commit':
      return 'pairing';
    case 'sync':
    // Lock's operation only merges its log entry (a log merge): it works in hold.
    case 'lock':
      return 'sync';
    case 'attest':
      return 'attest';
    case 'audit':
    case 'audit-continue':
      return 'audit';
    case 'status':
      return 'status';
    case 'resume':
    case 'snapshot':
    case 'journal-ack':
    case 'workspace-row':
    case 'archive-fetch':
    // F12: reading the mirrored list and chats; writing them.
    case 'mirror-list':
    case 'mirror-page':
    // C10: the messages waiting for the Mac, and a cloud chat's page (waking nothing).
    case 'mirror-queue':
    case 'workspace-page':
    // What the host holds of the Mac's automations, and their state going back.
    case 'automation-list':
    // F17: what the host raised about the automations.
    case 'automation-alerts':
    case 'automation-alert':
    case 'automation-state':
      return 'resume';
    case 'op':
    case 'mirror-part':
    case 'mirror-queue-set':
    case 'automation-part':
    // F11: the owner Mac's heartbeat, and its word that it stopped.
    case 'lead-beat':
    case 'lead-stopped':
    // And the work coming back to it.
    case 'lead-take':
    case 'lead-part':
    case 'lead-done':
    // F17: the owner Mac's automations' beat, and its claim before each firing.
    case 'automation-beat':
    case 'automation-stopped':
    case 'automation-claim':
    // And a device's answer to an alert.
    case 'automation-alert-act':
      return 'op';
    case 'op-status':
      return 'op-status';
    default:
      return `unknown:${type}`;
  }
}

/** The HTTP answer a local service (the connector child, S3b) gives when admission denies. */
export function deniedResponse(denied: { reason: string; retryAfter?: number }, state: HostState): { status: 503; headers: Record<string, string>; body: string } {
  const body =
    state === 'locked' ? 'Your cloud host is locked.' : state === 'hold' ? 'Your cloud host is waiting for one of your devices.' : `Your cloud host is not serving (${state}).`;
  return { status: 503, headers: { 'Retry-After': String(denied.retryAfter ?? 3600), 'Content-Type': 'text/plain' }, body };
}

/**
 * §19.1 R3's enforcement rule: a host serves a feature only if it enforces
 * every revocation kind the feature depends on, and its relay preserves
 * unknown kinds. Assistants (§17) depend on `revoke-connector`.
 */
export const FEATURE_NEEDS: Record<'connector', KnownLogKind[]> = { connector: ['revoke-connector'] };
export const RELAY_LOG_KINDS_OPEN = RELAY_FEATURE_LOG_KINDS_OPEN;

export function featureAllowed(
  feature: keyof typeof FEATURE_NEEDS,
  host: { logKinds: readonly string[] },
  relayFeatures: readonly string[],
): { ok: true } | { ok: false; why: string } {
  const missing = FEATURE_NEEDS[feature].filter((k) => !host.logKinds.includes(k) || !isKnownLogKind(k));
  if (missing.length > 0) return { ok: false, why: `this cloud host does not enforce ${missing.join(', ')}; run sideboard cloud upgrade on your Mac first` };
  if (!relayFeatures.includes(RELAY_LOG_KINDS_OPEN)) return { ok: false, why: 'your relay does not preserve new log kinds (log-kinds-open); upgrade the relay first' };
  return { ok: true };
}

/** The connector child's lifecycle (S3b runs it; S1 defines it): `off → starting → serving → draining → stopped`. */
export type ConnectorState = 'off' | 'starting' | 'serving' | 'draining' | 'stopped';

export function connectorTarget(host: HostState, opts: { assistantsOn: boolean; featureOk: boolean; childReady: boolean }): ConnectorState {
  if (host === 'locked' || host === 'stopped') return 'stopped';
  if (!opts.assistantsOn || !opts.featureOk) return 'off';
  if (host === 'booting') return 'off';
  if (host === 'draining') return 'draining';
  // In hold the child runs, and every forwarded request is answered 503 by the host's admission.
  return opts.childReady ? 'serving' : 'starting';
}

/** A host that is not serving, for callers that only need the yes or no. */
export function isHeld(host: { admission(kind: string): Admission }): boolean {
  return !host.admission('connector').allow;
}

/** What a later local HTTP service (the connector child, S3b) answers when admission denies: 503 with Retry-After. */
export function holdResponse(host: { admission(kind: string): Admission; hostState: HostState }): ReturnType<typeof deniedResponse> | null {
  const decision = host.admission('connector');
  return decision.allow ? null : deniedResponse(decision, host.hostState);
}
