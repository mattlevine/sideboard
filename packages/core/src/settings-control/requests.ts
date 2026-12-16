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
 * Every outcome is appended to `settings-audit.jsonl` (0600): who asked, when,
 * old → new, the risk named, and the answer that decided it.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPlanQuestionAnswersMessage, pickedAnswerLines, type PlanQuestion } from '../plan/ask-user.js';
import { loadAppSettings } from '../store/app-settings.js';
import { appDataDir } from '../store/paths.js';
import { chmodOwnerOnly, writePrivateFile } from '../store/private-file.js';
import {
  coerceSettingValue,
  findSetting,
  formatSettingValue,
  settingsPaneLink,
  type SettingsPane,
  type SettingValue,
} from './registry.js';

/** A card the person has not answered within this long no longer applies. */
export const SETTINGS_REQUEST_TTL_MS = 60 * 60 * 1000;
/** One card changes at most this many settings. */
export const SETTINGS_REQUEST_MAX_CHANGES = 6;

export type SettingChange = {
  key: string;
  label: string;
  pane: SettingsPane;
  from: SettingValue;
  to: SettingValue;
  /** The risk the card named; null for an ordinary change. */
  risk: string | null;
};

export type SettingsRequestStatus =
  | 'pending'
  | 'applied'
  | 'declined'
  | 'dismissed'
  | 'stale'
  | 'expired'
  | 'superseded';

export type SettingsRequest = {
  id: string;
  /** The orchestrator chat that asked; its card is the one the person answers. */
  chatId: string;
  chatTitle: string;
  createdAt: string;
  expiresAt: string;
  why?: string;
  changes: SettingChange[];
  question: PlanQuestion;
  applyLabel: string;
  keepLabel: string;
  status: SettingsRequestStatus;
};

/** Which of the person's send paths carried the answer. */
export type PersonAnswerVia = 'desktop' | 'phone';

export type SettingsAuditEntry = {
  at: string;
  requestId: string;
  /** Who asked: the orchestrator chat. */
  chatId: string;
  chatTitle: string;
  requestedAt: string;
  changes: Array<Pick<SettingChange, 'key' | 'label' | 'from' | 'to' | 'risk'>>;
  outcome: Exclude<SettingsRequestStatus, 'pending'>;
  /** The person's answer that decided it; null when nothing they sent decided it (expired, superseded). */
  answer: { via: PersonAnswerVia; picked: string[] } | null;
  /** Why a confirmed change was not applied (stale). */
  note?: string;
};

type RequestsFile = { v: 1; requests: SettingsRequest[] };

const KEEP_REQUESTS = 50;

export function settingsRequestsPath(): string {
  return join(appDataDir(), 'settings-requests.json');
}

export function settingsAuditPath(): string {
  return join(appDataDir(), 'settings-audit.jsonl');
}

function readRequests(): SettingsRequest[] {
  const path = settingsRequestsPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RequestsFile>;
    return Array.isArray(parsed.requests) ? parsed.requests : [];
  } catch {
    return [];
  }
}

function writeRequests(requests: SettingsRequest[]): void {
  const kept = requests.slice(-KEEP_REQUESTS);
  writePrivateFile(settingsRequestsPath(), `${JSON.stringify({ v: 1, requests: kept } satisfies RequestsFile, null, 2)}\n`);
}

function appendAudit(entry: SettingsAuditEntry): void {
  const path = settingsAuditPath();
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodOwnerOnly(path);
}

function audit(
  request: SettingsRequest,
  outcome: SettingsAuditEntry['outcome'],
  answer: SettingsAuditEntry['answer'],
  now: Date,
  note?: string,
): void {
  appendAudit({
    at: now.toISOString(),
    requestId: request.id,
    chatId: request.chatId,
    chatTitle: request.chatTitle,
    requestedAt: request.createdAt,
    changes: request.changes.map(({ key, label, from, to, risk }) => ({ key, label, from, to, risk })),
    outcome,
    answer,
    ...(note ? { note } : {}),
  });
}

/** Audit entries, newest last. `chatId` narrows to one orchestrator's requests. */
export function readSettingsAudit(opts: { chatId?: string; limit?: number } = {}): SettingsAuditEntry[] {
  const path = settingsAuditPath();
  if (!existsSync(path)) return [];
  const out: SettingsAuditEntry[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as SettingsAuditEntry;
      if (!opts.chatId || entry.chatId === opts.chatId) out.push(entry);
    } catch {
      /* a torn line */
    }
  }
  return opts.limit ? out.slice(-opts.limit) : out;
}

export function pendingSettingsRequest(chatId: string): SettingsRequest | null {
  return readRequests().find((r) => r.chatId === chatId && r.status === 'pending') ?? null;
}

// --- Asking ---------------------------------------------------------------

export type SettingsRequestInput = {
  chatId: string;
  chatTitle: string;
  changes: Array<{ key: string; value: unknown }>;
  why?: string;
  now?: Date;
};

export type CreateSettingsRequestResult =
  | { ok: true; request: SettingsRequest }
  | { ok: false; error: string };

function changeLine(c: SettingChange): string {
  const def = findSetting(c.key)!;
  return `${c.label}: ${formatSettingValue(def, c.from)} → ${formatSettingValue(def, c.to)}`;
}

function buildQuestion(changes: SettingChange[], why: string | undefined): {
  question: PlanQuestion;
  applyLabel: string;
  keepLabel: string;
} {
  const risks = changes.map((c) => c.risk).filter((r): r is string => Boolean(r));
  const risky = risks.length > 0;
  const lines = changes.map(changeLine);
  const only = changes.length === 1 ? changes[0]! : null;
  const show = (c: SettingChange, v: SettingValue) => formatSettingValue(findSetting(c.key)!, v);
  const head = only
    ? `Change ${only.label} from ${show(only, only.from)} to ${show(only, only.to)}?`
    : `Change these ${changes.length} settings? ${lines.join('; ')}.`;
  const what =
    changes.length === 1 ? ` ${findSetting(changes[0]!.key)!.description}` : '';
  const reason = why?.trim() ? ` Asked because: ${why.trim().slice(0, 200)}` : '';
  const riskText = risky ? ` Risk: ${risks.join(' ')}` : '';
  const applyLabel =
    (only ? `Apply: ${only.label} → ${show(only, only.to)}` : `Apply all ${changes.length} changes`) +
    (risky ? ' (I accept the risk)' : '');
  const keepLabel = changes.length === 1 ? 'Keep it as it is' : 'Keep them as they are';
  return {
    applyLabel,
    keepLabel,
    question: {
      question: `${head}${what}${reason}${riskText}`,
      header: risky ? 'Risky setting' : changes.length === 1 ? 'Setting' : 'Settings',
      forPerson: true,
      options: [
        {
          label: applyLabel,
          description: risky
            ? `Risk: ${risks.join(' ')}`
            : changes.length === 1
              ? findSetting(changes[0]!.key)!.description
              : lines.join('; '),
        },
        { label: keepLabel, description: 'Nothing changes.' },
      ],
    },
  };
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
    return { ok: false, error: `One card changes at most ${SETTINGS_REQUEST_MAX_CHANGES} settings.` };
  }
  const settings = loadAppSettings();
  const changes: SettingChange[] = [];
  const seen = new Set<string>();
  for (const proposed of input.changes) {
    const def = findSetting(proposed.key);
    if (!def) {
      return {
        ok: false,
        error: `${proposed.key} is not a setting the Lead may change. Call get_settings for the list. Keys, tokens, and sign-ins are entered by the person on their Settings pane, never through an agent.`,
      };
    }
    if (seen.has(def.key)) return { ok: false, error: `${def.key} appears twice.` };
    seen.add(def.key);
    const coerced = coerceSettingValue(def, proposed.value);
    if (!coerced.ok) return { ok: false, error: coerced.error };
    const to = coerced.value;
    const from = def.read(settings);
    if (from === to) continue;
    changes.push({ key: def.key, label: def.label, pane: def.pane, from, to, risk: def.risk?.(from, to) ?? null });
  }
  if (!changes.length) return { ok: false, error: 'Already set: nothing would change.' };
  const built = buildQuestion(changes, input.why);
  const request: SettingsRequest = {
    id: randomUUID(),
    chatId: input.chatId,
    chatTitle: input.chatTitle,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SETTINGS_REQUEST_TTL_MS).toISOString(),
    ...(input.why?.trim() ? { why: input.why.trim().slice(0, 200) } : {}),
    changes,
    ...built,
    status: 'pending',
  };
  const requests = readRequests();
  for (const r of requests) {
    if (r.chatId === input.chatId && r.status === 'pending') {
      r.status = 'superseded';
      audit(r, 'superseded', null, now);
    }
  }
  requests.push(request);
  writeRequests(requests);
  return { ok: true, request };
}

// --- The person's answer ---------------------------------------------------

export type SettingsAppliedEvent = { request: SettingsRequest; keys: string[] };
type AppliedListener = (event: SettingsAppliedEvent) => void;
const appliedListeners = new Set<AppliedListener>();

/**
 * Side effects of an applied change in the process that applied it (the
 * desktop: native theme, connector host, caffeinate, a settings refresh in the
 * renderer). Returns the unsubscribe.
 */
export function onSettingsApplied(listener: AppliedListener): () => void {
  appliedListeners.add(listener);
  return () => void appliedListeners.delete(listener);
}

export type SettingsAnswerOutcome = {
  requestId: string;
  outcome: SettingsAuditEntry['outcome'];
  changes: SettingChange[];
};

/**
 * Decide the chat's pending request from what the person sent. Call only from
 * the person's own send paths (see `recordPersonSend`). The card's Apply option
 * applies, re-checking each old value first (a change made meanwhile makes the
 * request stale and nothing is written). Keep declines. Anything else the
 * person sends dismisses the card: it no longer shows, so it must not apply
 * later. Never throws.
 */
export function resolveSettingsAnswer(input: {
  chatId: string;
  message: string;
  via: PersonAnswerVia;
  now?: Date;
}): SettingsAnswerOutcome | null {
  try {
    return resolveSettingsAnswerUnsafe(input);
  } catch (err) {
    console.error('[sideboard] settings answer:', err instanceof Error ? err.message : err);
    return null;
  }
}

function resolveSettingsAnswerUnsafe(input: {
  chatId: string;
  message: string;
  via: PersonAnswerVia;
  now?: Date;
}): SettingsAnswerOutcome | null {
  const now = input.now ?? new Date();
  const requests = readRequests();
  const request = requests.find((r) => r.chatId === input.chatId && r.status === 'pending');
  if (!request) return null;
  const finish = (outcome: SettingsAuditEntry['outcome'], answer: SettingsAuditEntry['answer'], note?: string) => {
    request.status = outcome;
    writeRequests(requests);
    audit(request, outcome, answer, now, note);
    return { requestId: request.id, outcome, changes: request.changes };
  };
  if (now.getTime() > Date.parse(request.expiresAt)) return finish('expired', null);

  const text = input.message.trim();
  const picked = isPlanQuestionAnswersMessage(text) ? pickedAnswerLines(text) : [];
  const answer = { via: input.via, picked };
  if (!picked.includes(request.applyLabel)) {
    return finish(picked.includes(request.keepLabel) ? 'declined' : 'dismissed', answer);
  }
  const settings = loadAppSettings();
  for (const change of request.changes) {
    const def = findSetting(change.key);
    if (!def) return finish('stale', answer, `${change.key} is no longer allowlisted.`);
    if (def.read(settings) !== change.from) {
      return finish('stale', answer, `${change.label} changed since the card was shown.`);
    }
  }
  for (const change of request.changes) findSetting(change.key)!.write(change.to);
  const result = finish('applied', answer);
  for (const listener of appliedListeners) {
    try {
      listener({ request, keys: request.changes.map((c) => c.key) });
    } catch (err) {
      console.error('[sideboard] settings applied listener:', err instanceof Error ? err.message : err);
    }
  }
  return result;
}

/** Where the person goes to do it by hand. */
export function settingsLinkFor(key: string): string | null {
  const def = findSetting(key);
  return def ? settingsPaneLink(def.pane) : null;
}
