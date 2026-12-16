/**
 * Settings changes an orchestrator asked for, and the person's answers to them
 * (docs/system/safety.md "Settings the Lead changes").
 *
 * `set_setting` never writes a setting. It records a pending request here and
 * raises a confirmation card (an ask_user question, `forPerson`). The change is
 * applied only by {@link resolveSettingsAnswer}, which runs on the person's own
 * send paths (`recordPersonSend`: the desktop composer or Needs you row, and the
 * phone). `Orchestrator.send` never reaches it, so an agent's text, another
 * orchestrator's `send_to_chat` "allow", an `answer_ask`, a Slack DM, or an MCP
 * App message cannot approve a change: the same rule as the cloud's `mcp-write`
 * Ask (self-hosted-cloud.md §16, S3).
 *
 * An answer is bound to one request: the card's header carries the request's
 * code, and only a structured answer (one question, one picked line, the exact
 * label, that code) decides it. The card is the full diff of every allowlisted
 * setting, so what a change turns on or resets with it is shown and audited.
 * Approval is one save, journaled (`applying`) so a crash between the save and
 * the audit line is recovered, never lost.
 *
 * Every outcome is appended to `settings-audit.jsonl` (0600): who asked, when,
 * old → new, the risk named, and the answer that decided it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { PLAN_QUESTION_ANSWERS_PREFIX, type PlanQuestion } from '../plan/ask-user.js';
import { loadAppSettings, saveAppSettings, type AppSettings } from '../store/app-settings.js';
import {
  coerceSettingValue,
  findSetting,
  formatSettingValue,
  sameSnapshotEntry,
  settingsPaneLink,
  SETTINGS_REGISTRY,
  snapshotSettings,
  type SettingSnapshot,
  type SettingValue,
} from './registry.js';
import {
  audit,
  readRequests,
  SETTINGS_REQUEST_MAX_CHANGES,
  SETTINGS_REQUEST_TTL_MS,
  withRequestsLock,
  writeRequests,
  type PersonAnswerVia,
  type SettingChange,
  type SettingsAuditEntry,
  type SettingsRequest,
} from './requests-store.js';

export * from './requests-store.js';

// --- Asking ---------------------------------------------------------------

export type SettingsRequestInput = {
  chatId: string;
  chatTitle: string;
  changes: Array<{ key: string; value: unknown }>;
  why?: string;
  now?: Date;
};

export type CreateSettingsRequestResult = { ok: true; request: SettingsRequest } | { ok: false; error: string };

/** The agent's `why`, made safe for the card: one line, no answer arrows, no header markup. */
export function sanitizeCardText(text: string, max = 200): string {
  return text
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/[→⟶➔➜]/g, '-')
    .replace(/[*_`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function shown(c: SettingChange, v: SettingValue, isFrom = false): string {
  const text = formatSettingValue(findSetting(c.key)!, v);
  return isFrom && c.fromDefault ? `${text} (default)` : text;
}

function changeLine(c: SettingChange): string {
  const def = findSetting(c.key)!;
  const follows = c.requested ? '' : ', follows from the change above';
  return `${c.label}: ${shown(c, c.from, true)} → ${shown(c, c.to)} (${def.short}${follows})`;
}

function cardHeader(risky: boolean, count: number, code: string): string {
  return `${risky ? 'Risky setting' : count === 1 ? 'Setting' : 'Settings'} · #${code}`;
}

function buildQuestion(changes: SettingChange[], why: string | undefined, code: string): {
  question: PlanQuestion;
  applyLabel: string;
  keepLabel: string;
} {
  const risks = [...new Set(changes.map((c) => c.risk).filter((r): r is string => Boolean(r)))];
  const risky = risks.length > 0;
  const only = changes.length === 1 ? changes[0]! : null;
  const head = only
    ? `Change ${only.label} from ${shown(only, only.from, true)} to ${shown(only, only.to)}? ${findSetting(only.key)!.description}`
    : `Change these ${changes.length} settings? ${changes.map(changeLine).join('; ')}.`;
  const reason = why ? ` Asked because: ${why}` : '';
  const riskText = risky ? ` Risk: ${risks.join(' ')}` : '';
  const applyLabel =
    (only ? `Apply: ${only.label} → ${shown(only, only.to)}` : `Apply all ${changes.length} changes`) +
    (risky ? ' (I accept the risk)' : '');
  const keepLabel = only ? 'Keep it as it is' : 'Keep them as they are';
  return {
    applyLabel,
    keepLabel,
    question: {
      question: `${head}${reason}${riskText}`,
      header: cardHeader(risky, changes.length, code),
      forPerson: true,
      options: [
        {
          label: applyLabel,
          description: risky ? `Risk: ${risks.join(' ')}` : only ? findSetting(only.key)!.description : changes.map((c) => `${c.label} → ${shown(c, c.to)}`).join('; '),
        },
        { label: keepLabel, description: 'Nothing changes.' },
      ],
    },
  };
}

/** Replay the asked changes on `settings`: the settings after, or the first problem. */
function applyAsked(settings: AppSettings, asked: SettingsRequest['asked']): AppSettings {
  let next = settings;
  for (const a of asked) next = findSetting(a.key)!.apply(next, a.value);
  return next;
}

/** Every row that differs between two snapshots, in registry order. */
function diffSnapshots(before: SettingSnapshot, after: SettingSnapshot, asked: Set<string>): SettingChange[] {
  const out: SettingChange[] = [];
  for (const def of SETTINGS_REGISTRY) {
    const b = before[def.key]!;
    const a = after[def.key]!;
    if (sameSnapshotEntry(a, b)) continue;
    out.push({
      key: def.key,
      label: def.label,
      pane: def.pane,
      from: b.value,
      to: a.value,
      ...(b.explicit ? {} : { fromDefault: true }),
      requested: asked.has(def.key),
      risk: def.risk?.(b.value, a.value) ?? null,
    });
  }
  return out;
}

/**
 * Validate an orchestrator's proposed change against the allowlist and record
 * it as pending. Writes no setting. An earlier unanswered request from the
 * same chat is superseded: one card at a time.
 */
export function createSettingsRequest(input: SettingsRequestInput): CreateSettingsRequestResult {
  const now = input.now ?? new Date();
  if (!input.chatId.trim()) return { ok: false, error: 'Only a Sideboard orchestrator chat can ask to change settings.' };
  if (!input.changes.length) return { ok: false, error: 'Give at least one change.' };
  if (input.changes.length > SETTINGS_REQUEST_MAX_CHANGES) {
    return { ok: false, error: `One card asks for at most ${SETTINGS_REQUEST_MAX_CHANGES} settings.` };
  }
  const asked: SettingsRequest['asked'] = [];
  for (const proposed of input.changes) {
    const def = findSetting(proposed.key);
    if (!def) {
      return {
        ok: false,
        error: `${proposed.key} is not a setting the Lead may change. Call get_settings for the list. Keys, tokens, and sign-ins are entered by the person on their Settings pane, never through an agent.`,
      };
    }
    if (!def.writable) return { ok: false, error: `${def.key} changes only with another setting (see its description).` };
    if (asked.some((a) => a.key === def.key)) return { ok: false, error: `${def.key} appears twice.` };
    const coerced = coerceSettingValue(def, proposed.value);
    if (!coerced.ok) return { ok: false, error: coerced.error };
    asked.push({ key: def.key, value: coerced.value });
  }
  const current = loadAppSettings();
  const changes = diffSnapshots(snapshotSettings(current), snapshotSettings(applyAsked(current, asked)), new Set(asked.map((a) => a.key)));
  if (!changes.length) return { ok: false, error: 'Already set: nothing would change.' };
  const why = input.why ? sanitizeCardText(input.why) : '';
  return withRequestsLock(() => {
    const requests = readRequests();
    let code = randomBytes(3).toString('hex');
    while (requests.some((r) => r.code === code)) code = randomBytes(3).toString('hex');
    const request: SettingsRequest = {
      id: randomUUID(),
      code,
      chatId: input.chatId,
      chatTitle: input.chatTitle,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + SETTINGS_REQUEST_TTL_MS).toISOString(),
      ...(why ? { why } : {}),
      asked,
      changes,
      ...buildQuestion(changes, why || undefined, code),
      status: 'pending',
    };
    for (const r of requests) {
      if (r.chatId === input.chatId && r.status === 'pending') {
        r.status = 'superseded';
        audit(r, 'superseded', null, now);
      }
    }
    requests.push(request);
    writeRequests(requests);
    return { ok: true, request };
  });
}

// --- The person's answer ---------------------------------------------------

/**
 * The structured answer the composer picker and the phone send for a one-question
 * card (`formatPlanQuestionAnswers`): the header on the question line and the one
 * picked line. Null for anything else: prose, several questions, several picked
 * lines, or an answer line that is not the last line.
 */
export function parseCardAnswer(message: string): { questionLine: string; picked: string } | null {
  const lines = message.replace(/\r\n/g, '\n').split('\n');
  if (lines[0]?.trim() !== PLAN_QUESTION_ANSWERS_PREFIX) return null;
  const rest = lines.slice(1).filter((l) => l.trim() !== '');
  const numbered = rest.filter((l) => /^\d+\.\s/.test(l));
  const arrows = rest.filter((l) => /^\s*→/.test(l));
  if (numbered.length !== 1 || arrows.length !== 1 || rest.length !== 2) return null;
  if (!rest[0]!.startsWith('1. ') || rest[1] !== arrows[0]) return null;
  const picked = arrows[0]!.replace(/^\s*→\s*/, '').trim();
  return picked ? { questionLine: rest[0]!, picked } : null;
}

/** True when the answer's question line is this request's card (its header, with its code). */
function answersThisCard(request: SettingsRequest, questionLine: string): boolean {
  const header = request.question.header ?? '';
  return questionLine.startsWith(`1. **${header}** — `);
}

export type SettingsOutcomeEvent = {
  request: SettingsRequest;
  outcome: SettingsAuditEntry['outcome'];
  keys: string[];
  note?: string;
};
type OutcomeListener = (event: SettingsOutcomeEvent) => void;
const outcomeListeners = new Set<OutcomeListener>();

/**
 * Outcomes in the process that decided them (the desktop): an applied change
 * runs its side effects (native theme, connector host, caffeinate, a settings
 * refresh), and a confirmed change that could not be applied (`failed`,
 * `stale`) is shown to the person. Returns the unsubscribe.
 */
export function onSettingsOutcome(listener: OutcomeListener): () => void {
  outcomeListeners.add(listener);
  return () => void outcomeListeners.delete(listener);
}

function emit(event: SettingsOutcomeEvent): void {
  for (const listener of outcomeListeners) {
    try {
      listener(event);
    } catch (err) {
      console.error('[sideboard] settings outcome listener:', err instanceof Error ? err.message : err);
    }
  }
}

export type SettingsAnswerOutcome = {
  requestId: string;
  outcome: SettingsAuditEntry['outcome'];
  changes: SettingChange[];
  note?: string;
};

/**
 * Decide the chat's pending request from what the person sent. Call only from
 * the person's own send paths (see `recordPersonSend`). The card's Apply,
 * answered on this card, applies (each old value re-read first; a change made
 * meanwhile makes the request stale and nothing is written). Keep declines.
 * Anything else the person sends, including an answer to an earlier card,
 * dismisses it: the card is no longer on screen. Never throws.
 */
export function resolveSettingsAnswer(input: {
  chatId: string;
  message: string;
  via: PersonAnswerVia;
  now?: Date;
  /** Tests only: the one save. */
  save?: (settings: AppSettings) => void;
}): SettingsAnswerOutcome | null {
  try {
    recoverSettingsRequests(input.now);
    return withRequestsLock(() => resolveLocked(input));
  } catch (err) {
    console.error('[sideboard] settings answer:', err instanceof Error ? err.message : err);
    return null;
  }
}

function resolveLocked(input: { chatId: string; message: string; via: PersonAnswerVia; now?: Date; save?: (settings: AppSettings) => void }): SettingsAnswerOutcome | null {
  const now = input.now ?? new Date();
  const requests = readRequests();
  const request = requests.find((r) => r.chatId === input.chatId && r.status === 'pending');
  if (!request) return null;
  const parsed = parseCardAnswer(input.message);
  const answer = { via: input.via, picked: parsed ? [parsed.picked] : [] };
  const finish = (outcome: SettingsAuditEntry['outcome'], note?: string): SettingsAnswerOutcome => {
    request.status = outcome;
    request.answer = outcome === 'expired' ? null : answer;
    writeRequests(requests);
    audit(request, outcome, request.answer ?? null, now, note);
    if (outcome === 'stale') emit({ request, outcome, keys: request.changes.map((c) => c.key), ...(note ? { note } : {}) });
    return { requestId: request.id, outcome, changes: request.changes, ...(note ? { note } : {}) };
  };
  if (now.getTime() > Date.parse(request.expiresAt)) return finish('expired');
  if (!parsed) return finish('dismissed');
  if (!answersThisCard(request, parsed.questionLine)) return finish('dismissed', 'The answer was for an earlier card.');
  if (parsed.picked === request.keepLabel) return finish('declined');
  if (parsed.picked !== request.applyLabel) return finish('dismissed');

  // Re-check against what the card showed: the same before, and the same after on today's settings.
  const current = loadAppSettings();
  const before = snapshotSettings(current);
  for (const c of request.changes) {
    if (!sameSnapshotEntry(before[c.key], { value: c.from, explicit: !c.fromDefault })) {
      return finish('stale', `${c.label} changed since the card was shown. Nothing was changed.`);
    }
  }
  const next = applyAsked(current, request.asked);
  const again = diffSnapshots(before, snapshotSettings(next), new Set(request.asked.map((a) => a.key)));
  if (again.length !== request.changes.length || again.some((c, i) => c.key !== request.changes[i]!.key || c.to !== request.changes[i]!.to)) {
    return finish('stale', 'The change would now do something other than the card showed. Nothing was changed.');
  }

  request.status = 'applying';
  request.applyingAt = now.toISOString();
  request.answer = answer;
  writeRequests(requests);
  try {
    (input.save ?? saveAppSettings)(next);
  } catch (err) {
    return finishFailed(requests, request, now, `Saving settings failed: ${err instanceof Error ? err.message : String(err)}. Nothing was changed.`);
  }
  request.status = 'applied';
  try {
    audit(request, 'applied', answer, now);
    writeRequests(requests);
  } catch (err) {
    // The change is saved; the request stays `applying` and recovery writes the audit line.
    request.status = 'applying';
    console.error('[sideboard] settings audit:', err instanceof Error ? err.message : err);
  }
  emit({ request, outcome: 'applied', keys: request.changes.map((c) => c.key) });
  return { requestId: request.id, outcome: 'applied', changes: request.changes };
}

function finishFailed(requests: SettingsRequest[], request: SettingsRequest, now: Date, note: string): SettingsAnswerOutcome {
  request.status = 'failed';
  writeRequests(requests);
  try {
    audit(request, 'failed', request.answer ?? null, now, note);
  } catch {
    /* the request record still says failed */
  }
  emit({ request, outcome: 'failed', keys: request.changes.map((c) => c.key), note });
  return { requestId: request.id, outcome: 'failed', changes: request.changes, note };
}

/**
 * Finish any request a crash left `applying`: if the settings show the card's
 * after, it was applied (audit it now); if they show its before, the save never
 * landed (failed, nothing changed); otherwise something else changed them
 * (stale). Runs before each answer and each read. Never throws.
 */
export function recoverSettingsRequests(now: Date = new Date()): void {
  try {
    if (!readRequests().some((r) => r.status === 'applying')) return;
    withRequestsLock(() => {
      const requests = readRequests();
      const snap = snapshotSettings(loadAppSettings());
      for (const r of requests) {
        if (r.status !== 'applying') continue;
        // A change that only made the default explicit is after once it is stored.
        const isAfter = r.changes.every((c) => snap[c.key]?.value === c.to && (c.from !== c.to || snap[c.key]?.explicit === true));
        const isBefore = r.changes.every((c) => sameSnapshotEntry(snap[c.key], { value: c.from, explicit: !c.fromDefault }));
        if (isAfter) {
          r.status = 'applied';
          audit(r, 'applied', r.answer ?? null, now, 'Recorded after an interruption; the change had been saved.');
        } else if (isBefore) {
          r.status = 'failed';
          audit(r, 'failed', r.answer ?? null, now, 'Interrupted before the save. Nothing was changed.');
          emit({ request: r, outcome: 'failed', keys: r.changes.map((c) => c.key), note: 'Interrupted before the save.' });
        } else {
          r.status = 'stale';
          audit(r, 'stale', r.answer ?? null, now, 'Interrupted, and the settings changed since. Check them on the pane.');
        }
      }
      writeRequests(requests);
    });
  } catch (err) {
    console.error('[sideboard] settings recovery:', err instanceof Error ? err.message : err);
  }
}

/** Where the person goes to do it by hand. */
export function settingsLinkFor(key: string): string | null {
  const def = findSetting(key);
  return def ? settingsPaneLink(def.pane) : null;
}
