import { randomBytes } from 'node:crypto';
import type { RemoteSocket } from '../remote/hub.js';
import {
  MAX_CLOUD_CHANNELS,
  parseCloudMessage,
  type CloudClientMessage,
  type CloudHostMessage,
  type CloudHostRow,
  type CloudRelayMessage,
} from './cloud-protocol.js';
import type { RelayCloudStore } from './cloud-store.js';

type LiveHost = { deviceId: string; accountId: string; socket: RemoteSocket };
type Attachment = { deviceId: string; channel: string; socket: RemoteSocket };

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

  constructor(
    private readonly store: RelayCloudStore,
    private readonly opts: { onAuthorized?: (socket: RemoteSocket) => void; onLog?: (line: string) => void } = {},
  ) {}

  /** True when `raw` was a cloud message (handled here), false to pass it on. */
  handle(socket: RemoteSocket, raw: string): boolean {
    const msg = parseCloudMessage(raw);
    if (msg === null) return false;
    if (msg === 'invalid') {
      send(socket, { type: 'error', message: 'invalid cloud message' });
      return true;
    }
    if (msg.type === 'host_register') {
      this.register(socket, msg);
      return true;
    }
    if (this.hostBySocket.has(socket)) this.fromHost(socket, msg as CloudHostMessage);
    else this.fromClient(socket, msg as CloudClientMessage);
    return true;
  }

  detachSocket(socket: RemoteSocket): void {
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

  /** Drop every socket for a cloud host the relay just forgot. */
  forgotten(deviceId: string, reason: string): void {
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
    send(socket, { type: 'registered', deviceId: msg.deviceId, deviceLabel: decision.deviceLabel });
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
        const row = this.channels.get(msg.channel);
        if (row?.deviceId === deviceId) send(row.socket, { type: 'cloud_closed', reason: msg.reason || 'closed' });
        return;
      }
      case 'cloud_log_fetch':
        send(socket, { type: 'cloud_log', entries: this.store.readLog(deviceId), ledger: this.store.readLedger(deviceId) });
        return;
      case 'cloud_log_append': {
        const result = this.store.appendLog(deviceId, msg.entries);
        if (result) send(socket, { type: 'cloud_log_ack', accepted: result.accepted, refused: result.refused, committed: result.committed });
        return;
      }
      case 'cloud_ledger_put':
        send(socket, { type: 'cloud_ledger_ack', result: this.store.putLedger(deviceId, msg.ledger) });
        return;
    }
  }

  private fromClient(socket: RemoteSocket, msg: CloudClientMessage): void {
    if (msg.type === 'cloud_list') {
      const accountId = this.store.accountFor(msg);
      if (!accountId) {
        send(socket, { type: 'error', message: 'sign in required' });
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
    const attachment = this.attachments.get(socket);
    if (!attachment) {
      send(socket, { type: 'error', message: 'attach to the cloud host first' });
      return;
    }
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
        // The host merges new revocations at once, even before the client's session is up.
        // Only entries the relay checked and newly stored, never the raw message.
        if (host && result.added.length > 0) send(host.socket, { type: 'cloud_log_added', entries: result.added });
        return;
      }
      case 'cloud_forget': {
        if (!this.store.lockIsValid(attachment.deviceId, msg.lockId)) {
          send(socket, { type: 'error', message: 'lock entry not found' });
          return;
        }
        const deviceId = attachment.deviceId;
        this.store.forget(deviceId);
        this.opts.onLog?.(`cloud host ${deviceId} forgotten by lock`);
        send(socket, { type: 'cloud_forgotten', deviceId });
        this.forgotten(deviceId, 'This cloud host was locked.');
        return;
      }
    }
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
    const row: Attachment = { deviceId: device.deviceId, channel, socket };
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
