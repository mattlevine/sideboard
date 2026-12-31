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
export const RUN_QUERIES_MAX = 100;
/** Characters in one query, and in all of them together. */
export const RUN_QUERY_CHARS = 8_000;
export const RUN_QUERIES_CHARS = 100_000;

/**
 * `sealed`: the run reaches `hosts`, the vendor hosts of its connections, and
 * what its agent and GitHub need. No web tools, no GitHub writes, no HTML
 * artifacts, no remote images. `open`: the public web, and then nothing that
 * reads data: no connection, project key or MCP server.
 */
export type RunNetwork = { mode: 'sealed'; hosts: string[] } | { mode: 'open' };

/**
 * A program the job always runs, without a shell. It is to be run by a user of
 * its own, which owns the state files.
 */
export type RunCommand = Pick<AutomationGrant, 'command' | 'cwd' | 'timeoutMinutes'>;

/**
 * A database query a run may send, in the exact text it sends it: read on the
 * Mac from the approved source, without running it, and shown to the person.
 */
export interface RunQuery {
  /** One of `limits.supabase.projects`. */
  project: string;
  text: string;
}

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
  /** Every database query it may send. A query the source only sends when it finds something is here too. */
  queries: RunQuery[];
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
 * database query (`sql`) must be one the signed spec carries (`uses.queries`),
 * word for word, whatever code sends it. Logs, metrics and settings are reads
 * the limits already bound.
 */
export const queryAllowed = (query: AutomationQuery, approved: readonly RunQuery[]): boolean =>
  query.kind !== 'sql' || approved.some((q) => q.project === query.project && q.text === query.text);

/** What the Mac proposes for one automation, for the approval screen. */
export interface RunInventory {
  /** The checkout it works in; null: none. */
  project: PromptProject | null;
  uses: RunUses;
  /** Why each thing is listed. `item` is the path or name as it is in `uses`. */
  reasons: { item: string; why: string }[];
  /** What the run will not have in the cloud, in words for the person. */
  cannotFollow: string[];
  /**
   * Where the source sends a database query that could not be read as fixed
   * text, in words for the person: the cloud refuses that query.
   */
  notCovered: string[];
  /** Why it cannot be switched on; empty: it can. */
  blockers: string[];
}

/** The Mac's inventory of one automation, by its `ScheduledTask` id. */
export type TakeInventory = (scheduleId: string) => Promise<RunInventory>;
