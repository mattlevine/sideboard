/**
 * Self-hosted cloud stack exports (docs/system/self-hosted-cloud.md), kept out
 * of `index.ts` so that barrel stays under the line cap.
 */
export {
  enrollRemoteCloudHost,
  forgetRemoteCloudHost,
  listRemoteCloudHosts,
  relayCloudFeatures,
} from './relay/cloud-http.js';
export { CLOUD_RELAY_FEATURES } from './relay/cloud-protocol.js';
export type { CloudHostRow } from './relay/cloud-protocol.js';
