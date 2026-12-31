/**
 * The trial run an approval needs before it arms
 * (docs/system/cloud-automations-prompts.md): the approved prompt once, in the
 * automation's own workspace, under a real run's limits and seal, while the
 * automation is paused. No claim, no run history, no alert, no push, no state
 * kept, no write to GitHub and no MCP call that changes anything. The approved
 * command runs as in a real run, so what it sends is sent. What the trial is
 * judged by is the host's own record of it: how the turn ended, what was refused
 * as it was refused, and what the run says it did not find.
 */
import { randomBytes } from 'node:crypto';
import type { AuditEntry } from '../audit-log.js';
import type { CloudHarnessId } from '../harnesses.js';
import { promptSpecHash } from '../automation/prompt-spec.js';
import { PROMPT_TRIAL_RUN_PREFIX, type PromptAutomationSpec, type PromptTrial, type PromptTrialReport } from '../automation/prompt-types.js';
import type { PromptRunPayload, PromptRunTrial } from '../workspace/prompt-run-wire.js';
import type { RunReturn } from '../workspace/run-folder-wire.js';
import type { CloudHost } from './cloud-host.js';
import { requireSignIn } from './host-prompt-automation-sign-in.js';
import { promptStore } from './host-prompt-automation-store.js';
import { poolOf } from './host-takeover.js';

/** A trial uses the cheapest model of the approved agent. */
const TRIAL_MODELS: Partial<Record<CloudHarnessId, string>> = { claude: 'haiku', codex: 'gpt-5.6-luna' };
/** A host restart ends a trial's process: it is made once more, and no more. */
const STARTS_MAX = 2;
const LISTED_MAX = 20;
const LINE_MAX = 200;
const WHY_MAX = 600;
/** Refusals one trial holds while it goes. */
const HEARD_MAX = 200;

/** One query of one project, as a trial counts it. */
export const queryKey = (query: { project: string; text: string }): string => `${query.project}\n${query.text}`;

/** The `prompt-run` of a trial: the same words, on the cheapest model, said to be a trial, with no chat to post to. */
export const trialPayload = (spec: PromptAutomationSpec, { postsTo: _, ...run }: PromptRunPayload): PromptRunPayload => ({
  ...run,
  title: `Trial run: ${run.title}`,
  model: TRIAL_MODELS[spec.agent] ?? spec.model,
  effort: null,
  fast: null,
  trial: true,
});

const going = new WeakMap<CloudHost, Map<string, TrialRun>>();

/** The trial run going in this workspace now, or null. */
export const trialIn = (host: CloudHost, workspaceId: string): TrialRun | null => going.get(host)?.get(workspaceId) ?? null;

/**
 * Whether nothing may be written from this workspace for a trial's sake: one is
 * going there, or one an earlier host process left there is not yet ended.
 */
export function trialHolds(host: CloudHost, workspaceId: string): boolean {
  if (trialIn(host, workspaceId)) return true;
  const id = host.machines.byWorkspace(workspaceId)?.promptAutomation?.id;
  const record = id ? promptStore(host).trialRecord(id) : null;
  return record?.trial.state === 'running' && record.workspaceId === workspaceId;
}

type Refusal = { workspace: string; line: string; vendor: boolean };

const cut = (value: unknown): string => String(value ?? '').slice(0, LINE_MAX);
const listed = (lines: string[]): string[] => [...new Set(lines)].slice(0, LISTED_MAX);

/** What an audit record or a refusal says was refused, or null. `vendor`: Vercel or Supabase was not asked. */
function refusalOf(event: string, data: AuditEntry['data']): Refusal | null {
  let line: string | null = null;
  if (event === 'run-key-refused') line = `${cut(data.path)}: ${cut(data.reason)}`;
  else if (event === 'github-refused') line = `GitHub ${cut(data.method)} ${cut(data.path)}: ${cut(data.reason)}`;
  else if (event === 'mcp-call' && String(data.outcome).startsWith('refused')) line = `MCP ${cut(data.server)} ${cut(data.tool)}: ${cut(data.outcome)}`;
  else if (event === 'ws-egress-refused') line = `${cut(data.host)}: ${cut(data.reason)}`;
  else if (event === 'launch-withheld') line = `the launch: ${cut(data.reason)}`;
  return line === null ? null : { workspace: String(data.workspace), line, vendor: event === 'run-key-refused' };
}

/** What one trial run gathers while it goes. */
export class TrialRun {
  /** The approved queries sent to the database, and those it answered, each by {@link queryKey}. */
  readonly attempted = new Set<string>();
  readonly answered = new Set<string>();
  /** What the workspace said at the end of the turn; null: it did not take it for a trial. */
  said: PromptRunTrial | null = null;
  /** What the run left, where it was sent files. */
  left: RunReturn | null = null;
  workspaceId: string | null = null;
  private closed = false;
  /** Heard as they happened: the audit log is never read back, which would load all of it. */
  private heard: Refusal[] = [];
  private readonly hear = (event: string, data: AuditEntry['data']): void => {
    const refusal = refusalOf(event, data);
    if (!refusal || (this.workspaceId !== null && refusal.workspace !== this.workspaceId)) return;
    const known = this.heard.some((had) => had.workspace === refusal.workspace && had.line === refusal.line);
    if (!known && this.heard.length < HEARD_MAX) this.heard.push(refusal);
  };

  constructor(
    private readonly host: CloudHost,
    /** Writes the workspace down for a host that restarts; false once this run is no longer the automation's trial. */
    private readonly claim: (workspaceId: string) => boolean,
  ) {
    host.store.heard.add(this.hear);
  }

  /**
   * Its workspace is there. One made after the trial ended, or after the approval
   * changed while it was being made, is not taken for the trial's.
   */
  entered(workspaceId: string): void {
    if (this.closed || !this.claim(workspaceId)) return;
    this.workspaceId = workspaceId;
    this.heard = this.heard.filter((refusal) => refusal.workspace === workspaceId);
    let mine = going.get(this.host);
    if (!mine) going.set(this.host, (mine = new Map()));
    mine.set(workspaceId, this);
  }

  /** What was refused in its workspace since it began. `vendor`: of those, what Vercel or Supabase was not asked. */
  refusals(): { all: string[]; vendor: string[] } {
    const mine = this.heard.filter((refusal) => refusal.workspace === this.workspaceId);
    return { all: mine.map((r) => r.line), vendor: mine.filter((r) => r.vendor).map((r) => r.line) };
  }

  close(): void {
    this.closed = true;
    this.host.store.heard.delete(this.hear);
    const mine = going.get(this.host);
    if (this.workspaceId && mine?.get(this.workspaceId) === this) mine.delete(this.workspaceId);
  }
}

const named = (items: string[]): string => `${items.slice(0, 3).join('; ')}${items.length > 3 ? ` and ${items.length - 3} more` : ''}`;

/** What the person is told of the approved command, which a trial runs for real. */
function commandRan(spec: PromptAutomationSpec, run: TrialRun, starts: number): string | null {
  if (!spec.uses.command || !run.workspaceId) return null;
  if (starts > 1) return 'your command may have run twice, as real runs would: your cloud host restarted during the first try';
  const command = run.left?.command;
  if (!command || (!command.counted && command.attempts.length === 0)) return 'your command may have run, as a real run would';
  return `your command ran ${command.attempts.length > 1 ? `${command.attempts.length} times` : 'once'}, as a real run would`;
}

/**
 * `end`: how the turn ended; `error`: why there was no end; `signIn`: why the
 * agent's sign-in cannot be used now; `starts`: the tries made.
 */
export function judgeTrial(
  spec: PromptAutomationSpec,
  run: TrialRun,
  end: { counted: boolean; reason: string | null } | null,
  error: string | null,
  { signIn, starts }: { signIn: string | null; starts: number },
): Pick<PromptTrial, 'state' | 'found' | 'why'> & { report: PromptTrialReport } {
  const refused = run.refusals();
  const missing = (run.left?.missing ?? []).slice(0, LISTED_MAX).map(cut);
  const queries = {
    approved: new Set(spec.uses.queries.map(queryKey)).size,
    attempted: run.attempted.size,
    answered: run.answered.size,
    refused: refused.vendor.filter((line) => /approved queries|query cannot be sent/.test(line)).length,
  };
  const command = run.left?.command ?? null;

  const failed: string[] = [];
  if (error !== null) failed.push(error);
  else if (!end?.counted) failed.push(end?.reason ?? 'the run failed');
  else if (!run.said) failed.push('your cloud workspace did not run it as a trial: upgrade your cloud');
  else if (spec.uses.command && !command?.counted) failed.push(command ? 'its command did not succeed' : 'whether its command ran could not be read');
  // A script may take a refused answer for an empty one, and say nothing is wrong.
  if (refused.vendor.length > 0) failed.push(`${refused.vendor.length === 1 ? 'a request was' : 'requests were'} refused: ${named(listed(refused.vendor))}`);
  if (failed.length > 0 && signIn !== null && !failed.includes(signIn)) failed.push(signIn);

  // Tried only where the run says it did; with a command, also only where the command found something.
  const tried = run.said?.tried === true;
  const printed = Boolean(command?.counted && !command.quiet);
  const found = tried && (!spec.uses.command || printed);
  const said = !tried && run.said?.why ? cut(run.said.why) : null;
  const untried: string[] = [];
  if (!found && spec.uses.command && !printed) {
    untried.push('the approved command found nothing, and it cannot be made to find something');
    if (tried) untried.push('only what the agent does then was tried, on a made-up finding');
    if (queries.answered < queries.approved) untried.push(`${queries.answered} of ${queries.approved} approved queries were answered`);
  } else if (!found && spec.uses.command) {
    untried.push('the command printed something, but the run did not do what the job does with a finding');
  } else if (!found && said === null) {
    untried.push('the run did not try it');
  }
  if (!found && said !== null) untried.push(said);
  // Said too where it did not fail the trial: the person is shown `why`, not the report.
  const other = listed(refused.all.filter((line) => !refused.vendor.includes(line)));
  const unanswered = queries.attempted - queries.answered;
  const noticed = [
    ...(other.length > 0 ? [`it was refused: ${named(other)}`] : []),
    ...(unanswered > 0 ? [`${unanswered} approved ${unanswered === 1 ? 'query' : 'queries'} got no answer`] : []),
    ...(missing.length > 0 ? [`it did not find ${named(missing)}`] : []),
    ...(run.said?.asked ? ['it asked for you, which a run nobody watches has to wait on'] : []),
  ];

  const ran = commandRan(spec, run, starts);
  // What the command did is never what the length cuts off.
  const rest = (failed.length > 0 ? [...failed, ...noticed] : [...untried, ...noticed]).join('; ').slice(0, WHY_MAX - (ran ? ran.length + 2 : 0));
  return {
    state: failed.length > 0 ? 'failed' : 'passed',
    found: found ? 'exercised' : 'not-exercised',
    why: [rest, ran].filter(Boolean).join('; ') || null,
    report: { command: ran, refused: listed(refused.all), missing, queries },
  };
}

/** What the trials ask of the firings (host-prompt-automation-run.ts). */
export type TrialRunner = {
  busy(automationId: string): boolean;
  trial(spec: PromptAutomationSpec, run: string, trial: TrialRun): Promise<{ counted: boolean; reason: string | null }>;
};

export class PromptTrials {
  /** By automation: the approval of the trial this process is making. */
  private readonly active = new Map<string, { specHash: string; approvedAt: number }>();

  constructor(
    private readonly host: CloudHost,
    private readonly runner: TrialRunner,
  ) {}

  /** The approval a trial of this automation is going for, or null. */
  going(automationId: string): { specHash: string; approvedAt: number } | null {
    return this.active.get(automationId) ?? null;
  }

  /** Start each trial that is owed and can go: after it was asked for, and on each tick. */
  pump(): void {
    if (this.host.locked || this.host.hostState !== 'serving' || !poolOf(this.host)?.pool.ready) return;
    for (const id of promptStore(this.host).owedTrials()) {
      if (this.active.has(id) || this.runner.busy(id)) continue;
      void this.make(id).catch((err: unknown) => this.host.say(`a trial run failed: ${err instanceof Error ? err.name : 'error'}`));
    }
  }

  private async make(id: string): Promise<void> {
    const store = promptStore(this.host);
    const record = store.trialRecord(id);
    const ready = store.trialReady(id);
    if (!record || !ready) return;
    const { spec, approvedAt } = ready;
    const specHash = promptSpecHash(spec);
    const same = (now: typeof record | null) => now?.trial.specHash === specHash && now.trial.approvedAt === approvedAt;
    if (!same(record)) return;
    this.active.set(id, { specHash, approvedAt });
    try {
      // A run here that this process is not making: an earlier one's, which may still be going.
      if (record.workspaceId) {
        await poolOf(this.host)!.pool.stop(record.workspaceId, 'the cloud host restarted during a trial run');
        // The approval may have changed while it stopped.
        if (!same(store.trialRecord(id))) return;
      }
      if (record.starts >= STARTS_MAX) {
        const ran = spec.uses.command && record.workspaceId ? '; your command may have run each time, as a real run would' : '';
        store.setTrialRecord(id, { ...record, trial: { ...record.trial, state: 'failed', at: this.host.now(), why: `your cloud host restarted during the trial run${ran}` } });
        return;
      }
      const run = `${PROMPT_TRIAL_RUN_PREFIX}${randomBytes(12).toString('hex')}`;
      const going = { ...record, run, starts: record.starts + 1 };
      store.setTrialRecord(id, going);
      const trial = new TrialRun(this.host, (workspaceId) => {
        if (store.trialRecord(id)?.run !== run) return false;
        store.setTrialRecord(id, { ...going, workspaceId });
        return true;
      });
      let end: { counted: boolean; reason: string | null } | null = null;
      let error: string | null = null;
      try {
        end = await this.runner.trial(spec, run, trial);
      } catch (err) {
        error = err instanceof Error ? err.message : 'the run failed';
      } finally {
        trial.close();
      }
      // A host that is stopping or locked says nothing of it; nor does one of an approval since replaced or removed.
      if (this.host.locked || this.host.store.stopped || store.trialRecord(id)?.run !== run) return;
      let signIn: string | null = null;
      try {
        requireSignIn(this.host, spec, false);
      } catch (err) {
        signIn = (err as Error).message;
      }
      const judged = judgeTrial(spec, trial, end, error, { signIn, starts: going.starts });
      store.setTrialRecord(id, { starts: going.starts, run, trial: { ...record.trial, ...judged, at: this.host.now() } });
      this.host.audit('automation-trial', { id, state: judged.state, found: judged.found });
    } finally {
      this.active.delete(id);
    }
  }
}
