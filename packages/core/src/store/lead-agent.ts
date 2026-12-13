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
 * Who the lead is lives in one record (`lead-agent.json`), not on the chat:
 * the chat is a session of the lead. Only a person changes the record (the
 * Settings Create button), so a goal, a title, or a sub-orchestrator never
 * becomes the lead by accident. A quota continuation is followed forward from
 * the recorded chat, so `orchestrator.ts` needs no lead-specific code. Role and
 * memory belong to the lead, not the chat, so they outlast an archived chat.
 *
 * The record is keyed by lead id. There is one lead (`default`) today; the
 * shape leaves room for more without a migration.
 */

export const DEFAULT_LEAD_ID = 'default';
export const LEAD_AGENT_TITLE = 'Lead';
/** Role text cap (Settings → Agents). */
export const LEAD_ROLE_MAX_CHARS = 1000;
/** Memory cap. The lead's turns carry it, so it stays short; the lead tidies to stay under. */
export const LEAD_MEMORY_MAX_CHARS = 2000;
/** Longest quota-continuation chain followed from the recorded chat. */
const MAX_CONTINUATION_HOPS = 32;

function leadRecordPath(): string {
  return join(appDataDir(), 'lead-agent.json');
}

export function leadMemoryPath(leadId: string = DEFAULT_LEAD_ID): string {
  return join(appDataDir(), 'lead-memory', `${leadId}.md`);
}

/** The memory before its last change, for Undo (the person's or the lead's change). */
function leadMemoryPrevPath(leadId: string = DEFAULT_LEAD_ID): string {
  return join(appDataDir(), 'lead-memory', `${leadId}.prev.md`);
}

// --- Record ----------------------------------------------------------------

interface LeadEntry {
  /** The chat the person made the lead. Continuations are followed from here. */
  threadId?: string | null;
  role?: string;
  /** Which session last received role + memory in full (`leadTurnBlockFor`). */
  delivered?: { threadId: string; sessionId: string | null; hash: string };
  /** The daily briefing automation (`lead-briefing.ts`) and the chat it was bound to. */
  briefing?: LeadBriefingRecord | null;
}

/** Which automation is the lead's daily briefing. Found by id, never by its prompt or name. */
export interface LeadBriefingRecord {
  scheduleId: string;
  threadId: string;
  /** `HH:mm`. Kept so the briefing can be made again on a new lead chat. */
  time?: string;
}

interface LeadRecordFile {
  leads?: Record<string, LeadEntry>;
}

function readLeadEntry(leadId: string = DEFAULT_LEAD_ID): LeadEntry {
  try {
    const raw = JSON.parse(readFileSync(leadRecordPath(), 'utf8')) as LeadRecordFile;
    const entry = raw?.leads?.[leadId];
    return entry && typeof entry === 'object' ? entry : {};
  } catch {
    return {};
  }
}

function writeLeadEntry(patch: Partial<LeadEntry>, leadId: string = DEFAULT_LEAD_ID): void {
  let file: LeadRecordFile = {};
  try {
    const raw = JSON.parse(readFileSync(leadRecordPath(), 'utf8')) as LeadRecordFile;
    if (raw && typeof raw === 'object') file = raw;
  } catch {
    // first write
  }
  const leads = { ...(file.leads ?? {}) };
  leads[leadId] = { ...(leads[leadId] ?? {}), ...patch };
  writePrivateFile(leadRecordPath(), `${JSON.stringify({ ...file, leads }, null, 2)}\n`);
}

export function readLeadBriefingRecord(leadId: string = DEFAULT_LEAD_ID): LeadBriefingRecord | null {
  const b = readLeadEntry(leadId).briefing;
  return b && typeof b.scheduleId === 'string' && typeof b.threadId === 'string' ? b : null;
}

export function writeLeadBriefingRecord(
  briefing: LeadBriefingRecord | null,
  leadId: string = DEFAULT_LEAD_ID,
): void {
  writeLeadEntry({ briefing }, leadId);
}

// --- Which chat is the lead ------------------------------------------------

/**
 * The live chat for the recorded lead: the recorded chat, or the newest live
 * quota continuation reached from it (both directions of the link count, so a
 * continuation that started before its original was patched is still found,
 * and a purged link still leads to its continuations). The record follows the
 * live chat. Null when the record is empty or every chat in the chain is gone.
 */
export function resolveLeadAgent(
  threads: readonly Thread[] = listThreads({ includeArchived: true }),
  leadId: string = DEFAULT_LEAD_ID,
): Thread | null {
  const start = readLeadEntry(leadId).threadId?.trim();
  if (!start) return null;
  const byId = new Map(threads.map((t) => [t.id, t] as const));
  const continuedBy = new Map<string, string[]>();
  for (const t of threads) {
    const from = t.quotaContinuedFromId?.trim();
    if (from) continuedBy.set(from, [...(continuedBy.get(from) ?? []), t.id]);
  }
  const seen = new Set<string>();
  let frontier = [start];
  let best: Thread | null = null;
  for (let hop = 0; hop <= MAX_CONTINUATION_HOPS && frontier.length > 0; hop += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      if (seen.has(id)) continue;
      seen.add(id);
      const t = byId.get(id);
      // A purged record (History cleanup) still leads to its continuations.
      next.push(...(continuedBy.get(id) ?? []));
      if (!t) continue;
      if (t.status !== 'archived' && isGlobalThread(t)) {
        if (!best || t.createdAt > best.createdAt || (t.createdAt === best.createdAt && t.id > best.id)) {
          best = t;
        }
      }
      next.push(...(t.quotaContinuationIds ?? []));
    }
    frontier = next;
  }
  // Move the record to the live chat, so purging earlier links can never lose it.
  if (best && best.id !== start) writeLeadEntry({ threadId: best.id }, leadId);
  return best;
}

/** True when `thread` is the lead's live chat. Goal, title, and sourceRef play no part. */
export function isLeadAgentThread(thread: Pick<Thread, 'id'> | null | undefined): boolean {
  if (!thread?.id) return false;
  return resolveLeadAgent()?.id === thread.id;
}

/**
 * Find or create the lead. Only a person calls this (Settings → Agents →
 * Create). `createChat` is `createGlobalChat` (passed in so this file does not
 * import global-workspace, which imports the coordinator prompt, which imports
 * this file).
 */
export function ensureLeadAgent(createChat: (opts: CreateGlobalChatOpts) => Thread): Thread {
  const existing = resolveLeadAgent();
  if (existing) return existing;
  const created = createChat({ title: LEAD_AGENT_TITLE });
  writeLeadEntry({ threadId: created.id, delivered: undefined });
  return created;
}

/** Settings → Agents → Lead agent (desktop IPC `getLeadAgent`). */
export interface LeadAgentInfo {
  threadId: string | null;
  role: string;
  memory: string;
  /** True when Undo has an earlier memory to restore. */
  canUndoMemory: boolean;
  memoryChars: number;
  maxMemoryChars: number;
  maxRoleChars: number;
}

export function leadAgentInfo(): LeadAgentInfo {
  return {
    threadId: resolveLeadAgent()?.id ?? null,
    role: loadLeadRole(),
    memory: readLeadMemory(),
    canUndoMemory: existsSync(leadMemoryPrevPath()),
    memoryChars: readLeadMemory().length,
    maxMemoryChars: LEAD_MEMORY_MAX_CHARS,
    maxRoleChars: LEAD_ROLE_MAX_CHARS,
  };
}

// --- Role ------------------------------------------------------------------

export function loadLeadRole(): string {
  const role = readLeadEntry().role;
  return typeof role === 'string' ? role.trim() : '';
}

export function saveLeadRole(role: string): string {
  const next = role.trim().slice(0, LEAD_ROLE_MAX_CHARS);
  writeLeadEntry({ role: next });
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
  const before = readLeadMemory();
  if (before === memory) return;
  writePrivateFile(leadMemoryPrevPath(), before ? `${before}\n` : '');
  writePrivateFile(leadMemoryPath(), memory ? `${memory}\n` : '');
}

function readFileTrim(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Restore the memory from before its last change (the person's edit or the
 * lead's add / tidy). Undo again swaps back. Null when there is nothing to undo.
 */
export function undoLeadMemory(): string | null {
  const prevPath = leadMemoryPrevPath();
  if (!existsSync(prevPath)) return null;
  const prev = readFileTrim(prevPath);
  writeLeadMemory(prev);
  return prev;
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

const LEAD_IDENTITY_LINE = [
  "- You are this person's lead agent and act for them: their requests from the app, phone, and their own Slack DMs come to you. Do the work they would do (triage, open workspaces or sub-orchestrators, answer your workers, review) instead of handing it back. Merge, post, deploy, and images follow each project's autonomy dial; when it says ask, ask them.",
  '- Report outcomes and what needs them; answer status only when asked. Keep what you learn about them with lead_memory.',
].join('\n');

/** Role and memory in full, for the lead's turn reminder. */
export function formatLeadTurnBlock(
  role: string = loadLeadRole(),
  memory: string = readLeadMemory(),
): string {
  return [
    LEAD_IDENTITY_LINE,
    `Role (the person sets it):\n${role || '(not set)'}`,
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
  const last = readLeadEntry().delivered;
  // A full copy sent on a fresh turn (no session yet) belongs to the session that turn started.
  const seen =
    sessionId !== null &&
    last?.threadId === thread.id &&
    last.hash === hash &&
    (last.sessionId === sessionId || last.sessionId === null);
  if (seen) {
    if (last.sessionId === null) {
      writeLeadEntry({ delivered: { ...last, sessionId } });
    }
    // The agent's session can still turn out to be new (an adapter drops a stale
    // session after this is built), so the line says how to recover.
    return `${LEAD_IDENTITY_LINE}\n- Your role and memory are unchanged since they were last shown in this chat. If they are not in this conversation, call lead_memory read first.`;
  }
  writeLeadEntry({ delivered: { threadId: thread.id, sessionId, hash } });
  return formatLeadTurnBlock(role, memory);
}
