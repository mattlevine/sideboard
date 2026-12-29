/**
 * A device's side of the cloud host's automation alerts
 * (automation/alert-wire.ts), over its open session. No Node: the phone uses it.
 */
import {
  ALERT_MESSAGES,
  alertActSigningBytes,
  alertReplyType,
  type CloudAlert,
  type CloudAlertActRequest,
  type CloudAlertList,
} from '../automation/alert-wire.js';
import { AUTOMATIONS_FEATURE } from '../automation/types.js';
import { LINE_PREFIX, signLine } from '../keys.js';
import type { CloudClient } from './cloud-client.js';

/** Whether this session is open to a host that raises alerts, and past hold. */
export const alertsAvailable = (client: CloudClient | null): client is CloudClient =>
  Boolean(client?.role && !client.hold && client.hostLists.includes(AUTOMATIONS_FEATURE));

let asked = 0;

/** A reply names its request, so a late one never answers the next. Null: the host is in hold. */
async function ask(client: CloudClient, message: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const req = `${Date.now().toString(36)}-${++asked}`;
  const reply = await client.request({ ...message, req }, [alertReplyType(req), 'held']);
  return reply.type === 'held' ? null : (reply as unknown as Record<string, unknown>);
}

export async function listCloudAlerts(client: CloudClient): Promise<CloudAlertList | null> {
  const reply = await ask(client, { type: ALERT_MESSAGES.list });
  return reply && (reply as unknown as CloudAlertList);
}

export async function getCloudAlert(client: CloudClient, id: string): Promise<CloudAlert | null> {
  const reply = await ask(client, { type: ALERT_MESSAGES.get, id });
  return (reply?.alert as CloudAlert | null | undefined) ?? null;
}

/** Approve and Undo are signed with this device's key. */
export async function actOnCloudAlert(client: CloudClient, request: CloudAlertActRequest): Promise<{ ok: boolean; message: string }> {
  const host = client.hostKey;
  const signed =
    host && (request.act === 'approve' || request.act === 'undo')
      ? (() => {
          const at = Date.now();
          const bytes = alertActSigningBytes({ act: request.act, alertId: request.alertId, record: request.record, host, at });
          return { at, sig: signLine(client.device.secretKey, LINE_PREFIX.alertAct, bytes) };
        })()
      : {};
  const reply = await ask(client, { type: ALERT_MESSAGES.act, ...request, ...signed });
  if (!reply) return { ok: false, message: 'Your cloud host is waiting for one of your devices.' };
  return { ok: reply.ok === true, message: String(reply.message ?? '') };
}
