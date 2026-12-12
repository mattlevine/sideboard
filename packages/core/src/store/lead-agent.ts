import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Thread } from '../types/thread.js';
import type { CreateGlobalChatOpts } from './global-workspace.js';
import { isGlobalThread } from './orchestrator-thread.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import { listThreads } from './thread-store.js';

/**
 * The lead agent: one standing orchestration chat per person, with a role they
 * write in Settings and a memory the lead keeps through `lead_memory`.
 *
 * The chat is a Global orchestration chat marked by `sourceRef`. A quota
 * continuation copies `sourceRef`, so the continuation is still the lead and
 * nothing in the orchestrator has to know about it. Role and memory live in
 * app data, not on the thread, so they outlast an archived lead.
 */

/** `Thread.sourceRef` of the lead. Also its goal in the org chart. */
export const LEAD_AGENT_SOURCE_REF = 'Lead agent';
export const LEAD_AGENT_TITLE = 'Lead';
/** Role text cap (Settings → Agents). */
export const LEAD_ROLE_MAX_CHARS = 1000;
/** Memory cap. It rides on every lead turn, so it stays short; the lead tidies to stay under. */
export const LEAD_MEMORY_MAX_CHARS = 2000;

function leadSettingsPath(): string {
  return join(appDataDir(), 'lead-agent.json');
}

export function leadMemoryPath(): string {
  return join(appDataDir(), 'lead-memory.md');
}

export function isLeadAgentThread(
  thread: Pick<Thread, 'sourceRef' | 'repoPath'> | null | undefined,
): boolean {
  return Boolean(thread && thread.sourceRef === LEAD_AGENT_SOURCE_REF && isGlobalThread(thread));
}

/**
 * The live lead, or null. During a quota drain the original and its
 * continuation are both live; the newest one is the chat the person is in.
 */
export function findLeadAgent(threads: readonly Thread[] = listThreads()): Thread | null {
  const live = threads
    .filter((t) => t.status !== 'archived' && isLeadAgentThread(t))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return live[0] ?? null;
}

/**
 * Find or create the lead. `createChat` is `createGlobalChat` (passed in so
 * this file does not import global-workspace, which imports the coordinator
 * prompt, which imports this file).
 */
export function ensureLeadAgent(createChat: (opts: CreateGlobalChatOpts) => Thread): Thread {
  const existing = findLeadAgent();
  if (existing) return existing;
  createChat({ title: LEAD_AGENT_TITLE, sourceRef: LEAD_AGENT_SOURCE_REF });
  // Re-read so two racing callers settle on the same (newest) chat.
  const lead = findLeadAgent();
  if (!lead) throw new Error('Could not create the lead agent');
  return lead;
}

/** Settings → Agents → Lead agent (desktop IPC `getLeadAgent`). */
export interface LeadAgentInfo {
  threadId: string | null;
  role: string;
  memoryChars: number;
  maxMemoryChars: number;
  maxRoleChars: number;
}

export function leadAgentInfo(): LeadAgentInfo {
  return {
    threadId: findLeadAgent()?.id ?? null,
    role: loadLeadRole(),
    memoryChars: readLeadMemory().length,
    maxMemoryChars: LEAD_MEMORY_MAX_CHARS,
    maxRoleChars: LEAD_ROLE_MAX_CHARS,
  };
}

// --- Role ------------------------------------------------------------------

/** `lead-agent.json`: the role, and which session last received role + memory in full. */
interface LeadSettingsFile {
  role?: string;
  delivered?: { threadId: string; sessionId: string | null; hash: string };
}

function readLeadSettings(): LeadSettingsFile {
  try {
    const raw = JSON.parse(readFileSync(leadSettingsPath(), 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as LeadSettingsFile) : {};
  } catch {
    return {};
  }
}

function writeLeadSettings(next: LeadSettingsFile): void {
  writePrivateFile(leadSettingsPath(), `${JSON.stringify(next, null, 2)}\n`);
}

export function loadLeadRole(): string {
  const role = readLeadSettings().role;
  return typeof role === 'string' ? role.trim() : '';
}

export function saveLeadRole(role: string): string {
  const next = role.trim().slice(0, LEAD_ROLE_MAX_CHARS);
  writeLeadSettings({ ...readLeadSettings(), role: next });
  return next;
}

// --- Memory ----------------------------------------------------------------

export function readLeadMemory(): string {
  const path = leadMemoryPath();
  if (!existsSync(path)) return '';
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

export type LeadMemoryResult =
  | { ok: true; memory: string; chars: number; maxChars: number }
  | { ok: false; error: string; memory: string; chars: number; maxChars: number };

function result(memory: string, error?: string): LeadMemoryResult {
  const base = { memory, chars: memory.length, maxChars: LEAD_MEMORY_MAX_CHARS };
  return error ? { ok: false, error, ...base } : { ok: true, ...base };
}

function writeLeadMemory(memory: string): void {
  writePrivateFile(leadMemoryPath(), memory ? `${memory}\n` : '');
}

/** Append one line. Refuses (and changes nothing) when it would pass the cap. */
export function addLeadMemory(text: string): LeadMemoryResult {
  const current = readLeadMemory();
  const line = text.trim().replace(/\s*\n\s*/g, ' ');
  if (!line) return result(current, 'Nothing to add.');
  const entry = line.startsWith('- ') ? line : `- ${line}`;
  const next = current ? `${current}\n${entry}` : entry;
  if (next.length > LEAD_MEMORY_MAX_CHARS) {
    return result(
      current,
      `Memory would be ${next.length}/${LEAD_MEMORY_MAX_CHARS} characters. Tidy it first (action=tidy), then add.`,
    );
  }
  writeLeadMemory(next);
  return result(next);
}

/** Replace the whole memory (tidy). Refuses text over the cap. */
export function replaceLeadMemory(text: string): LeadMemoryResult {
  const current = readLeadMemory();
  const next = text.trim();
  if (next.length > LEAD_MEMORY_MAX_CHARS) {
    return result(
      current,
      `Tidied memory is ${next.length}/${LEAD_MEMORY_MAX_CHARS} characters. Cut it further.`,
    );
  }
  writeLeadMemory(next);
  return result(next);
}

const LEAD_IDENTITY_LINE =
  "- You are this person's lead agent: the standing orchestrator they come back to. Keep what you learn about them with lead_memory.";

/** Role and memory in full, for the lead's turn reminder. */
export function formatLeadTurnBlock(
  role: string = loadLeadRole(),
  memory: string = readLeadMemory(),
): string {
  return [
    LEAD_IDENTITY_LINE,
    `Role (Settings → Agents):\n${role || '(not set)'}`,
    `Memory (${memory.length}/${LEAD_MEMORY_MAX_CHARS} chars):\n${memory || '(empty)'}`,
  ].join('\n');
}

/**
 * The lead's block for this turn, read fresh so a Settings edit or a
 * `lead_memory` write reaches the next turn. The lead is one chat for weeks,
 * so role + memory go in full only when this session has not seen them: a
 * fresh session (no `sessionId`, which also covers compaction and session
 * resets), another chat (a quota continuation), or a change since the last
 * full copy. Otherwise one line says they are unchanged.
 */
export function leadTurnBlockFor(thread: { id: string; sessionId?: string | null }): string {
  const role = loadLeadRole();
  const memory = readLeadMemory();
  const hash = createHash('sha256').update(`${role}\u0000${memory}`).digest('hex').slice(0, 16);
  const sessionId = thread.sessionId?.trim() || null;
  const settings = readLeadSettings();
  const last = settings.delivered;
  // A full copy sent on a fresh turn (no session yet) belongs to the session that turn started.
  const seen =
    sessionId !== null &&
    last?.threadId === thread.id &&
    last.hash === hash &&
    (last.sessionId === sessionId || last.sessionId === null);
  if (seen) {
    if (last.sessionId === null) {
      writeLeadSettings({ ...settings, delivered: { ...last, sessionId } });
    }
    return `${LEAD_IDENTITY_LINE}\n- Your role and memory are unchanged since they were last shown in this chat (lead_memory read shows both).`;
  }
  writeLeadSettings({ ...settings, delivered: { threadId: thread.id, sessionId, hash } });
  return formatLeadTurnBlock(role, memory);
}
