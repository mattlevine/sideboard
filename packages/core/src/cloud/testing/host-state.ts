import { updateMacCloudState } from '../mac-state.js';

/** What `deploy` leaves in a Mac's state.json, without a real host: the approval sheet can offer things to it. */
export function deployedHost(dir?: string): void {
  updateMacCloudState((s) => ({ ...s, relay: { deviceId: 'dev_test', relayUrl: 'ws://127.0.0.1:9/remote', origin: 'http://127.0.0.1:9' } }), dir);
}

/** A deployed host this Mac has approved: what New workspace, polling and cloud questions need. */
export function approvedHost(dir?: string): void {
  deployedHost(dir);
  updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'e_test', relayAckAt: 1 } }), dir);
}
