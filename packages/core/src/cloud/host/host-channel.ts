import { CloudHostSession } from '../channel.js';
import type { CloudRelayMessage } from '../../relay/cloud-protocol.js';
import type { CloudHost } from './cloud-host.js';
import { admitClient } from './host-admit.js';
import { dispatch } from './host-dispatch.js';

export type ChannelMessage = Extract<CloudRelayMessage, { type: 'cloud_open' | 'cloud_close' | 'cloud_frame' }>;

/** One relay channel's messages: the E2E handshake, then what an enrolled client asks (§2.7). */
export function onChannel(host: CloudHost, msg: ChannelMessage): void {
  if (msg.type === 'cloud_open') {
    host.sessions.set(msg.channel, {
      session: new CloudHostSession(host.identity.secretKey, host.identity.publicKey, host.boot, host.features ?? undefined),
      role: 'pending',
      client: null,
      ledgerHead: null,
    });
    return;
  }
  if (msg.type === 'cloud_close') {
    host.sessions.delete(msg.channel);
    return;
  }
  const channel = msg.channel ?? '';
  let row = host.sessions.get(channel);
  if (!row) {
    row = { session: new CloudHostSession(host.identity.secretKey, host.identity.publicKey, host.boot, host.features ?? undefined), role: 'pending', client: null, ledgerHead: null };
    host.sessions.set(channel, row);
  }
  if (host.locked) {
    host.audit('handshake-refused', { reason: 'locked' });
    const answer = () => (row.role !== 'pending' && host.lockStatement && host.reply(channel, { type: 'lock-confirmed', statement: host.lockStatement }), host.closeChannel(channel, 'locked'));
    if (!host.lockStatement && host.lockSigned) void host.lockSigned.then(answer); // signed after the connector's tunnel closed
    else answer();
    return;
  }
  for (const step of row.session.receive(msg.frame)) {
    if (step.kind === 'send') host.sendFrame(channel, step.frame);
    else if (step.kind === 'close') {
      host.audit(row.role === 'pending' ? 'handshake-refused' : 'session-closed', { client: row.client, reason: step.reason });
      host.closeChannel(channel, step.reason);
    } else if (step.kind === 'auth') admitClient(host, channel, row, step.auth);
    else dispatch(host, channel, row, step.message);
  }
}
