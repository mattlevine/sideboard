/**
 * The trial run an approval needs before it arms
 * (docs/system/cloud-automations-prompts.md): the approved prompt once, in the
 * automation's own workspace, under a real run's limits and seal, while the
 * automation is paused. It acts for nobody: no claim, no run history, no alert,
 * no push, no state kept, no write to GitHub and no MCP call that changes
 * anything. What it is judged by is the host's own record of it: how the turn
 * ended, what the audit log says was refused, and what the run says it did not
 * find.
 */
import { randomBytes } from 'node:crypto';
import type { AuditEntry } from '../audit-log.js';
import type { CloudHarnessId } from '../harnesses.js';
import { promptSpecHash } from '../automation/prompt-spec.js';
import { PROMPT_TRIAL_RUN_PREFIX, type PromptAutomationSpec, type PromptTrial, type PromptTrialReport } from '../automation/prompt-types.js';
import type { PromptRunPayload, PromptRunTrial } from '../workspace/prompt-run-wire.js';
import type { RunReturn } from '../workspace/run-folder-wire.js';
import type { CloudHost } from './cloud-host.js';
import { promptStore } from './host-prompt-automation-store.js';
import { poolOf } from './host-takeover.js';

/** A trial uses the cheapest model of the approved agent. */
const TRIAL_MODELS: Partial<Record<CloudHarnessId, string>> = { claude: 'haiku', codex: 'gpt-5.6-luna' };
/** A host restart ends a trial's process: it is made once more, and no more. */
const STARTS_MAX = 2;
const LISTED_MAX = 20;
const LINE_MAX = 200;
const WHY_MAX = 600;

/** The `prompt-run` of a trial: the same words, on the cheapest model, said to be a trial. */
export const trialPayload = (spec: PromptAutomationSpec, run: PromptRunPayload): PromptRunPayload => ({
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

/** What one trial run gathers while it goes. */
export class TrialRun {
  /** The approved queries that reached the database. */
  readonly sent = new Set<string>();
  /** What the workspace said at the end of the turn; null: it did not take it for a trial. */
  said: PromptRunTrial | null = null;
  /** What the run left, where it was sent files. */
  left: RunReturn | null = null;
  workspaceId: string | null = null;
  readonly since: number;

  constructor(
    private readonly host: CloudHost,
    /** Written down, for a host that restarts during it. */
    private readonly noted: (workspaceId: string) => void = () => {},
  ) {
    this.since = host.now();
  }

  entered(workspaceId: string): void {
    this.workspaceId = workspaceId;
    let mine = going.get(this.host);
    if (!mine) going.set(this.host, (mine = new Map()));
    mine.set(workspaceId, this);
    this.noted(workspaceId);
  }

  close(): void {
    const mine = going.get(this.host);
    if (this.workspaceId && mine?.get(this.workspaceId) === this) mine.delete(this.workspaceId);
  }
}

const cut = (value: unknown): string => String(value ?? '').slice(0, LINE_MAX);
const listed = (lines: string[]): string[] => [...new Set(lines)].slice(0, LISTED_MAX);

/** What was refused in this workspace since the trial began. `vendor`: of those, what Vercel or Supabase was not asked. */
function refusals(audit: readonly AuditEntry[], workspaceId: string, since: number): { all: string[]; vendor: string[] } {
  const all: string[] = [];
  const vendor: string[] = [];
  for (const { event, time, data } of audit) {
    if (time < since || data.workspace !== workspaceId) continue;
    const held = event === 'refusals-not-recorded';
    const what = held ? data.first : event;
    const more = held ? ` (and ${String(data.count)} more)` : '';
    let line: string | null = null;
    if (what === 'run-key-refused') line = `${cut(data.path)}: ${cut(data.reason)}`;
    else if (what === 'github-refused') line = `GitHub ${cut(data.method)} ${cut(data.path)}: ${cut(data.reason)}`;
    else if (what === 'mcp-call' && String(data.outcome).startsWith('refused')) line = `MCP ${cut(data.server)} ${cut(data.tool)}: ${cut(data.outcome)}`;
    else if (what === 'ws-egress-refused') line = `${cut(data.host)}: ${cut(data.reason)}`;
    else if (what === 'launch-withheld') line = `the launch: ${cut(data.reason)}`;
    if (line === null) continue;
    all.push(`${line}${more}`);
    if (what === 'run-key-refused') vendor.push(`${line}${more}`);
  }
  return { all, vendor };
}

const named = (items: string[]): string => `${items.slice(0, 3).join('; ')}${items.length > 3 ? ` and ${items.length - 3} more` : ''}`;

/** `end`: how the turn ended; `error`: why there was no end. */
export function judgeTrial(
  spec: PromptAutomationSpec,
  run: TrialRun,
  end: { counted: boolean; reason: string | null } | null,
  error: string | null,
  audit: readonly AuditEntry[],
): Pick<PromptTrial, 'state' | 'found' | 'why'> & { report: PromptTrialReport } {
  const refused = run.workspaceId ? refusals(audit, run.workspaceId, run.since) : { all: [], vendor: [] };
  const missing = (run.left?.missing ?? []).slice(0, LISTED_MAX).map(cut);
  const queries = { approved: spec.uses.queries.length, sent: run.sent.size, refused: refused.vendor.filter((line) => /approved queries|query cannot be sent/.test(line)).length };
  const command = run.left?.command ?? null;

  const failed: string[] = [];
  if (error !== null) failed.push(error);
  else if (!end?.counted) failed.push(end?.reason ?? 'the run failed');
  else if (!run.said) failed.push('your cloud workspace did not run it as a trial: upgrade your cloud');
  else if (spec.uses.command && !command?.counted) failed.push(command ? 'its command did not succeed' : 'whether its command ran could not be read');
  // A script may take a refused answer for an empty one, and say nothing is wrong.
  if (refused.vendor.length > 0) failed.push(`${refused.vendor.length === 1 ? 'a request was' : 'requests were'} refused: ${named(listed(refused.vendor))}`);

  const tried = run.said?.tried === true;
  const found = spec.uses.command ? Boolean(command?.counted && !command.quiet) : tried;
  const untried: string[] = [];
  if (!found && spec.uses.command) {
    untried.push('the approved command found nothing, and it cannot be made to find something');
    if (tried) untried.push('only what the agent does then was tried, on a made-up finding');
    if (queries.sent < queries.approved) untried.push(`${queries.sent} of ${queries.approved} approved queries were sent`);
  } else if (!found) {
    untried.push(run.said?.why ? cut(run.said.why) : 'the run did not try it');
  }
  // Said too where it did not fail the trial: the person is shown `why`, not the report.
  const other = listed(refused.all.filter((line) => !refused.vendor.includes(line)));
  const noticed = [
    ...(other.length > 0 ? [`it was refused: ${named(other)}`] : []),
    ...(missing.length > 0 ? [`it did not find ${named(missing)}`] : []),
    ...(run.said?.asked ? ['it asked for you, which a run nobody watches has to wait on'] : []),
  ];

  const why = failed.length > 0 ? [...failed, ...noticed] : [...untried, ...noticed];
  return {
    state: failed.length > 0 ? 'failed' : 'passed',
    found: found ? 'exercised' : 'not-exercised',
    why: why.length > 0 ? why.join('; ').slice(0, WHY_MAX) : null,
    report: { refused: listed(refused.all), missing, queries },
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
    if (record.trial.specHash !== specHash || record.trial.approvedAt !== approvedAt) return;
    this.active.set(id, { specHash, approvedAt });
    try {
      // A run here that this process is not making: an earlier one's, which may still be going.
      if (record.workspaceId) await poolOf(this.host)!.pool.stop(record.workspaceId, 'the cloud host restarted during a trial run');
      if (record.starts >= STARTS_MAX) {
        store.setTrialRecord(id, { ...record, trial: { ...record.trial, state: 'failed', at: this.host.now(), why: 'your cloud host restarted during the trial run' } });
        return;
      }
      const run = `${PROMPT_TRIAL_RUN_PREFIX}${randomBytes(12).toString('hex')}`;
      const going = { ...record, run, starts: record.starts + 1 };
      store.setTrialRecord(id, going);
      const trial = new TrialRun(this.host, (workspaceId) => store.setTrialRecord(id, { ...going, workspaceId }));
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
      this.host.router.refusals.report();
      const judged = judgeTrial(spec, trial, end, error, this.host.store.audit());
      store.setTrialRecord(id, { starts: going.starts, run, trial: { ...record.trial, ...judged, at: this.host.now() } });
      this.host.audit('automation-trial', { id, state: judged.state, found: judged.found });
    } finally {
      this.active.delete(id);
    }
  }
}
