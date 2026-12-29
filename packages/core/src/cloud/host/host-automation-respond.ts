/**
 * The responder's call after a cloud run that was not quiet
 * (docs/system/cloud-automations-responder.md#after-a-run). The run's alert is
 * stored and pushed before this hears of it, and the run path awaits nothing
 * here, so a slow, failing or refused model call delays and loses nothing.
 *
 * What is owed a response is kept, encrypted, so a restart carries on without
 * acting twice. It stops for the person: turned off, paused, deleted or locked,
 * no further model call, lookup or action starts.
 */
import type { ResponderSend } from '../automation/responder-request.js';
import { createResponderMemory, outputHash, remembered, type ResponderMemory, type ResponderMemoryState } from '../automation/responder-memory.js';
import { anthropicResponderModel, type ResponderModel } from '../automation/responder-model.js';
import { actionLine, cleanRecord } from '../automation/responder-report.js';
import { BREAK } from '../automation/responder-prompt.js';
import { respondToRun } from '../automation/responder.js';
import type { ResponderActionRecord, ResponderReport, ResponderTools } from '../automation/responder-types.js';
import { NOTIFICATION_BYTES } from '../automation/sandbox.js';
import type { AutomationRunResult } from '../automation/types.js';
import type { CloudHost } from './cloud-host.js';
import { addReport, alertsOf, responderHooks } from './host-automation-alerts.js';
import { noteModelKey } from './host-automation-status.js';
import { automationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';
import { asNow, capName, earlierAccount, noResponsePush, noResponseReport, type NoResponseWhy } from './host-automation-unanswered.js';
import { responderFor } from './host-responder-setup.js';
import { responderEntries, responderOffs, responderSetups } from './host-responder-store.js';
import { createResponder, responderOn, type Responder } from './host-responder.js';

/** Tests stand in the model and the vendors of actions and lookups. */
export type ResponderSeams = { send?: ResponderSend; model?: ResponderModel };

type Job = {
  run: string;
  alertId: string;
  automationId: string;
  at: number;
  /** How often the responder had been turned off when this was owed. */
  offs: number;
  /** What the model is given: the run without its state. */
  ran: Omit<AutomationRunResult, 'state'>;
  /** A model was asked: after a restart, an action may have left. */
  started?: true;
  /** The output as it was judged (`outputHash`), so a repeat of it is known. */
  hash?: string;
};

const FOLDER = 'q';
/** Runs answered or given up, so hearing of one again owes nothing. */
const DONE = `${FOLDER}/done`;
const DONE_KEPT = 500;
export const RESPONDING_AT_ONCE = 3;
/** Past this a model slower than the schedule leaves the oldest unanswered. */
export const WAITING_PER_AUTOMATION = 5;
/** How often a call that is going is asked whether it still may. */
const LOOK_MS = 500;

const jobName = (run: string): string => `${FOLDER}/${hashName(run)}`;
const memoryName = (id: string): string => `m/${hashName(id)}`;

const seams = new WeakMap<CloudHost, ResponderSeams>();
/** By automation: one call at a time for each. */
const active = new WeakMap<CloudHost, Map<string, { run: string; abort: AbortController }>>();

export function setResponderSeams(host: CloudHost, given: ResponderSeams): void {
  seams.set(host, given);
}

export function responderSeams(host: CloudHost): ResponderSeams {
  const send = seams.get(host)?.send ?? host.opts.automations?.responderSend;
  const model = seams.get(host)?.model ?? host.opts.automations?.responderModel;
  return { ...(send ? { send } : {}), ...(model ? { model } : {}) };
}

function activeOf(host: CloudHost) {
  let held = active.get(host);
  if (!held) active.set(host, (held = new Map()));
  return held;
}

const say = (host: CloudHost, err: unknown): void => host.say(`responder: ${err instanceof Error ? err.name : 'error'}`);

/** Where the machine cut output too long to keep (`cutMiddle`). */
const CUT = /(\n… \d+ KB cut from the middle; [^\n]* …\n)/;

// Scanned by hand: a pattern anchored at the end takes quadratic time over one
// long word, and this runs on the host's event loop.
function withoutLastWord(text: string): string {
  let end = text.length;
  while (end > 0 && !BREAK.test(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}

function withoutFirstWord(text: string): string {
  let at = 0;
  while (at < text.length && !BREAK.test(text[at]!)) at += 1;
  return text.slice(at);
}

/**
 * No part of a value beside a cut: half an address or id reads as a different
 * one, and only a value seen in the output is acted on.
 */
export function wholeWords(text: string, cutAtEnd = false): string {
  const parts = text.split(CUT);
  return parts
    .map((part, i) => {
      if (i % 2) return part;
      const tailless = i < parts.length - 1 || cutAtEnd ? withoutLastWord(part) : part;
      return i > 0 ? withoutFirstWord(tailless) : tailless;
    })
    .join('');
}

function givenToModel(result: AutomationRunResult): Job['ran'] {
  const { state: _state, attempts, notifications, ...rest } = result;
  return {
    ...rest,
    // A command stopped from outside, or for printing too much, may have been stopped mid-word.
    attempts: attempts.map((a) => ({ status: a.status, output: wholeWords(a.output, ['timeout', 'signal', 'overflow'].includes(a.status)) })),
    notifications: notifications.map((n) => wholeWords(n, Buffer.byteLength(n) >= NOTIFICATION_BYTES - 3)),
  };
}

function jobs(host: CloudHost): Job[] {
  const store = automationStore(host);
  return store
    .noteNames(FOLDER)
    .filter((name) => name !== DONE)
    .flatMap((name) => {
      const job = store.note<Job>(name);
      return job ? [job] : [];
    })
    .sort((a, b) => a.at - b.at);
}

function finish(host: CloudHost, job: Job): void {
  const store = automationStore(host);
  noteActed(host, job);
  store.setNote(DONE, [...(store.note<string[]>(DONE) ?? []), job.run].slice(-DONE_KEPT));
  store.setNote(jobName(job.run), null);
}

/** This alert's records, as they stand. */
function recordsOf(host: CloudHost, job: Job): ResponderActionRecord[] {
  return responderEntries(host.store, job.automationId)
    .filter((e) => e.alert === job.alertId)
    .map((e) => cleanRecord(e.record));
}

/**
 * A response that was cut off or given up after it had acted: the same output is
 * remembered as answered, so it is never judged and acted on again.
 */
function noteActed(host: CloudHost, job: Job): void {
  const store = automationStore(host);
  if (!job.hash || !store.grant(job.automationId) || !mayHaveActed(host, job)) return;
  const name = memoryName(job.automationId);
  const state = store.note<ResponderMemoryState>(name);
  if (state?.judged.some((j) => j.hash === job.hash && !j.retry)) return;
  const judged = { kind: 'no-response' as const, reason: 'cut' as const, detail: 'Cut off after it had acted.', actions: recordsOf(host, job) };
  store.setNote(name, remembered(state, job.hash, judged));
}

function answer(host: CloudHost, job: Job, report: ResponderReport): true {
  addReport(host, job.alertId, report);
  finish(host, job);
  return true;
}

/** An alert has no response: the card, Needs you and the push say why. */
function unanswered(host: CloudHost, job: Job, why: NoResponseWhy, actions = recordsOf(host, job), account = actionLine(actions)): true {
  addReport(host, job.alertId, noResponseReport(why, account, actions), noResponsePush(host, job.automationId, why));
  finish(host, job);
  return true;
}

/**
 * A cloud run that was not quiet, its alert stored and pushed: it is owed a
 * response where a responder is set up. Never throws and never waits.
 */
export function oweResponse(host: CloudHost, owed: { run: string; alertId: string; automationId: string; result: AutomationRunResult }): void {
  const { run, alertId, automationId, result } = owed;
  try {
    const store = automationStore(host);
    if (!responderSetups(host.store)[automationId] || !store.isOn(automationId)) return;
    if (store.note(jobName(run)) || (store.note<string[]>(DONE) ?? []).includes(run)) return;
    const going = activeOf(host).get(automationId)?.run;
    const owedNow = jobs(host);
    const waiting = owedNow.filter((j) => j.automationId === automationId && j.run !== going);
    for (const old of waiting.slice(0, Math.max(0, waiting.length - WAITING_PER_AUTOMATION + 1))) unanswered(host, old, 'backlog');
    // Past the newest owed, so the order holds for two in one millisecond.
    const at = Math.max(host.now(), (owedNow.at(-1)?.at ?? 0) + 1);
    const job: Job = { run, alertId, automationId, at, offs: responderOffs(host.store, automationId), ran: givenToModel(result) };
    store.setNote(jobName(run), job);
  } catch (err) {
    say(host, err);
    try {
      addReport(host, alertId, null);
    } catch {
      // The alert itself is stored and pushed.
    }
    return;
  }
  queueMicrotask(() => respondDue(host));
}

/** `wait`: the host cannot now. `drop`: the person no longer wants it. */
function standing(host: CloudHost, job: Job): 'go' | 'wait' | 'drop' {
  if (host.store.stopped || host.locked || !responderOn(host)) return 'wait';
  if (!automationStore(host).isOn(job.automationId)) return 'drop';
  const off = !responderSetups(host.store)[job.automationId] || responderOffs(host.store, job.automationId) !== job.offs;
  return off ? 'drop' : 'go';
}

/** Start what is owed and not going. Called each tick. */
export function respondDue(host: CloudHost): void {
  try {
    if (host.store.stopped || host.locked || !responderOn(host)) return;
    const busy = activeOf(host);
    for (const job of jobs(host)) {
      if (busy.size >= RESPONDING_AT_ONCE) return;
      if (busy.has(job.automationId)) continue;
      const now = standing(host, job);
      if (now === 'drop') finish(host, job);
      if (now !== 'go') continue;
      const abort = new AbortController();
      busy.set(job.automationId, { run: job.run, abort });
      void respond(host, job, abort).then(
        (done) => {
          busy.delete(job.automationId);
          if (done) respondDue(host);
        },
        (err: unknown) => {
          busy.delete(job.automationId);
          say(host, err);
        },
      );
    }
  } catch (err) {
    say(host, err);
  }
}

/**
 * Paused, deleted, turned off or locked: what is going stops now, and nothing
 * owed is answered. `id` null: every automation's.
 */
export function stopResponding(host: CloudHost, id: string | null, deleted = false): void {
  const busy = activeOf(host);
  for (const [automationId, going] of busy) if (id === null || automationId === id) going.abort.abort();
  try {
    if (host.locked || host.store.stopped) return;
    for (const job of jobs(host)) {
      if ((id === null || job.automationId === id) && busy.get(job.automationId)?.run !== job.run) finish(host, job);
    }
    if (id !== null && deleted) {
      automationStore(host).setNote(memoryName(id), null);
      automationStore(host).setNote(capName(id), null);
    }
  } catch (err) {
    say(host, err);
  }
}

/** Anything sent, or waiting for the person, for this alert. */
function mayHaveActed(host: CloudHost, job: Job): boolean {
  return responderEntries(host.store, job.automationId).some((e) => e.alert === job.alertId && (e.sentAt !== null || e.record.state !== 'refused'));
}

/** Put this alert's records on its card, as they stand. */
function attach(host: CloudHost, job: Job): void {
  if (host.locked || host.store.stopped) return;
  for (const entry of responderEntries(host.store, job.automationId)) {
    if (entry.alert === job.alertId) alertsOf(host).record(job.alertId, entry.record);
  }
}

/** Kept per automation, encrypted like the alerts: it holds findings. */
function memoryOf(host: CloudHost, id: string): ResponderMemory {
  const store = automationStore(host);
  return createResponderMemory(store.note<ResponderMemoryState>(memoryName(id)), (state) => {
    if (store.grant(id)) store.setNote(memoryName(id), state);
  });
}

/** Asked before every request leaves, so a stop needs nothing to have noticed it first. */
function gated(tools: ResponderTools, go: () => boolean, now: () => number): ResponderTools {
  let held = 0;
  const why = 'The responder was stopped. Nothing was sent.';
  return {
    lookup: (name, value) => (go() ? tools.lookup(name, value) : Promise.resolve({ ok: false, text: why })),
    act: (name, value, reason) => {
      if (go()) return tools.act(name, value, reason);
      const record: ResponderActionRecord = { id: `stopped-${++held}`, action: name, value, reason, at: now(), state: 'refused', detail: why, canUndo: false };
      return Promise.resolve(record);
    },
  };
}

/** True: finished with. False: asked again at a later tick. */
async function respond(host: CloudHost, job: Job, abort: AbortController): Promise<boolean> {
  const store = automationStore(host);
  const { automationId: id, alertId } = job;
  // Cut off partway: asking again could act twice. What left is put on the card.
  if (job.started && mayHaveActed(host, job)) {
    attach(host, job);
    return unanswered(host, job, 'cut');
  }
  // Set up, but something it needs is missing.
  const setup = responderFor(host, id);
  if (!setup) return unanswered(host, job, 'setup');
  job = { ...job, started: true, hash: outputHash({ ...job.ran, state: null }, setup.config) };
  store.setNote(jobName(job.run), job);

  const go = (): boolean => {
    try {
      if (standing(host, job) !== 'go') abort.abort();
    } catch {
      abort.abort();
    }
    return !abort.signal.aborted;
  };
  const { send, model } = responderSeams(host);
  let responder: Responder | null;
  try {
    responder = createResponder(host, {
      config: setup.config,
      keys: setup.keys,
      automationId: id,
      alert: alertId,
      output: [...job.ran.attempts.map((a) => a.output), ...job.ran.notifications].join('\n'),
      otherSecrets: (store.grant(id)?.keyNames ?? []).flatMap((name) => store.keyValue(id, name) ?? []),
      ...responderHooks(host, alertId),
      ...(send ? { send } : {}),
      go,
    });
  } catch {
    return unanswered(host, job, 'setup');
  }
  if (!responder) return false;

  const approvedAt = responderSetups(host.store)[id]?.at ?? 0;
  const api = model ?? anthropicResponderModel(setup.apiKey);
  const timer = setInterval(go, LOOK_MS);
  timer.unref?.();
  try {
    const outcome = await respondToRun({
      run: { ...job.ran, state: null },
      config: setup.config,
      apiKey: setup.apiKey,
      tools: gated(responder.tools, go, host.now),
      model: (request, options) => (go() ? api(request, options) : Promise.reject(new Error('stopped'))),
      memory: memoryOf(host, id),
      signal: abort.signal,
      now: host.now,
    });
    if (host.locked || host.store.stopped) return false;
    // Said on the Mac beside the responder: it is not on while its model key does not work.
    if (outcome.kind === 'report' && !outcome.repeat) noteModelKey(host, id, null);
    else if (outcome.kind === 'no-response' && outcome.reason === 'key') noteModelKey(host, id, approvedAt);
    if (outcome.kind === 'quiet') {
      finish(host, job);
      return true;
    }
    if (outcome.kind === 'report') {
      const { report } = outcome;
      if (!outcome.repeat) return answer(host, job, { ...report, actions: asNow(host, id, report.actions) });
      // A repeat's actions stay on the alert that made them.
      const words = report.summary.slice(report.summary.indexOf('\n\n') + 2);
      const earlier = await earlierAccount(host, id, report.actions, responder);
      if (host.locked || host.store.stopped) return false;
      return answer(host, job, { ...report, actions: [], summary: `${earlier}\n\n${words}` });
    }
    attach(host, job);
    if (outcome.repeat) {
      const earlier = await earlierAccount(host, id, outcome.actions, responder);
      if (host.locked || host.store.stopped) return false;
      // One remembered as stopped had acted: to a repeat of it, that is a response cut off.
      return unanswered(host, job, outcome.reason === 'stopped' ? 'cut' : outcome.reason, [], earlier);
    }
    if (outcome.reason !== 'stopped') return unanswered(host, job, outcome.reason, asNow(host, id, outcome.actions));
    // The person's stop: nothing to say. A held host's: asked again once it serves.
    if (standing(host, job) === 'wait') return false;
    finish(host, job);
    return true;
  } finally {
    clearInterval(timer);
  }
}
