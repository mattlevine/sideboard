import { randomBytes } from 'node:crypto';
import type { RemoteSocket } from '../remote/hub.js';
import type { AccountEventSink } from './account-events.js';
import { CloudEvidenceReads } from './cloud-evidence.js';
import { LOCK_NOTICE_MS } from './cloud-push.js';
import {
  CLOUD_BUSY,
  CLOUD_NOT_ATTACHED,
  CLOUD_SIGN_IN,
  MAX_CLOUD_CHANNELS,
  RELAY_FEATURE_CLOUD_PUSH,
  RELAY_FEATURE_CLOUD_ALERTS,
  parseCloudMessage,
  type CloudClientMessage,
  type CloudHostMessage,
  type CloudHostRow,
  type CloudRelayMessage,
} from './cloud-protocol.js';
import type { RelayCloudStore } from './cloud-store.js';
import { REMOTE_MAX_BUFFERED } from './server-util.js';

type LiveHost = { deviceId: string; accountId: string; socket: RemoteSocket };
type Attachment = {
  deviceId: string;
  channel: string;
  socket: RemoteSocket;
  accountId: string;
  /** What authorized it; checked again on every message and by the sweep. */
  credentials: { accountToken?: string; sessionTokens?: string[] };
};

/** Store work per client socket (append, list, attach, forget, evidence): at most this many per window. */
const COSTLY_PER_WINDOW = 30;
/**
 * A registered cloud host's own budget: ten times a client's. A host writes the
 * ledger on every append and fetches the log after each relay copy, so it needs
 * more than a client, but a compromised host must not flood the relay's store.
 */
const HOST_COSTLY_PER_WINDOW = 300;
const WINDOW_MS = 10_000;
const SWEEP_MS = 30_000;
/**
 * `cloud_frame` from one client: at most this many bytes per window, and none
 * while the host's send queue is past half the cut-off, so one attached
 * client cannot push the host's queue to the point where the relay drops it.
 */
const FRAME_BYTES_PER_WINDOW = 16 * 1024 * 1024;
const HOST_QUEUE_LIMIT = REMOTE_MAX_BUFFERED / 2;

function send(socket: RemoteSocket, msg: CloudRelayMessage): void {
  try {
    socket.send(JSON.stringify(msg));
  } catch {
    // closed
  }
}

/**
 * Routes one cloud host to several clients (docs/system/self-hosted-cloud.md
 * §5.1). Each attached client socket gets a channel id; the cloud host sees
 * `cloud_open` / `cloud_close` and tagged frames, and runs one E2E session per
 * channel. The relay never opens a frame. Attaching needs the account: a Mac
 * credential, or a phone session token for a Mac on the same account. That is
 * only a denial-of-service fence; the E2E handshake is what admits a client.
 */
export class CloudRelayHub {
  private readonly hosts = new Map<string, LiveHost>();
  private readonly hostBySocket = new Map<RemoteSocket, string>();
  private readonly attachments = new Map<RemoteSocket, Attachment>();
  private readonly channels = new Map<string, Attachment>();
  private readonly costly = new Map<RemoteSocket, { start: number; n: number }>();
  private readonly sweep: ReturnType<typeof setInterval>;
  private readonly evidence: CloudEvidenceReads;
  private readonly now: () => number;

  constructor(
    private readonly store: RelayCloudStore,
    private readonly opts: {
      onAuthorized?: (socket: RemoteSocket) => void;
      onLog?: (line: string) => void;
      /** The relay's public origin, which `cloud_evidence` signatures name (§19.1 R7). */
      relayOrigin?: () => string;
      /** Clock for tombstones and evidence challenges; tests move it. */
      now?: () => number;
      /** S3b: the last edge credential's expiry per cloud host, returned by `cloud_forget` (§17.5). */
      edgeExpiry?: import('./edge-expiry.js').EdgeExpiry;
      /** Pushes a host asks for and the phones that want them (cloud-push.ts). */
      push?: import('./cloud-push.js').CloudPush;
      onEvent?: AccountEventSink;
      /** Tests make these small. */
      timings?: { sweepMs?: number; windowMs?: number; costlyPerWindow?: number; hostCostlyPerWindow?: number; frameBytesPerWindow?: number; hostQueueLimit?: number };
    } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.windowMs = opts.timings?.windowMs ?? WINDOW_MS;
    this.costlyPerWindow = opts.timings?.costlyPerWindow ?? COSTLY_PER_WINDOW;
    this.hostCostlyPerWindow = opts.timings?.hostCostlyPerWindow ?? HOST_COSTLY_PER_WINDOW;
    this.frameBytesPerWindow = opts.timings?.frameBytesPerWindow ?? FRAME_BYTES_PER_WINDOW;
    this.hostQueueLimit = opts.timings?.hostQueueLimit ?? HOST_QUEUE_LIMIT;
    this.evidence = new CloudEvidenceReads(store, {
      relayOrigin: opts.relayOrigin ?? (() => ''),
      now: this.now,
      ...(opts.onLog ? { onLog: opts.onLog } : {}),
    });
    // An idle attachment whose credential was revoked is dropped too, not only on its next message.
    // A store error in the sweep is logged; it never escapes the timer and takes the relay down.
    // Each row on its own: one bad row (a store error) is logged and never skips the rest or the purge.
    const guarded = (fn: () => void) => {
      try {
        fn();
      } catch (err) {
        this.opts.onLog?.(`cloud relay error: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    this.sweep = setInterval(() => {
      for (const row of [...this.attachments.values()]) guarded(() => this.authorized(row));
      for (const host of [...this.hosts.values()]) {
        guarded(() => {
          if (this.store.device(host.deviceId)) return;
          if (this.store.hasAccount(host.accountId)) this.announceRemoval(host.deviceId, host.accountId, 'relay'); // not a deleted one
          this.forgotten(host.deviceId, 'This cloud host was removed from the account.');
        });
      }
      guarded(() => this.store.tombstones.purge(this.now()));
    }, opts.timings?.sweepMs ?? SWEEP_MS);
    this.sweep.unref?.();
  }

  stop(): void {
    clearInterval(this.sweep);
  }

  /** True when `raw` was a cloud message (handled here), false to pass it on. */
  handle(socket: RemoteSocket, raw: string): boolean {
    const msg = parseCloudMessage(raw);
    if (msg === null) return false;
    if (msg === 'invalid') {
      send(socket, { type: 'error', message: 'invalid cloud message' });
      return true;
    }
    try {
      // A registered cloud host (it proved its host secret) has its own, larger budget.
      if (msg.type !== 'cloud_frame' && !this.allowCostly(socket, this.hostBySocket.has(socket) ? this.hostCostlyPerWindow : this.costlyPerWindow)) {
        send(socket, { type: 'error', message: 'too many cloud requests; slow down' });
        return true;
      }
      if (msg.type === 'host_register') this.register(socket, msg);
      else if (this.hostBySocket.has(socket)) this.fromHost(socket, msg as CloudHostMessage);
      else if (msg.type === 'cloud_push') send(socket, { type: 'error', message: 'only a cloud host can push' });
      else this.fromClient(socket, msg as CloudClientMessage);
    } catch (err) {
      // A store failure (SQLite busy, disk) answers this socket and leaves the relay running.
      this.opts.onLog?.(`cloud relay error: ${err instanceof Error ? err.message : String(err)}`);
      send(socket, { type: 'error', message: 'cloud relay error' });
    }
    return true;
  }

  private readonly windowMs: number;
  private readonly costlyPerWindow: number;
  private readonly hostCostlyPerWindow: number;
  private readonly frameBytesPerWindow: number;
  private readonly hostQueueLimit: number;
  private readonly frameBytes = new Map<RemoteSocket, { start: number; n: number }>();

  private allowCostly(socket: RemoteSocket, limit: number): boolean {
    const now = Date.now();
    const row = this.costly.get(socket);
    if (!row || now - row.start > this.windowMs) {
      this.costly.set(socket, { start: now, n: 1 });
      return true;
    }
    row.n += 1;
    return row.n <= limit;
  }

  /** A client's frame to its host: within its byte budget, and only while the host is reading. */
  private allowFrame(socket: RemoteSocket, host: RemoteSocket, bytes: number): boolean {
    if ((host.bufferedAmount ?? 0) > this.hostQueueLimit) return false;
    const now = Date.now();
    const row = this.frameBytes.get(socket);
    if (!row || now - row.start > this.windowMs) {
      this.frameBytes.set(socket, { start: now, n: bytes });
      return true;
    }
    row.n += bytes;
    return row.n <= this.frameBytesPerWindow;
  }

  /** The attachment's credential still names its account, and the device is still that account's. */
  private authorized(row: Attachment): boolean {
    const device = this.store.device(row.deviceId);
    if (this.store.accountFor(row.credentials) === row.accountId && device?.accountId === row.accountId) return true;
    this.drop(row, 'sign in required');
    return false;
  }

  /** Remove a channel from routing for good and tell its client. */
  private drop(row: Attachment, reason: string): void {
    this.attachments.delete(row.socket);
    this.channels.delete(row.channel);
    send(row.socket, { type: 'cloud_closed', reason });
    const host = this.hosts.get(row.deviceId);
    if (host) send(host.socket, { type: 'cloud_close', channel: row.channel });
  }

  detachSocket(socket: RemoteSocket): void {
    this.costly.delete(socket);
    this.frameBytes.delete(socket);
    this.evidence.detach(socket);
    const deviceId = this.hostBySocket.get(socket);
    if (deviceId) {
      this.hostBySocket.delete(socket);
      if (this.hosts.get(deviceId)?.socket === socket) {
        this.hosts.delete(deviceId);
        for (const row of this.channels.values()) {
          if (row.deviceId === deviceId) send(row.socket, { type: 'cloud_host', online: false });
        }
      }
      return;
    }
    const attachment = this.attachments.get(socket);
    if (!attachment) return;
    this.attachments.delete(socket);
    this.channels.delete(attachment.channel);
    const host = this.hosts.get(attachment.deviceId);
    if (host) send(host.socket, { type: 'cloud_close', channel: attachment.channel });
  }

  /** Cloud hosts on an account, for `GET /remote/cloud` and `cloud_list`. */
  list(accountId: string): CloudHostRow[] {
    return this.store.devicesFor(accountId).map((row) => ({
      deviceId: row.deviceId,
      deviceLabel: row.deviceLabel,
      identityKey: row.identityKey,
      online: this.hosts.has(row.deviceId),
      ownerBound: this.store.ownerBound(row.deviceId) !== null,
      createdAt: row.createdAt,
    }));
  }

  /**
   * Call before forgetting a cloud host: the account's phones are told, and the
   * event recorded. A failure here never stops the forget.
   */
  announceRemoval(deviceId: string, accountId: string, reason: 'account' | 'lock' | 'relay'): void {
    try {
      this.opts.push?.notice('removed', deviceId, accountId);
    } catch (err) {
      this.opts.onLog?.(`cloud relay error: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.opts.onEvent?.('cloud_forgotten', { accountId, deviceId, reason });
  }

  /** Drop every socket for a cloud host the relay just forgot. */
  forgotten(deviceId: string, reason: string): void {
    this.opts.push?.forget(deviceId);
    const host = this.hosts.get(deviceId);
    if (host) {
      this.hosts.delete(deviceId);
      this.hostBySocket.delete(host.socket);
      send(host.socket, { type: 'error', message: reason });
      try {
        host.socket.close(4003, 'forgotten');
      } catch {
        // ignore
      }
    }
    for (const row of [...this.channels.values()]) {
      if (row.deviceId !== deviceId) continue;
      this.channels.delete(row.channel);
      this.attachments.delete(row.socket);
      send(row.socket, { type: 'cloud_closed', reason: 'forgotten' });
    }
  }

  private register(socket: RemoteSocket, msg: Extract<CloudHostMessage, { type: 'host_register' }>): void {
    const decision = this.store.register(msg);
    if (!decision.ok) {
      send(socket, { type: 'error', message: decision.message });
      return;
    }
    const prior = this.hosts.get(msg.deviceId);
    if (prior && prior.socket !== socket) {
      this.hostBySocket.delete(prior.socket);
      try {
        prior.socket.close(4002, 'replaced');
      } catch {
        // ignore
      }
    }
    this.hosts.set(msg.deviceId, { deviceId: msg.deviceId, accountId: decision.accountId, socket });
    this.hostBySocket.set(socket, msg.deviceId);
    this.opts.onAuthorized?.(socket);
    const features = this.opts.push ? { features: [RELAY_FEATURE_CLOUD_PUSH, RELAY_FEATURE_CLOUD_ALERTS] } : {};
    send(socket, { type: 'registered', deviceId: msg.deviceId, deviceLabel: decision.deviceLabel, ...features });
    for (const row of this.channels.values()) {
      if (row.deviceId !== msg.deviceId) continue;
      send(row.socket, { type: 'cloud_host', online: true });
      send(socket, { type: 'cloud_open', channel: row.channel });
    }
  }

  private fromHost(socket: RemoteSocket, msg: CloudHostMessage): void {
    const deviceId = this.hostBySocket.get(socket)!;
    switch (msg.type) {
      case 'cloud_frame': {
        const row = this.channels.get(msg.channel);
        if (row?.deviceId === deviceId) send(row.socket, { type: 'cloud_frame', frame: msg.frame });
        return;
      }
      case 'cloud_close': {
        // Closed means closed: the channel leaves routing, and its client attaches again for a new session.
        const row = this.channels.get(msg.channel);
        if (row?.deviceId !== deviceId) return;
        this.attachments.delete(row.socket);
        this.channels.delete(row.channel);
        send(row.socket, { type: 'cloud_closed', reason: msg.reason || 'closed' });
        return;
      }
      case 'cloud_log_fetch':
        send(socket, { type: 'cloud_log', entries: this.store.readLog(deviceId), ledger: this.store.readLedger(deviceId) });
        return;
      case 'cloud_log_append': {
        const result = this.store.appendLog(deviceId, msg.entries);
        if (!result) return;
        send(socket, { type: 'cloud_log_ack', accepted: result.accepted, refused: result.refused, committed: result.committed });
        this.noteAdded(deviceId, result.added);
        return;
      }
      case 'cloud_ledger_put':
        send(socket, { type: 'cloud_ledger_ack', result: this.store.putLedger(deviceId, msg.ledger) });
        return;
      case 'cloud_push':
        // The device is this socket's own: a host can only ever alert its own phones.
        void this.opts.push
          ?.send(deviceId, msg.kind, msg.id)
          .catch((err) => (this.opts.onLog?.(`cloud relay error: ${err instanceof Error ? err.message : String(err)}`), 'retry' as const))
          .then((result) => send(socket, { type: 'cloud_push_ack', id: msg.id, result }));
        return;
      case 'cloud_deadline':
        this.opts.push?.deadline(deviceId, msg.within);
        return;
    }
  }

  private fromClient(socket: RemoteSocket, msg: CloudClientMessage): void {
    if (msg.type === 'cloud_list') {
      const accountId = this.store.accountFor(msg);
      if (!accountId) {
        send(socket, { type: 'error', message: CLOUD_SIGN_IN });
        return;
      }
      this.opts.onAuthorized?.(socket);
      send(socket, { type: 'cloud_hosts', hosts: this.list(accountId) });
      return;
    }
    if (msg.type === 'cloud_attach') {
      this.attach(socket, msg);
      return;
    }
    if (msg.type === 'cloud_forget') {
      this.forget(socket, msg);
      return;
    }
    // §19.1 R7: evidence never looks at this socket's attachment. Step 1 authenticates its own
    // credential and binds it to the challenge; step 2 is authorized only by that binding.
    if (msg.type === 'cloud_evidence_challenge') {
      const { reply, accountId } = this.evidence.challenge(socket, msg.deviceId, msg.credential);
      if (accountId) this.opts.onAuthorized?.(socket);
      send(socket, reply);
      return;
    }
    if (msg.type === 'cloud_evidence') {
      void this.evidence.read(socket, msg).then((reply) => send(socket, reply));
      return;
    }
    if (msg.type === 'cloud_push_register') {
      const refused = this.opts.push ? this.opts.push.register(msg) : 'phone alerts refused';
      if (refused) return send(socket, { type: 'error', message: refused });
      if (msg.on) this.opts.onAuthorized?.(socket);
      send(socket, { type: 'cloud_push_registered', deviceId: msg.deviceId, on: msg.on });
      return;
    }
    const attachment = this.attachments.get(socket);
    if (!attachment) {
      send(socket, { type: 'error', message: CLOUD_NOT_ATTACHED });
      return;
    }
    if (!this.authorized(attachment)) return;
    const host = this.hosts.get(attachment.deviceId);
    switch (msg.type) {
      case 'cloud_detach':
        this.detachSocket(socket);
        return;
      case 'cloud_frame':
        if (!host) {
          send(socket, { type: 'cloud_host', online: false });
          return;
        }
        if (!this.allowFrame(socket, host.socket, msg.frame.length)) {
          // Never delivered: the client ends this E2E session and resumes (§5.1), since its frame counter moved on.
          send(socket, { type: 'error', message: CLOUD_BUSY });
          return;
        }
        send(host.socket, { type: 'cloud_frame', channel: attachment.channel, frame: msg.frame });
        return;
      case 'cloud_log_fetch':
        send(socket, {
          type: 'cloud_log',
          entries: this.store.readLog(attachment.deviceId),
          ledger: this.store.readLedger(attachment.deviceId),
        });
        return;
      case 'cloud_log_append': {
        const result = this.store.appendLog(attachment.deviceId, msg.entries);
        if (!result) return;
        send(socket, { type: 'cloud_log_ack', accepted: result.accepted, refused: result.refused, committed: result.committed });
        // The host merges new revocations at once, session up or not: only entries the relay checked and stored.
        if (host && result.added.length > 0) send(host.socket, { type: 'cloud_log_added', entries: result.added });
        this.noteAdded(attachment.deviceId, result.added);
        return;
      }
    }
  }

  /** New log entries. The account's phones hear of a phone that left, and of a Lock no `cloud_forget` follows. */
  private noteAdded(deviceId: string, added: { kind: string }[]): void {
    if (added.length > 0) this.opts.push?.dropRemoved(deviceId);
    const accountId = added.some((entry) => entry.kind === 'lock') ? this.store.device(deviceId)?.accountId : undefined;
    if (!accountId) return;
    this.opts.onEvent?.('cloud_locked', { accountId, deviceId });
    this.opts.push?.notice('locked', deviceId, accountId, { after: LOCK_NOTICE_MS });
  }

  /**
   * Lock's relay half: forget the cloud host for a valid lock entry. It works
   * without the host and without an open channel (the host closes every
   * channel when it locks), on the attachment's or the message's own credential.
   */
  private forget(socket: RemoteSocket, msg: Extract<CloudClientMessage, { type: 'cloud_forget' }>): void {
    const attachment = this.attachments.get(socket);
    const deviceId = attachment?.deviceId ?? msg.deviceId ?? '';
    const accountId = attachment && this.authorized(attachment) ? attachment.accountId : this.store.accountFor(msg);
    const device = this.store.device(deviceId);
    if (!accountId || !device || device.accountId !== accountId) {
      send(socket, { type: 'error', message: 'cloud host not found' });
      return;
    }
    if (!this.store.lockIsValid(deviceId, msg.lockId)) {
      send(socket, { type: 'error', message: 'lock entry not found' });
      return;
    }
    // Read before the forget: how long a frozen host's assistant address can still be reached (no new credential is issued).
    const until = this.opts.edgeExpiry?.reachableUntil(deviceId, this.now()) ?? null;
    // Unknown only matters for a host that has an assistant address at all.
    const edgeReachableUntil = until === 'unknown' && !this.store.hasAssistantAddress(deviceId) ? null : until;
    this.announceRemoval(deviceId, accountId, 'lock');
    this.store.forget(deviceId, this.now());
    this.opts.onLog?.(`cloud host ${deviceId} forgotten by lock; evidence kept as a tombstone`);
    send(socket, { type: 'cloud_forgotten', deviceId, edgeReachableUntil });
    this.forgotten(deviceId, 'This cloud host was locked.');
  }

  private attach(socket: RemoteSocket, msg: Extract<CloudClientMessage, { type: 'cloud_attach' }>): void {
    const accountId = this.store.accountFor(msg);
    const device = this.store.device(msg.deviceId);
    if (!accountId || !device || device.accountId !== accountId) {
      send(socket, { type: 'error', message: 'cloud host not found' });
      return;
    }
    if (this.hostBySocket.has(socket)) {
      send(socket, { type: 'error', message: 'a cloud host socket cannot attach' });
      return;
    }
    let open = 0;
    for (const row of this.channels.values()) if (row.deviceId === device.deviceId) open += 1;
    if (open >= MAX_CLOUD_CHANNELS && !this.attachments.has(socket)) {
      send(socket, { type: 'error', message: 'too many clients on this cloud host' });
      return;
    }
    this.detachSocket(socket);
    const channel = randomBytes(12).toString('base64url');
    const credentials = { ...(msg.accountToken ? { accountToken: msg.accountToken } : {}), ...(msg.sessionTokens ? { sessionTokens: msg.sessionTokens } : {}) };
    const row: Attachment = { deviceId: device.deviceId, channel, socket, accountId, credentials };
    this.attachments.set(socket, row);
    this.channels.set(channel, row);
    this.opts.onAuthorized?.(socket);
    const host = this.hosts.get(device.deviceId);
    send(socket, {
      type: 'cloud_attached',
      deviceId: device.deviceId,
      channel,
      online: Boolean(host),
      ownerBound: this.store.ownerBound(device.deviceId) !== null,
      identityKey: device.identityKey,
    });
    if (host) send(host.socket, { type: 'cloud_open', channel });
  }
}
