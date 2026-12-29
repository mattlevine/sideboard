import type { AppMessage } from '../channel.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { isAlertMessage } from '../automation/alert-wire.js';
import { admission, admissionKindOf, isHeartbeat } from './host-admission.js';
import { handleAlertOp } from './host-alert-ops.js';
import { handleAuditOp } from './host-audit-ops.js';
import { handleAutomationOp } from './host-automation-wiring.js';
import { handleCloudRunsOp, isCloudRunsOp } from './host-automation-ops.js';
import { handleWorkspacePage } from './host-chats.js';
import { handleJournalOp } from './host-journal-ops.js';
import { handleLeadOp } from './host-lead-wiring.js';
import { handleMirrorOp, noteOwnerHeard } from './host-mirror-ops.js';
import { handleOp, handleOpStatus } from './host-op-ops.js';
import { handleClientOp } from './host-ops.js';

/**
 * Every message inside a session asks admission first (§19.1 R4), then goes
 * to its handler. In hold, steps 5–6 of the reconnect order (journal and
 * operations) get `{type: "held"}`; any other denial is an error naming the
 * reason. An operation needs a session that negotiated `proto` (R6): the
 * owner Mac's first session after the commit, too, before any push.
 */
export function dispatch(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const kind = admissionKindOf(message.type);
  const decision = admission(host.hostState, kind, { admitted: isHeartbeat(message.type) });
  if (!decision.allow) {
    if (host.hostState === 'hold' && (kind === 'resume' || kind === 'op' || kind === 'op-status')) {
      host.reply(channel, { type: 'held', op: message.type, ...(message.opId ? { opId: message.opId } : {}), retryAfter: decision.retryAfter ?? 30 });
      return;
    }
    host.audit('op-refused', { op: message.type, client: row.client, reason: decision.reason });
    host.reply(channel, { type: 'error', op: message.type, message: decision.reason });
    return;
  }
  if (row.role === 'binding' && kind !== 'pairing') {
    host.reply(channel, { type: 'error', op: message.type, message: 'only the owner binding runs before approval' });
    return;
  }
  const negotiated = row.session.caps?.proto === 1;
  if ((kind === 'op' || kind === 'resume') && !negotiated) {
    host.reply(channel, { type: 'error', op: message.type, message: 'update needed: this device did not negotiate the protocol' });
    return;
  }
  noteOwnerHeard(host, row);
  const run = () => {
    if (message.type.startsWith('mirror-')) return handleMirrorOp(host, channel, row, message);
    if (message.type === 'workspace-page') return handleWorkspacePage(host, channel, row, message);
    if (message.type.startsWith('lead-')) return handleLeadOp(host, channel, row, message);
    if (isCloudRunsOp(message.type)) return handleCloudRunsOp(host, channel, row, message);
    if (isAlertMessage(message.type)) return handleAlertOp(host, channel, row, message);
    if (message.type.startsWith('automation-')) return handleAutomationOp(host, channel, row, message);
    switch (kind) {
      case 'audit':
        return handleAuditOp(host, channel, row, message);
      case 'resume':
        return handleJournalOp(host, channel, row, message);
      case 'op':
        return handleOp(host, channel, row, message);
      case 'op-status':
        return handleOpStatus(host, channel, message);
      default:
        return handleClientOp(host, channel, row, message);
    }
  };
  const fail = (err: unknown) => {
    host.say(`op ${message.type} failed: ${err instanceof Error ? err.message : String(err)}`);
    host.reply(channel, { type: 'error', op: message.type, message: 'operation failed' });
  };
  try {
    const done = run() as unknown;
    if (done instanceof Promise) done.catch(fail);
  } catch (err) {
    fail(err);
  }
}
