import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { parseSessionQuotaResetAt, sessionLimitNotice } from '../agents/session-quota.js';
import type { AcpHarnessId, AgentKind, Thread } from '../types/thread.js';
import { loadAppSettings } from './app-settings.js';
import { resolveAccountForThread } from './managed-accounts.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';

/**
 * Which agents are at a provider usage limit, and until when. Written when a
 * turn fails on one; Review reads it to pick another agent
 * (`review/review-agent.ts`). One entry per agent and, for Claude and Codex,
 * per account: a limit on one account says nothing about the others.
 */

export interface AgentLimit {
  /** When the agent is eligible again. */
  until: string;
  /** False when the message named no time and `until` is {@link UNKNOWN_RESET_HOLD_MS}. */
  resetKnown: boolean;
  recordedAt: string;
}

/** How long a limit with no readable reset time keeps an agent out of Review. */
export const UNKNOWN_RESET_HOLD_MS = 60 * 60 * 1000;

/** A chat (its own account), or just an agent (the account a new chat would use). */
export type AgentLimitSubject = {
  agent: AgentKind;
  acpHarness?: AcpHarnessId | null;
  accountId?: Thread['accountId'];
};

function limitsPath(): string {
  return join(appDataDir(), 'agent-limits.json');
}

function limitKey(subject: AgentLimitSubject): string {
  const { agent, acpHarness, accountId } = subject;
  if (agent === 'acp') return `acp:${acpHarness ?? ''}`;
  if (agent !== 'claude' && agent !== 'codex') return agent;
  const account = resolveAccountForThread({ agent, accountId }, loadAppSettings().accounts);
  return `${agent}:${account?.id ?? 'default'}`;
}

/** Entries that have not reset yet. */
function readLimits(now: Date): Record<string, AgentLimit> {
  try {
    const raw = JSON.parse(readFileSync(limitsPath(), 'utf8')) as Record<string, AgentLimit>;
    return Object.fromEntries(
      Object.entries(raw).filter(([, limit]) => Date.parse(limit?.until) > now.getTime()),
    );
  } catch {
    return {};
  }
}

function writeLimits(limits: Record<string, AgentLimit>): void {
  const path = limitsPath();
  const temp = `${path}.${process.pid}.tmp`;
  writePrivateFile(temp, `${JSON.stringify(limits, null, 2)}\n`);
  renameSync(temp, path);
}

/** The limit this agent is at now, or null. */
export function activeAgentLimit(
  subject: AgentLimitSubject,
  now: Date = new Date(),
): AgentLimit | null {
  return readLimits(now)[limitKey(subject)] ?? null;
}

/**
 * Remember a failed turn's usage limit. `errorText` is the turn's error output;
 * anything but a provider limit line records nothing. Never throws: it runs
 * inside turn cleanup.
 */
export function noteAgentLimit(
  subject: AgentLimitSubject | null,
  errorText: string,
  now: Date = new Date(),
): void {
  try {
    const notice = sessionLimitNotice(errorText);
    if (!subject || !notice) return;
    const resetAt = parseSessionQuotaResetAt(notice, now);
    const until = resetAt ?? new Date(now.getTime() + UNKNOWN_RESET_HOLD_MS);
    writeLimits({
      ...readLimits(now),
      [limitKey(subject)]: {
        until: until.toISOString(),
        resetKnown: Boolean(resetAt),
        recordedAt: now.toISOString(),
      },
    });
  } catch {
    // Review falls back to trying the agent.
  }
}

/**
 * A turn that started after the limit was recorded and succeeded shows it has
 * lifted (more credits, a new plan, another model). Never throws.
 */
export function clearAgentLimit(
  subject: AgentLimitSubject | null,
  turnStartedAt: number,
  now: Date = new Date(),
): void {
  try {
    if (!subject) return;
    const limits = readLimits(now);
    const key = limitKey(subject);
    const limit = limits[key];
    if (!limit || Date.parse(limit.recordedAt) > turnStartedAt) return;
    delete limits[key];
    writeLimits(limits);
  } catch {
    // The entry expires on its own.
  }
}
