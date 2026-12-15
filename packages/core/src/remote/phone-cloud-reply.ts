/**
 * Whether the phone takes a `cloud-enrolled` answer (docs/system/self-hosted-cloud.md
 * §2.3). It pins the cloud host key the phone will trust from then on, so it
 * is accepted only when all hold:
 * - it came out of the E2E session with the Mac (the relay can write
 *   plaintext `assistant` messages, never sealed ones);
 * - the person asked for it (Add this phone) and the request is still pending;
 * - it answers that request (same `requestId`), not an older or invented one.
 * Pure and in core, so the phone app and core's tests share it.
 */

export type PhoneCloudCache = {
  enrollPending: boolean;
  requestId: string | null;
  deviceId: string | null;
  pinnedHostKey: string | null;
  /** The owner secret's bootstrap key: this phone's anchor for owner-bound. */
  bootstrapKey: string | null;
};

const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export function acceptCloudEnrolled(cache: PhoneCloudCache, control: Record<string, unknown>, sealed: boolean): PhoneCloudCache | null {
  if (!sealed || control.op !== 'cloud-enrolled') return null;
  if (!cache.enrollPending || !cache.requestId || control.requestId !== cache.requestId) return null;
  if (typeof control.deviceId !== 'string' || !control.deviceId.startsWith('cloud-')) return null;
  if (typeof control.hostKey !== 'string' || !KEY_RE.test(control.hostKey)) return null;
  if (typeof control.bootstrapKey !== 'string' || !KEY_RE.test(control.bootstrapKey)) return null;
  return {
    enrollPending: false,
    requestId: null,
    deviceId: control.deviceId,
    pinnedHostKey: control.hostKey,
    bootstrapKey: control.bootstrapKey,
  };
}
