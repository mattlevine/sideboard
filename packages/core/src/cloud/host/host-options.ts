import { PROMPT_AUTOMATIONS_FEATURE } from '../automation/prompt-types.js';
import { AUTOMATIONS_FEATURE } from '../automation/types.js';
import type { HostFeatures } from '../channel.js';
import { KNOWN_LOG_KINDS } from '../revocation-log.js';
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
  /** R6 features; `null` plays a host from before R6 (tests). */
  features?: HostFeatures | null;
  /**
   * What this host can run that `features` has no field for, by name; `welcome`
   * says them. Unset: `shippedHostLists()`. `AUTOMATIONS_FEATURE` here is the one
   * switch for cloud automations: claims, upload, sandbox, keys and `deploy`.
   */
  lists?: readonly string[];
  /** S3: how long an `mcp-write` call waits for a person (default 10 minutes; tests shorten it). */
  mcpAskMs?: number;
  /** F11: how the host continues a workspace it takes over. Without it, the Mac arms nothing. */
  leadTakeover?: import('./host-lead.js').LeadTakeover;
  /** F11 timings and the lease clock's interval (tests shorten both). */
  leadTimes?: import('../lead/wire.js').LeadTimes;
  leadTickMs?: number;
  /** When a push is retried and a held host says it is waiting (host-push.ts; tests shorten them). */
  pushTimes?: Partial<import('./host-push.js').PushTimes>;
  /** §28: the route for connected accounts, on a host that lists `connections` (tests point at fake vendors). */
  connections?: import('./connection-inject.js').ConnectionOptions;
  /** S4: where GitHub is and how long a merge waits (tests point at a fake). */
  github?: import('../github/proxy.js').GithubProxyOptions;
  /** F17: what runs automations, instead of the Sprites path (host-automation-path.ts). Nothing without the switch. */
  automations?: import('./host-automation-wiring.js').HostAutomations;
  /**
   * F17: a run ended, or never ran; the alerts' place. Called again until it
   * returns without throwing, so a run it has seen may come twice.
   */
  onRunEnded?: (end: import('./host-automation-results.js').AutomationRunEnded) => void | Promise<void>;
};

/**
 * What a host of this release lists. A served host drops what it was not
 * deployed to run (serve-cloud.ts; docs/system/cloud-automations-sandbox.md).
 */
export const shippedHostLists = (): readonly string[] => [AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE];
export const hostListsOf = (opts: Pick<CloudHostOptions, 'lists'>): readonly string[] => opts.lists ?? shippedHostLists();

/** What a host of this release tells its clients it can do, in the signed handshake. */
export const shippedHostFeatures = (): HostFeatures => ({ proto: 1, journal: 2, logKinds: [...KNOWN_LOG_KINDS], connector: true });
