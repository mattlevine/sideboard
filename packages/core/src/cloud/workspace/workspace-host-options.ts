import type { CloudHarnessId } from '../harnesses.js';
import type { AgentSpawner } from './agent-spawner.js';
import type { HarnessCommand } from './harness-launch.js';
import type { HostTarget } from './host-link.js';
import type { RunFolderOps } from './run-folder.js';
import type { SignedLease, WorkspaceBoot } from './wire.js';

export type WorkspaceHostOptions = {
  boot: WorkspaceBoot;
  target: HostTarget;
  machineToken: string;
  storeDir: string;
  checkoutDir: string;
  spawner: AgentSpawner;
  /** What root found at the taint marker at this boot (§7). */
  taintMarker: 'present' | 'absent' | 'unreadable';
  release: string;
  /** The lease goes where the root watchdog reads it; this process cannot forge one (it is signed). */
  writeLease?: (lease: SignedLease) => void;
  /** §28: whether the cloud host lists `connections`, said at each connect, for the egress proxy. */
  onConnections?: (listed: boolean) => void;
  /** Where a sealed run's sign-in hashes are kept for the egress proxy (model-gate.ts). */
  signInsFile?: string;
  harness?: HarnessCommand;
  /** Tests: the harnesses that may run here; the shipped ones when unset (harnesses.ts). */
  enabledHarnesses?: ReadonlySet<CloudHarnessId>;
  /** Base env for agent processes (PATH, HOME); never a credential. */
  baseEnv?: Record<string, string>;
  idleReportMs?: number;
  /** S4: where the egress proxy writes its CA bundle and git config; unset where nothing intercepts GitHub. */
  githubTrustDir?: string;
  /** Where Codex's sign-in file is kept (the creds tmpfs). */
  credsDir?: string;
  /** Where repos are cloned from (tests point it at local bare repos). */
  gitBase?: string;
  /** Tests: the programs that write a takeover's files and read them back (handover.ts). */
  handoffArgv?: string[];
  handbackArgv?: string[];
  /** Root's helper for a prompt run's files (run-folder.ts); unset: a run that brings files is refused. */
  runFolder?: RunFolderOps;
  now?: () => number;
  log?: (line: string) => void;
  /** Tests: how long a turn holds for an answer (ask-desk.ts `ASK_HOLD_MS`). */
  askHoldMs?: number;
  /** Tests: how long setup may run (setup.ts `SETUP_TIMEOUT_MS`). */
  setupTimeoutMs?: number;
};
