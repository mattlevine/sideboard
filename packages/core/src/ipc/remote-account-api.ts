import type { RemoteAccountMac } from '../relay/account-login.js';
import type { CloudHostRow } from '../relay/cloud-protocol.js';
import type { PublicAppSettings } from '../store/app-settings.js';

/** Macs registered on the signed-in relay account. */
export interface RemoteAccountIpc {
  /** `thisMac` marks the computer running Sideboard. */
  listRemoteAccountMacs(): Promise<Array<RemoteAccountMac & { thisMac: boolean }>>;
  /** Forgetting this Mac also signs out. */
  forgetRemoteAccountMac(deviceId: string): Promise<PublicAppSettings>;
  /** The account's cloud host, if one is deployed (self-hosted-cloud.md §5.1). Read-only here. */
  listRemoteCloudHosts(): Promise<CloudHostRow[]>;
}
