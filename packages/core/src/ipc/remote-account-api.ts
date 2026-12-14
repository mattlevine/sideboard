import type { RemoteAccountMac } from '../relay/account-login.js';
import type { CloudHostRow } from '../relay/cloud-protocol.js';
import type { CloudCandidate, MacCloudStatus } from '../cloud/mac-agent.js';
import type { PublicAppSettings } from '../store/app-settings.js';

/** Macs registered on the signed-in relay account. */
export interface RemoteAccountIpc {
  /** `thisMac` marks the computer running Sideboard. */
  listRemoteAccountMacs(): Promise<Array<RemoteAccountMac & { thisMac: boolean }>>;
  /** Forgetting this Mac also signs out. */
  forgetRemoteAccountMac(deviceId: string): Promise<PublicAppSettings>;
  /** The account's cloud host, if one is deployed (self-hosted-cloud.md §5.1). Read-only here. */
  listRemoteCloudHosts(): Promise<CloudHostRow[]>;
  /** This Mac's client role for its cloud host: the Needs you view, lock results. */
  getCloudStatus(): Promise<MacCloudStatus | null>;
  onCloudChanged(listener: (status: MacCloudStatus) => void): () => void;
  /** Settings → Environment keys that can go to the cloud. Names only, never values. */
  listCloudCandidates(): Promise<CloudCandidate[]>;
  /** Approve your cloud host and push the chosen items once. Refused unless the key matched. */
  approveCloudHost(ids: string[]): Promise<{ ok: boolean; message: string }>;
  /** Lock my cloud: two results, never merged. */
  lockMyCloud(): Promise<MacCloudStatus['lock']>;
}
