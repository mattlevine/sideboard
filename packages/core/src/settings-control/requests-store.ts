/** The requests file, its lock, and the audit log for settings the Lead changes (requests.ts). */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PlanQuestion } from '../plan/ask-user.js';
import { appDataDir, locksDir } from '../store/paths.js';
import { chmodOwnerOnly, writePrivateFile } from '../store/private-file.js';
import type { SettingsPane, SettingValue } from './setting-types.js';

/** A card the person has not answered within this long no longer applies. */
export const SETTINGS_REQUEST_TTL_MS = 60 * 60 * 1000;
/** One card asks for at most this many settings (what they turn on or reset comes on top). */
export const SETTINGS_REQUEST_MAX_CHANGES = 6;

export type SettingChange = {
  key: string;
  label: string;
  pane: SettingsPane;
  from: SettingValue;
  to: SettingValue;
  /** Shown as "(default)": nothing was stored, so the default applied. */
  fromDefault?: boolean;
  /** False when it changes because of another change on the card (a reset, or a setting it needs). */
  requested: boolean;
  /** The risk the card named; null for an ordinary change. */
  risk: string | null;
};

export type SettingsRequestStatus =
  | 'pending'
  | 'applying'
  | 'applied'
  | 'declined'
  | 'dismissed'
  | 'stale'
  | 'expired'
  | 'superseded'
  | 'failed';

export type SettingsRequest = {
  id: string;
  /** Short code on the card's header; the answer must carry it. */
  code: string;
  /** The orchestrator chat that asked; its card is the one the person answers. */
  chatId: string;
  chatTitle: string;
  createdAt: string;
  expiresAt: string;
  why?: string;
  /** What the agent asked for, replayed on the current settings at approval. */
  asked: Array<{ key: string; value: SettingValue }>;
  /** Every setting that differs before → after: the asked ones and what follows from them. */
  changes: SettingChange[];
  /** For rows on the card that act on a cloud host (`SettingDef.host`): which one, when it was made. */
  hosts?: Record<string, string>;
  question: PlanQuestion;
  applyLabel: string;
  keepLabel: string;
  status: SettingsRequestStatus;
  /** Set while `applying`: the save may or may not have landed. */
  applyingAt?: string;
  answer?: SettingsAuditEntry['answer'];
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
  changes: Array<Pick<SettingChange, 'key' | 'label' | 'from' | 'to' | 'risk' | 'requested'>>;
  outcome: Exclude<SettingsRequestStatus, 'pending' | 'applying'>;
  /** The person's answer that decided it; null when nothing they sent decided it (expired, superseded). */
  answer: { via: PersonAnswerVia; picked: string[] } | null;
  /** Why a confirmed change was not applied, or what went wrong. */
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

export function readRequests(): SettingsRequest[] {
  const path = settingsRequestsPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RequestsFile>;
    return Array.isArray(parsed.requests) ? parsed.requests : [];
  } catch {
    return [];
  }
}

export function writeRequests(requests: SettingsRequest[]): void {
  const kept = requests.slice(-KEEP_REQUESTS);
  writePrivateFile(settingsRequestsPath(), `${JSON.stringify({ v: 1, requests: kept } satisfies RequestsFile, null, 2)}\n`);
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The MCP process asks and the desktop answers, so both rewrite the requests
 * file: one writer at a time. A lock older than 10s is a dead writer's.
 */
export function withRequestsLock<T>(fn: () => T): T {
  const lock = join(locksDir(), 'settings-requests.lock');
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmdirSync(lock);
      } catch {
        /* gone already */
      }
      if (Date.now() > deadline) throw new Error('Settings requests are locked by another process.');
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      /* already released */
    }
  }
}

function appendAudit(entry: SettingsAuditEntry): void {
  const path = settingsAuditPath();
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodOwnerOnly(path);
}

export function audit(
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
    changes: request.changes.map(({ key, label, from, to, risk, requested }) => ({ key, label, from, to, risk, requested })),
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

