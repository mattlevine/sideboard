/**
 * What a cloud run of a prompt automation uses, as the Mac works it out and the
 * person approves it (docs/system/cloud-automations-prompts.md). It is part of
 * the signed spec: a change to it waits for the person again. Types, names and
 * questions only, so the app's renderer and the phone can import it.
 * `parseRunUses` (run-uses-spec.ts) is what takes one.
 */
import type { CloudHarnessId } from '../harnesses.js';
import type { PromptProject } from './prompt-types.js';
import type { AutomationGrant, AutomationLimits, AutomationQuery } from './types.js';

/** `source`, `instructions` and `state` together. */
export const RUN_FILES_MAX = 50;
export const RUN_HOSTS_MAX = 20;
export const RUN_TOOLS_MAX = 20;
export const RUN_PROJECT_KEYS_MAX = 20;
export const RUN_MCP_MAX = 10;

/**
 * `sealed`: the run reaches `hosts`, the vendor hosts of its connections, and
 * what its agent and GitHub need. No web tools, no GitHub writes, no HTML
 * artifacts, no remote images. `open`: the public web, and then nothing that
 * reads data: no connection, project key or MCP server.
 */
export type RunNetwork = { mode: 'sealed'; hosts: string[] } | { mode: 'open' };

/**
 * A program the job always runs, without a shell. It is to be run by a user of
 * its own, which owns the state files; a run of it with no agent is to record
 * the database queries the automation may send.
 */
export type RunCommand = Pick<AutomationGrant, 'command' | 'cwd' | 'timeoutMinutes'>;

/** A Mac chat the run posts to. A cloud that lacks it starts a chat of its own with this agent. */
export interface RunPostTarget {
  chatId: string;
  title: string;
  agent: CloudHarnessId;
  model: string | null;
}

export interface RunUses {
  /** Where the run starts, at its Mac path. Null: the project's checkout, or the home folder. */
  folder: string | null;
  /** Files it reads, each at its Mac path and read-only. */
  source: string[];
  /** As `source`: the instruction and memory files the Mac's agent loads. */
  instructions: string[];
  /** Files it writes. Data only; they come back to the Mac. */
  state: string[];
  /**
   * The connected tokens it uses (a vendor's key here is that connection), and
   * what each may be asked. The host holds them; the run gets placeholders.
   */
  limits: AutomationLimits | null;
  /** Names of the project's cloud-only keys it gets. No other key is released. */
  projectKeys: string[];
  /** Ids of the shared MCP servers it may use. No other is offered. */
  mcp: string[];
  /** Programs it needs on the machine. */
  tools: string[];
  network: RunNetwork;
  command: RunCommand | null;
  postsTo: RunPostTarget | null;
}

export type RunConnection = 'supabase' | 'vercel';

export const connectionsOf = (uses: Pick<RunUses, 'limits'>): RunConnection[] =>
  (['supabase', 'vercel'] as const).filter((service) => Boolean(uses.limits?.[service]));

/** Whether it holds anything that can read data, which an `open` run may not. */
export const readsData = (uses: Pick<RunUses, 'limits' | 'projectKeys' | 'mcp'>): boolean =>
  connectionsOf(uses).length > 0 || uses.projectKeys.length > 0 || uses.mcp.length > 0;

export const isSealedRun = (uses: Pick<RunUses, 'network'>): boolean => uses.network.mode === 'sealed';

/**
 * Whether a run nobody watches may send this request, within its limits. A
 * database query (`sql`) must be one already approved, word for word; no model
 * writes one. Logs, metrics and settings are reads the limits already bound.
 */
export const queryAllowed = (query: AutomationQuery, approved: readonly AutomationQuery[]): boolean =>
  query.kind !== 'sql' || approved.some((q) => q.kind === 'sql' && q.project === query.project && q.text === query.text);

/**
 * Whether its queries have to be recorded from a run of the command with no
 * agent (run-folder-wire.ts, `run-record`) before a turn may send any.
 */
export const needsRecordRun = (uses: Pick<RunUses, 'command' | 'limits'>): boolean => uses.command !== null && Boolean(uses.limits?.supabase);

/**
 * What the cloud host keeps of a record run, one for each automation: stored
 * only when the command counted and none of its requests was refused.
 */
export interface RunApproved {
  v: 2;
  /** `promptVersionOf` what was recorded. */
  version: string;
  /** The checkout's commit the command ran at; null: no project. */
  commit: string | null;
  queries: AutomationQuery[];
}

/**
 * Whether the host sends `run-record` before this run's turn, and the
 * `recorded` to send with it; null: what it holds stands. A project's checkout
 * can move under the same version, so there the workspace is always asked.
 */
export function recordRunAsk(
  run: { uses: Pick<RunUses, 'command' | 'limits'>; project: boolean; version: string },
  held: RunApproved | null,
): { recorded: string | null } | null {
  if (!needsRecordRun(run.uses)) return null;
  const same = held?.version === run.version ? held : null;
  if (same && !run.project) return null;
  return { recorded: same?.commit ?? null };
}

/** The queries a run of `version` may send, for `queryAllowed`: those recorded for it, else none. */
export const approvedQueries = (version: string, held: RunApproved | null): AutomationQuery[] => (held?.version === version ? held.queries : []);

/** What the Mac proposes for one automation, for the approval screen. */
export interface RunInventory {
  /** The checkout it works in; null: none. */
  project: PromptProject | null;
  uses: RunUses;
  /** Why each thing is listed. `item` is the path or name as it is in `uses`. */
  reasons: { item: string; why: string }[];
  /** What the run will not have in the cloud, in words for the person. */
  cannotFollow: string[];
  /** Why it cannot be switched on; empty: it can. */
  blockers: string[];
}

/** The Mac's inventory of one automation, by its `ScheduledTask` id. */
export type TakeInventory = (scheduleId: string) => Promise<RunInventory>;
