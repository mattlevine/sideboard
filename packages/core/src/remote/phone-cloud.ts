/**
 * A paired phone joins the cloud host's client list (docs/system/self-hosted-cloud.md
 * §2.3: "Phones are added by the owner signing their keys"). The phone sends
 * its cloud public key to this Mac over the existing phone ↔ Mac E2E channel;
 * the owner Mac signs `add-client` and answers with the cloud device id and
 * the cloud host key it pinned. The relay never carries the key in the clear,
 * and only the owner Mac can sign.
 */

const PHONE_CONTROL_PREFIX = '\u0000sb.phone\n';

export type PhoneCloudEnrollRequest = { op: 'cloud-enroll'; publicKey: string; label: string; requestId: string };

export type PhoneCloudReply =
  | { op: 'cloud-enrolled'; requestId: string; deviceId: string; hostKey: string; bootstrapKey: string; label: string }
  | { op: 'error'; message: string };

export type PhoneCloudEnroller = (publicKey: string, label: string) => Promise<{ deviceId: string; hostKey: string; bootstrapKey: string; label: string }>;

let enroller: PhoneCloudEnroller | null = null;

/** The desktop installs this when it is the owner of a cloud host. */
export function setPhoneCloudEnroller(next: PhoneCloudEnroller | null): void {
  enroller = next;
}

function parse(text: string): PhoneCloudEnrollRequest | 'invalid' | null {
  if (!text.startsWith(PHONE_CONTROL_PREFIX)) return null;
  let value: unknown;
  try {
    value = JSON.parse(text.slice(PHONE_CONTROL_PREFIX.length));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || (value as { op?: unknown }).op !== 'cloud-enroll') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.publicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.publicKey)) return 'invalid';
  const label = typeof row.label === 'string' ? row.label.slice(0, 60).trim() || 'Phone' : 'Phone';
  // The phone pins only an answer that echoes its own request.
  if (typeof row.requestId !== 'string' || !/^[0-9a-f]{32}$/.test(row.requestId)) return 'invalid';
  return { op: 'cloud-enroll', publicKey: row.publicKey, label, requestId: row.requestId };
}

/** True when `text` was a cloud enrollment request (answered through `emit`). */
export function dispatchPhoneCloud(text: string, emit: (reply: PhoneCloudReply) => void): boolean {
  const cmd = parse(text);
  if (cmd === null) return false;
  if (cmd === 'invalid') {
    emit({ op: 'error', message: 'invalid cloud enrollment' });
    return true;
  }
  if (!enroller) {
    emit({ op: 'error', message: 'This Mac is not the owner of a cloud host.' });
    return true;
  }
  enroller(cmd.publicKey, cmd.label).then(
    (done) => emit({ op: 'cloud-enrolled', requestId: cmd.requestId, ...done }),
    (err: unknown) => emit({ op: 'error', message: err instanceof Error ? err.message : String(err) }),
  );
  return true;
}
