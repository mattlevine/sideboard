/**
 * One firing of a prompt automation on the cloud host
 * (docs/system/cloud-automations-prompts.md): the claim asks for the run, the
 * automation's workspace is found or made and woken, it is sent the run's files
 * and one `prompt-run` operation, and the turn's own event says how it ended. A
 * run that counted gives its state back. A firing shares the command
 * automations' places, money and stops. A restarted host follows the run it left
 * (`resume`).
 */
import { opFingerprint } from '../op-envelope.js';
import { promptRunLimitMs, promptSpecHash } from '../automation/prompt-spec.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import type { AutomationOccurrence } from '../automation/types.js';
import { SIGN_IN_LABELS, isSignInService } from '../sign-in.js';
import { PROMPT_RUN_OP, PROMPT_RUN_PRINCIPAL, promptRunEndOf, type PromptRunPayload } from '../workspace/prompt-run-wire.js';
import type { CloudHost } from './cloud-host.js';
import { onJournaled } from './host-asks.js';
import { sayOfRun } from './host-automation-alerts.js';
import type { AutomationOutcome } from './host-automation-lead.js';
import type { AutomationSandboxes } from './host-automation-run.js';
import { sendRunFiles } from './host-prompt-automation-folder.js';
import { postRunOf, sendPost } from './host-prompt-automation-post.js';
import { reportRun, takeLeft, type RunReport } from './host-prompt-automation-report.js';
import { promptStore, type PromptRunNote } from './host-prompt-automation-store.js';
import { retireWorkspace, runWorkspace, workspacesOf } from './host-prompt-automation-workspace.js';
import { pushOf } from './host-push.js';
import { askForSignIn, signInViews, usableSignIn } from './host-sign-in.js';
import { poolOf, reachWorkspace } from './host-takeover.js';
import { isRunRow } from './pool-runs.js';

/** A run that reached its limit with a question open: said to the person, and not a failure to alert on. */
export const STILL_WAITING = 'it is still waiting for your answer';

/** The firing stops itself before its claim runs out, so what stopped it is what gets recorded. */
const STOP_MARGIN_MS = 60_000;
/** A machine unheard this long, after it was given the run, is not running it. */
const GONE_MS = 2 * 60_000;
const BUDGET_READ_MS = 60_000;
const RETRY_MS = 5_000;
/** A post nobody waits for, after a restart: the next firing does, so it is not tried for ever. */
const UNWAITED_SEND_MS = 2 * 60_000;

const NOT_READY = 'this automation is not ready to run in your cloud';
const PAST_TIME = 'it ran past the time a run may take';
const WENT_AWAY = 'your cloud workspace stopped during the run';
/** Stops after which what the run left is still asked for: nobody turned it off, and there is money for it. */
const STILL_ASKED = new Set([STILL_WAITING, PAST_TIME, WENT_AWAY]);

export type PromptRunOptions = {
  /** Tests: how long one firing has. */
  limitMs?: number;
  /** Tests: how long before a lost answer is asked for again. */
  retryMs?: number;
  /** A run counted and its state could not be kept, so the next starts from the older one. */
  stateNotKept?: (spec: PromptAutomationSpec, reason: string) => void;
};

/** How a run's turn ended. `said`: the reason is the model's words, not the host's. */
type End = NonNullable<ReturnType<typeof promptRunEndOf>> & { said: boolean };

function endOf(body: Record<string, unknown>): End | null {
  const end = promptRunEndOf(body);
  if (!end) return null;
  const cannot = (body.promptRun as { cannot?: unknown }).cannot;
  return { ...end, said: typeof cannot === 'string' && cannot !== '' };
}

/** The chat a run's firing talks in, new each time. */
const chatOf = (run: string) => `auto_${run.replace(/^cloud-/, '')}`;

/** The operation's id, the same however often it is sent. */
const opOf = (run: string) => `pr-${run.replace(/^cloud-/, '')}`;

type Active = {
  run: string;
  deadline: number;
  workspaceId: string | null;
  /** The workspace has the operation: its machine going now ends the run. */
  sent: boolean;
  /** The turn has ended: the time limit no longer says anything of it. */
  done: boolean;
  /** The answer to the run's post, while it is waited for: the time limit is its limit too. */
  post: { run: string; settle: (end: End) => void } | null;
  /** When the machine was last found unheard. */
  awayAt: number | null;
  /** What was sent, held here too: the claims may record the run, and drop the stored one, first. */
  note: PromptRunNote | null;
  /** The firing is over: nothing of it is sent again. */
  over: boolean;
  /** Why it was stopped from outside; null while it goes. */
  halted: string | null;
  /** The machine is busy with something this firing did not start: it is left alone. */
  leave: boolean;
  fail: (why: Error) => void;
  settle: (end: End) => void;
};

export class PromptRuns {
  /** By automation: one firing of each at a time. */
  private readonly active = new Map<string, Active>();
  private budgetRead = Number.NEGATIVE_INFINITY;
  /** Runs this process saw to their end: what one left going, it left on purpose. */
  private readonly seen = new Set<string>();
  /** By automation: a machine being stopped outside a firing. The next one waits for it. */
  private readonly stopping = new Map<string, Promise<void>>();
  /** Runs whose reason for not counting is the model's words. */
  private readonly said = new Set<string>();

  constructor(
    private readonly host: CloudHost,
    private readonly runner: AutomationSandboxes,
    private readonly o: PromptRunOptions = {},
  ) {
    onJournaled(host, (workspaceId, kind, body) => this.heard(workspaceId, kind, body));
    runner.stopHooks.add((reason) => void this.stopAll(reason));
  }

  /** Held by the host, or with a run whose end is still to be told, switched off meanwhile or not. */
  holds(automationId: string): boolean {
    const store = promptStore(this.host);
    return this.active.has(automationId) || store.holds(automationId) || store.runNote(automationId) !== null;
  }

  /** Resolves when the turn counts; throws with why when it does not. */
  async run({ id }: AutomationOccurrence, run: string): Promise<void> {
    const spec = promptStore(this.host).ready(id);
    if (!spec) throw new Error(NOT_READY);
    const deadline = this.host.now() + (this.o.limitMs ?? promptRunLimitMs(spec.when) - STOP_MARGIN_MS);
    await this.go(spec, { run, deadline, workspaceId: null });
  }

  /**
   * The same firing for a claim an earlier process made: followed where it was
   * sent, or started where it never got that far. One turned off since is stopped.
   * Not `async`: a throw means it cannot say yet, so the claim stays and this is
   * asked again, where a rejection would end the run.
   */
  resume({ id }: AutomationOccurrence, run: string): Promise<void> {
    if (this.host.locked || this.host.hostState !== 'serving' || !poolOf(this.host)?.pool.ready) {
      throw new Error('your cloud cannot say yet how the run ended');
    }
    const store = promptStore(this.host);
    const note = store.runNote(id);
    if (note?.run !== run) return Promise.reject(new Error('your cloud host restarted before the run started'));
    const spec = store.ready(id);
    // Sent under an approval that has changed since: the operation is not the one the workspace has.
    const changed = spec !== null && note.sentAs !== undefined && note.sentAs !== promptSpecHash(spec);
    if (spec && !changed) return this.go(spec, note);
    const why = changed ? 'its approval changed' : !store.holds(id) ? 'deleted' : store.paused(id) ? 'paused' : NOT_READY;
    return this.stop(id, why).then(() => Promise.reject(new Error(why)));
  }

  /**
   * How a run this process did not start ended, where the journal has it: asked
   * before its claim is timed out, so one that finished is told as it went.
   */
  finished({ id }: AutomationOccurrence, run: string): End | null {
    const note = promptStore(this.host).runNote(id);
    if (note?.run !== run || note.workspaceId === null) return null;
    const end = this.journaledEnd(note.workspaceId, run);
    if (!end) return null;
    this.seen.add(run);
    if (end.said) this.said.add(run);
    const { workspaceId } = note;
    const spec = promptStore(this.host).spec(id);
    // Its state is asked for before the machine stops; the next firing waits for both.
    this.whileStopping(id, async () => {
      const told = spec && (await this.takeBack(spec, workspaceId, note, end.counted));
      if (told?.post) await this.sendUnwaited(spec!, run, workspaceId, told.post);
      await this.stopIfIdle(workspaceId);
    });
    return end;
  }

  /** Sent, its turn not waited for: the run is already recorded. */
  private async sendUnwaited(spec: PromptAutomationSpec, run: string, workspaceId: string, text: string): Promise<void> {
    const until = Date.now() + UNWAITED_SEND_MS;
    try {
      await sendPost(this.host, spec, run, workspaceId, text, async () => {
        await new Promise((resolve) => setTimeout(resolve, this.o.retryMs ?? RETRY_MS).unref?.());
        if (this.host.locked || Date.now() >= until) throw new Error('your cloud workspace did not take it');
      });
    } catch (err) {
      this.unanswered(spec, err);
    }
  }

  private unanswered(spec: PromptAutomationSpec, err: unknown): void {
    const why = err instanceof Error ? err.message : 'it failed';
    sayOfRun(this.host, spec, { key: `unanswered:${spec.id}`, title: `${spec.name}: its post was not answered`, text: why, daily: true });
  }

  /** Whether a claim run is one this side wrote down. */
  saidByModel(run: string): boolean {
    return this.said.has(run);
  }

  /**
   * A claim's end. One whose run this process never saw to its end (the claim ran
   * out while the host could not say) may still have its turn going: it is stopped,
   * and the next firing waits for that, so `reset` does not stash under it.
   */
  ended({ id, run }: AutomationOutcome): void {
    const saw = this.seen.delete(run);
    this.said.delete(run);
    const store = promptStore(this.host);
    const note = store.runNote(id);
    if (note?.run !== run) return;
    if (note.workspaceId && !saw && !this.active.has(id)) this.stopAbandoned(id, note.workspaceId);
    store.clearRunNote(id);
  }

  private stopAbandoned(automationId: string, workspaceId: string): void {
    this.whileStopping(automationId, async () => void (await poolOf(this.host)?.pool.stop(workspaceId, 'the automation run reached its time limit')));
  }

  private whileStopping(automationId: string, stop: () => Promise<void>): void {
    const stopped = stop()
      .catch((err: unknown) => this.say('an automation’s workspace was not stopped', err))
      .finally(() => this.stopping.delete(automationId));
    this.stopping.set(automationId, stopped);
  }

  private async stopIfIdle(workspaceId: string): Promise<void> {
    const attached = poolOf(this.host);
    if (attached && (await attached.workspaces.confirmIdle(workspaceId))) await attached.pool.stop(workspaceId, 'the automation run ended');
  }

  private async go(spec: PromptAutomationSpec, from: PromptRunNote): Promise<void> {
    const { id } = spec;
    const { run, deadline, workspaceId } = from;
    if (this.active.has(id)) throw new Error('a run of this automation is going');
    let fail!: (why: Error) => void;
    const halted = new Promise<never>((_, reject) => (fail = reject));
    halted.catch(() => {});
    let settle!: (end: End) => void;
    const ended = new Promise<End>((resolve) => (settle = resolve));
    const a: Active = { run, deadline, workspaceId, sent: workspaceId !== null, done: false, post: null, awayAt: null, note: workspaceId === null ? null : promptStore(this.host).runNote(id), over: false, halted: null, leave: false, fail, settle };
    this.active.set(id, a);
    let release: (() => void) | null = null;
    try {
      this.check(a);
      promptStore(this.host).setRunNote(id, from);
      // Not raced: one that stops waiting must not take a place afterwards.
      release = await this.runner.place(() => this.check(a));
      const end = await Promise.race([workspaceId === null ? this.fire(a, spec, ended) : this.follow(a, spec, workspaceId, ended), halted]);
      a.done = true;
      // Not raced: the turn is over, so only what it left is asked for.
      const told = await this.takeBack(spec, a.workspaceId!, a.note, end.counted);
      if (told?.post && !a.halted) await this.answer(a, spec, told.post, halted);
      if (end.counted && told?.failed) throw new Error(told.failed);
      this.counted(end);
    } catch (err) {
      // A run cut off may have had its command's word already.
      if (!a.done && a.sent && a.halted && STILL_ASKED.has(a.halted)) {
        await this.takeBack(spec, a.workspaceId!, a.note, false).catch((e: unknown) => this.say('what a run left was not taken', e));
      }
      throw err;
    } finally {
      a.over = true;
      release?.();
      await this.rest(a).catch((err: unknown) => this.say('an automation’s workspace was not stopped', err));
      this.seen.add(run);
      this.active.delete(id);
    }
  }

  private check(a: Active): void {
    if (a.halted) throw new Error(a.halted);
    if (a.over) throw new Error('the firing is over');
    if (this.host.locked) throw new Error('your cloud is locked');
    if (this.host.hostState !== 'serving') throw new Error('your cloud host is not serving yet');
  }

  private async pause(a: Active): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.o.retryMs ?? RETRY_MS).unref?.());
    this.check(a);
  }

  private async fire(a: Active, spec: PromptAutomationSpec, ended: Promise<End>): Promise<End> {
    this.check(a);
    this.checkSignIn(spec);
    const attached = poolOf(this.host)!;
    // Read before a machine is made or woken: an unreadable or spent budget starts nothing.
    const refusal = await this.runner.budget.refusal(workspacesOf(this.host, spec.id)[0]?.machineId ?? '');
    if (refusal) throw new Error(refusal.reason);
    await this.stopping.get(spec.id);
    this.check(a);
    const made = await runWorkspace(this.host, spec, a.run, () => this.pause(a));
    a.workspaceId = made.workspaceId;
    if (!promptStore(this.host).holds(spec.id)) {
      // Removed while the create was in flight: what it made goes too.
      a.workspaceId = null;
      await retireWorkspace(this.host, made.workspaceId);
      throw new Error('deleted');
    }
    this.check(a);
    if (!(await reachWorkspace(attached, made.workspaceId))) throw new Error('your cloud workspace did not start');
    if (!made.fresh && !(await attached.workspaces.confirmIdle(made.workspaceId))) {
      a.leave = true;
      throw new Error('an earlier run there has not finished');
    }
    this.check(a);
    const carried = promptStore(this.host).files.bundle(spec, a.run);
    const files = carried && { digest: carried.digest, stateSeq: carried.stateSeq, sources: carried.sources };
    // Before the send: from here on the workspace may have it.
    a.note = { run: a.run, deadline: a.deadline, workspaceId: made.workspaceId, sentAs: promptSpecHash(spec), ...(files ? { files } : {}) };
    promptStore(this.host).setRunNote(spec.id, a.note);
    if (carried) await sendRunFiles(this.host, made.workspaceId, a.run, carried);
    this.check(a);
    const refused = await this.send(a, spec, made.workspaceId, files?.digest ?? null);
    if (refused !== null) throw new Error(refused);
    a.sent = true;
    return ended;
  }

  /**
   * A run an earlier process sent, or was sending: the same operation again,
   * which a workspace that has it answers from its receipt, while the turn is
   * waited for. A refusal is kept against the operation, so it ends the run.
   */
  private async follow(a: Active, spec: PromptAutomationSpec, workspaceId: string, ended: Promise<End>): Promise<End> {
    const files = promptStore(this.host).runNote(spec.id)?.files;
    if (files) await this.sendAgain(a, spec, workspaceId, files.digest);
    const refused = this.send(a, spec, workspaceId, files?.digest ?? null).then(
      (why) => (why === null ? ended : Promise.reject(new Error(why))),
      // It gave up with the firing, which says why itself.
      () => ended,
    );
    return Promise.race([ended, refused]);
  }

  /**
   * The files of a run whose workspace never got the operation, so it can be
   * sent. Only the same bytes: where they have changed since, the operation goes
   * alone, and a workspace without them refuses it.
   */
  private async sendAgain(a: Active, spec: PromptAutomationSpec, workspaceId: string, digest: string): Promise<void> {
    for (;;) {
      this.check(a);
      const [answer] = await poolOf(this.host)!.workspaces.opStatus(workspaceId, [{ opId: opOf(a.run), owner: PROMPT_RUN_PRINCIPAL }], true);
      // It has a receipt: the run was taken or refused there, and nothing is laid out under it.
      if (answer?.state === 'applied' || answer?.state === 'refused') return;
      if (answer?.state === 'none') break;
      await this.pause(a);
    }
    const again = promptStore(this.host).files.bundle(spec, a.run);
    if (again?.digest === digest) await sendRunFiles(this.host, workspaceId, a.run, again);
  }

  /**
   * What the run left: its findings told (host-prompt-automation-report.ts) and,
   * from one that counted, its state into the host's set. Null: it leaves nothing
   * to ask for.
   */
  private async takeBack(spec: PromptAutomationSpec, workspaceId: string, note: PromptRunNote | null, counted: boolean): Promise<RunReport | null> {
    if (!note || (!note.files && !spec.uses.postsTo)) return null;
    const taken = await takeLeft(this.host, workspaceId, spec, note.run);
    const store = promptStore(this.host);
    if (this.host.locked || !store.holds(spec.id)) return null;
    const told = reportRun(this.host, spec, note.run, taken);
    const same = () => !this.host.locked && store.spec(spec.id) !== null && promptSpecHash(store.spec(spec.id)!) === note.sentAs;
    // Only under the approval it was sent under: one replaced since keeps nothing of this run's.
    if (!counted || !note.files || !spec.uses.state.length || !same()) return told;
    let why = taken.why;
    try {
      if (taken.left) why = store.files.keepState(spec, note.files, taken.left);
    } catch (err) {
      why = err instanceof Error ? err.message : 'it could not be taken';
    }
    if (why && same()) this.o.stateNotKept?.(spec, why);
    return told;
  }

  /** The run's post, answered inside the same firing. One that cannot be is told, and changes nothing of the run. */
  private async answer(a: Active, spec: PromptAutomationSpec, text: string, halted: Promise<never>): Promise<void> {
    const answered = new Promise<End>((settle) => (a.post = { run: postRunOf(a.run), settle }));
    try {
      const sent = sendPost(this.host, spec, a.run, a.workspaceId!, text, () => this.pause(a));
      const end = await Promise.race([sent.then(() => answered), halted]);
      if (!end.counted) throw new Error(end.reason ?? 'the turn failed');
    } catch (err) {
      this.unanswered(spec, err);
    } finally {
      a.post = null;
    }
  }

  private counted(end: End): void {
    if (end.counted) return;
    if (end.said) this.said.add(end.run);
    throw new Error(end.reason ?? 'the run failed');
  }

  private journaledEnd(workspaceId: string, run: string): End | null {
    for (const entry of this.host.journal.all()) {
      const end = entry.kind === 'turn' && entry.body.workspace === workspaceId ? endOf(entry.body) : null;
      if (end?.run === run) return end;
    }
    return null;
  }

  private checkSignIn(spec: PromptAutomationSpec): void {
    const service = spec.agent;
    if (!isSignInService(service)) return;
    const items = this.host.store.vault().items;
    const revoked = new Set(this.host.state.revoked);
    if (usableSignIn(items, service, revoked)) return;
    const rejected = signInViews(items, revoked).some((v) => v.service === service && v.state === 'rejected');
    askForSignIn(this.host, service, rejected ? 'rejected' : 'missing');
    throw new Error(`sign in to ${SIGN_IN_LABELS[service]} for your cloud (Settings → Cloud)`);
  }

  /**
   * Sent again, under the same id, until the workspace says it has it: its
   * receipt runs it once. Returns why it was refused, or null once it has it.
   */
  private async send(a: Active, spec: PromptAutomationSpec, workspaceId: string, bundle: string | null): Promise<string | null> {
    const payload: PromptRunPayload = {
      run: a.run,
      chatId: chatOf(a.run),
      title: spec.name,
      text: `[Scheduled: ${spec.name}]\n${spec.prompt}`,
      attachments: spec.attachments,
      bundle,
      model: spec.model,
      effort: spec.effort,
      fast: spec.fast,
      planMode: spec.planMode,
      reset: true,
      ...(spec.uses.postsTo ? { postsTo: spec.uses.postsTo.title } : {}),
    };
    const asked = { kind: PROMPT_RUN_OP, target: `workspace:${workspaceId}`, principal: PROMPT_RUN_PRINCIPAL, payload };
    const op = { opId: opOf(a.run), ...asked, fp: opFingerprint(asked), createdAt: this.host.now() };
    for (;;) {
      this.check(a);
      const answer = await poolOf(this.host)!.workspaces.forward(workspaceId, op, { wake: true });
      if (answer.state === 'applied') return null;
      const reason = (answer.outcome as { reason?: unknown } | undefined)?.reason;
      if (answer.state === 'refused') return String(reason ?? 'your cloud workspace would not take the run');
      await this.pause(a);
    }
  }

  private heard(workspaceId: string, kind: string, body: Record<string, unknown>): void {
    if (kind === 'ask') {
      // A question from a run nobody is watching is pushed; the journal tells each one once.
      if (isRunRow(this.host.machines.byWorkspace(workspaceId))) pushOf(this.host).alert('ask');
      return;
    }
    if (kind !== 'turn') return;
    const end = endOf(body);
    if (!end) return;
    for (const a of this.active.values()) {
      if (a.workspaceId !== workspaceId) continue;
      if (a.run === end.run) a.settle(end);
      else if (a.post?.run === end.run) a.post.settle(end);
    }
  }

  /** A question of this run's chat is open. An earlier run's, left unanswered, says nothing of this one. */
  private waiting({ workspaceId, run }: Active): boolean {
    const asks = workspaceId ? poolOf(this.host)?.workspaces.rows[workspaceId]?.asks : null;
    return Object.values(asks ?? {}).some((ask) => !ask.resolvedBy && ask.chatId === chatOf(run));
  }

  private halt(a: Active, reason: string): void {
    if (a.halted) return;
    a.halted = reason;
    a.fail(new Error(reason));
    this.runner.wake();
  }

  /**
   * After a firing: a question left open keeps its workspace as it is, to be
   * answered; anything else it was running is stopped.
   */
  private async rest(a: Active): Promise<void> {
    const attached = poolOf(this.host);
    if (!attached || !a.workspaceId || a.leave) return;
    if (a.halted === STILL_WAITING) return;
    if (a.halted) return void (await attached.pool.stop(a.workspaceId, a.halted));
    if (!this.waiting(a)) await this.stopIfIdle(a.workspaceId);
  }

  /** A pause or a delete: the run that is going ends, and its machine stops. */
  async stop(automationId: string, reason: string): Promise<void> {
    const a = this.active.get(automationId);
    if (a) this.halt(a, reason);
    await this.stopMachines(workspacesOf(this.host, automationId).map((r) => r.workspaceId), reason);
  }

  /** Deleted: its workspace goes too, once a Mac has the copy of its chats. */
  async remove(automationId: string): Promise<void> {
    await this.stop(automationId, 'deleted');
    for (const row of workspacesOf(this.host, automationId)) if (row.machineId) await retireWorkspace(this.host, row.workspaceId);
  }

  /** Lock and the automations' budget: every firing ends and every machine of one stops. */
  async stopAll(reason: string): Promise<void> {
    for (const a of this.active.values()) this.halt(a, reason);
    await this.stopMachines(this.host.machines.all().filter(isRunRow).map((r) => r.workspaceId), reason);
  }

  private async stopMachines(workspaceIds: string[], reason: string): Promise<void> {
    const attached = poolOf(this.host);
    if (!attached) return;
    const running = attached.pool.runningIds();
    for (const id of workspaceIds) {
      const machineId = this.host.machines.byWorkspace(id)?.machineId;
      if (machineId && running.has(machineId)) await attached.pool.stop(id, reason).catch((err: unknown) => this.say('an automation’s workspace was not stopped', err));
    }
  }

  private say(what: string, err: unknown): void {
    this.host.say(`${what}: ${err instanceof Error ? err.name : 'error'}`);
  }

  /** Each tick of the automations' clock: time limits, lost machines, Lock, and the month's reading. */
  tick(): void {
    const now = this.host.now();
    for (const a of this.active.values()) {
      const waiting = this.waiting(a);
      if (this.host.locked) this.halt(a, 'your cloud is locked');
      else if (a.done && !a.post) continue;
      // An answer past the limit is stopped even with a question open, or the next run could not start.
      else if (now >= a.deadline) this.halt(a, waiting && !a.done ? STILL_WAITING : PAST_TIME);
      else if (a.sent) {
        const machineId = this.host.machines.byWorkspace(a.workspaceId!)?.machineId;
        if (machineId && this.host.router.control(machineId)) a.awayAt = null;
        else if (now - (a.awayAt ??= now) >= GONE_MS) this.halt(a, waiting ? STILL_WAITING : WENT_AWAY);
      }
    }
    this.readBudget(now);
  }

  /** While any run workspace exists: its lease waits on a reading that can be trusted. */
  private readBudget(now: number): void {
    if (this.host.locked || now - this.budgetRead < BUDGET_READ_MS) return;
    if (!this.host.machines.all().some((r) => isRunRow(r) && r.state !== 'archived' && r.state !== 'failed')) return;
    this.budgetRead = now;
    void this.runner.budget.read().catch((err: unknown) => this.say('the automations’ spend was not read', err));
  }
}

const runs = new WeakMap<CloudHost, PromptRuns>();

export const promptRunsOf = (host: CloudHost): PromptRuns | null => runs.get(host) ?? null;

export function startPromptRuns(host: CloudHost, runner: AutomationSandboxes, options?: PromptRunOptions): PromptRuns {
  const made = new PromptRuns(host, runner, options);
  runs.set(host, made);
  return made;
}
