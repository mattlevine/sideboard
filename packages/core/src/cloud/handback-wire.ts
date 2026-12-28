/**
 * The work coming back to the owner Mac (docs/system/self-hosted-cloud.md
 * §25.3, F11). The Mac asks the host for it inside the sealed session, takes
 * it in parts, applies it, and only then says so: the host gives it the lead
 * back with that word, so nothing runs on the Mac before the files and the
 * sessions are in. The package is a `HandbackPackage` (handoff-wire.ts).
 *
 * The same three messages take back a workspace created in the cloud while the
 * Mac was away: `workspaceId` is then the cloud's (`ws_…`), and `epoch` 0.
 */

/** `workspaceId` is the mirror list's. `epoch`: the leader number the Mac was told the cloud leads under. */
export type HandbackCommand = { rid: string; workspaceId: string } & (
  /** `now`: the person asked, so turns running in the cloud are stopped. */
  | { type: 'lead-take'; epoch: number; now?: boolean }
  | { type: 'lead-part'; package: string; part: number }
  /**
   * Applied. `keepCloud`: something can only be finished there, so the cloud workspace stays. `mirrorId`: for a
   * workspace created in the cloud, what the Mac's mirror calls the checkout, so its next takeover uses it again.
   */
  | { type: 'lead-done'; package: string; keepCloud?: boolean; mirrorId?: string }
);

/** Two "not yet" answers that are no failure: the cloud is at the work, and it comes back when done. */
export const STILL_WORKING = 'agents are still working there';
export const STILL_STARTING = 'your cloud is still starting on it';

export type HandbackState =
  /** Not yet: `why`, for the person. */
  | { state: 'waiting'; why: string }
  | { state: 'ready'; package: string; parts: number }
  /** The cloud does not lead it under that number: the next heartbeat says who does. */
  | { state: 'gone' };

export type HandbackReply =
  | ({ type: 'lead-handback'; rid: string } & HandbackState)
  | { type: 'lead-handback-part'; rid: string; data: string | null }
  | { type: 'lead-handback-done'; rid: string; ok: boolean };

/** What a workspace machine says to the host's `handback` message. */
export type HandbackAnswer =
  | { ok: false; error: string }
  /** Turns are running there, and it was not told to stop them. */
  | { ok: true; busy: true }
  | { ok: true; package: string; parts: number; data: string | null }
  | { ok: true; current: boolean };
