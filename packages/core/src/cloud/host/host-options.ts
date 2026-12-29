import type { HostFeatures } from '../channel.js';
import type { CloudHostStore } from './host-store.js';

/** How a cloud host is started (cloud-host.ts). */
export type CrashPoint = 'after-owner-check' | 'after-provisional' | 'after-op-commit';

export type CloudHostOptions = {
  /** S3b: the assistant connector's options (tests stub the relay's features and CIMD fetches). */
  connector?: import('./connector.js').CloudConnectorOptions;
  store: CloudHostStore;
  relayUrl: string;
  deviceId: string;
  enrollToken?: string;
  ownerSecret?: string;
  label?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** Crash tests only (§16 check 22): exit at this point. */
  crashAt?: CrashPoint;
  exit?: (code: number) => void;
  /** Spacing of catch-up pages per session (§18.6: 4 per second). */
  journalPageMs?: number;
  /**
   * The host takes and holds automations, and says so in `status`. No shipped
   * host sets it until cloud runs are complete (docs/system/cloud-automations-grant.md).
   */
  automations?: boolean;
  /** R6 features; `null` plays a host from before R6 (tests). */
  features?: HostFeatures | null;
  /** S3: how long an `mcp-write` call waits for a person (default 10 minutes; tests shorten it). */
  mcpAskMs?: number;
  /** F11: how the host continues a workspace it takes over. Without it, the Mac arms nothing. */
  leadTakeover?: import('./host-lead.js').LeadTakeover;
  /** F11 timings and the lease clock's interval (tests shorten both). */
  leadTimes?: import('../lead/wire.js').LeadTimes;
  leadTickMs?: number;
  /** When a push is retried and a held host says it is waiting (host-push.ts; tests shorten them). */
  pushTimes?: Partial<import('./host-push.js').PushTimes>;
  /** S4: where GitHub is and how long a merge waits (tests point at a fake). */
  github?: import('../github/proxy.js').GithubProxyOptions;
};
