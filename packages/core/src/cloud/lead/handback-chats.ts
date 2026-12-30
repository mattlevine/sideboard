import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { alignQueuePerson, packQueuePerson } from '../../composer/consume-attachments.js';
import { buildTurnList } from '../../composer/context-compact.js';
import { isSafeRelativePath } from '../../mirror/append-only.js';
import { CHAT_RECORD_VERSION, installChatRecord, messageIds, type RecordMessage } from '../../mirror/chat-record.js';
import { refusalAudit, type AuditFn } from '../../mirror/refusal-audit.js';
import { sessionAcceptOptions } from '../../mirror/session-accept.js';
import { adoptSession, pushSession } from '../../mirror/session-adopt.js';
import { isSessionPath, listSessionFiles, sessionRoot } from '../../mirror/session-files.js';
import { CLOUD_STOP_NOTE } from '../../orchestrator/stop-reason.js';
import { cloudLink, setOutgoing } from '../cloud-led.js';
import { withOutgoing } from '../cloud-led-outgoing.js';
import { CLOUD_ALSO_PREFIX, CLOUD_HEADING_PREFIX, isResumeNote } from '../../threads/injected-notices.js';
import { createEmptyThread, listThreads, readThread, updateThread, writeThread } from '../../store/thread-store.js';
import type { Thread, ThreadMessage } from '../../types/thread.js';
import { knownConnectionTokens } from '../connection-tokens.js';
import { maskSecrets } from '../github/credentials.js';
import type { HandoffChat, HandoffSession } from '../handoff-wire.js';
import { chatsIn } from './eligibility.js';

/**
 * The cloud's chats into the Mac's (docs/system/self-hosted-cloud.md §25.2,
 * §25.3): the session first, then the messages and what was still queued.
 * Doing it twice changes nothing.
 */

export type ReturnedChatsInput = {
  path: string;
  chats: HandoffChat[];
  /** The person kept working here: both ran, and this Mac's session stays. */
  kept: boolean;
  /** When the cloud took over. */
  since: number | null;
  /** Created in the cloud for this Mac (§25.3): what is here is a copy of the cloud's, not a history of its own. */
  born?: boolean;
  /** A folder for session copies that lost. */
  asideDir: string;
  configHome: (thread: Thread) => string;
  audit: AuditFn;
};

/** Of what the cloud ran, how much a session kept here is told. */
const NOTE_CHARS = 40_000;

/** As the upload starred them: a token is ASCII, and the stars are as long. */
const masked = (bytes: Buffer): Buffer => Buffer.from(maskSecrets(bytes.toString('latin1'), knownConnectionTokens()), 'latin1');

/**
 * The cloud's copy of a session file with this Mac's own bytes back wherever
 * the two agree once starred: stars never go over a token the Mac has. The
 * cloud's byte may also be this Mac's own, where a connected token went up
 * before the host took connections and so was not starred (§28).
 */
export function unstar(mine: Buffer, theirs: Buffer, lines: boolean): Buffer {
  const starred = masked(mine);
  const most = Math.min(starred.length, theirs.length);
  let same = 0;
  while (same < most && (starred[same] === theirs[same] || mine[same] === theirs[same])) same += 1;
  if (lines && same < mine.length) same = mine.lastIndexOf(0x0a, same - 1) + 1;
  return Buffer.concat([mine.subarray(0, same), theirs.subarray(same)]);
}

/**
 * Whether this Mac's copy of the session now holds everything the cloud's does.
 * A session here is only ever added to: where each side has bytes the other
 * lacks, this Mac's stays and the cloud's copy is set aside. The transcripts
 * (`.jsonl`) decide that. Of the files beside them this Mac keeps its own, and
 * gets those only the cloud made: Claude rewrites a subagent's `.meta.json`
 * when it finishes, so the cloud may hold an older one.
 */
async function takeSession(input: ReturnedChatsInput, thread: Thread, session: HandoffSession): Promise<boolean> {
  const { harness, sessionId } = session;
  const home = input.configHome(thread);
  const root = await sessionRoot(harness, home, thread.worktreePath);
  const local = await listSessionFiles(harness, home, thread.worktreePath, sessionId);
  const transcript = (path: string) => path.endsWith('.jsonl');
  const staging = mkdtempSync(join(tmpdir(), 'sb-handback-session-'));
  try {
    const files: { path: string; size: number }[] = [];
    const beside: typeof files = [];
    for (const file of session.files) {
      if (!isSafeRelativePath(file.path) || !isSessionPath(harness, sessionId, file.path)) return false;
      const mine = local.some((f) => f.path === file.path);
      if (mine && !transcript(file.path)) continue;
      const theirs = Buffer.from(file.data, 'base64');
      const bytes = mine ? unstar(readFileSync(join(root, file.path)), theirs, true) : theirs;
      mkdirSync(dirname(join(staging, file.path)), { recursive: true });
      writeFileSync(join(staging, file.path), bytes);
      (transcript(file.path) ? files : beside).push({ path: file.path, size: bytes.length });
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(input.asideDir, { recursive: true, mode: 0o700 });
    const accept = sessionAcceptOptions(harness, sessionId, refusalAudit(input.audit));
    const adopted = await adoptSession({
      incoming: { root: staging, files },
      local: { root, files: local.filter((f) => transcript(f.path)) },
      // Never: the cloud's copy may have started short of this one, and taking it would lose the rest.
      incomingLeads: false,
      asideDir: join(input.asideDir, thread.id),
      accept,
    });
    const holds = adopted.outcome === 'installed' || adopted.outcome === 'fast-forwarded' || adopted.outcome === 'unchanged';
    if (holds) await pushSession({ root: staging, files: beside }, root, accept);
    return holds;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** A chat started in the cloud on this checkout: made here beside the others. */
function chatFor(input: ReturnedChatsInput, chat: HandoffChat): Thread | null {
  const prior = readThread(chat.chatId);
  if (prior) return prior;
  // Of a workspace created in the cloud, each chat was taken on here as it appeared (`bornWaits`): one that is
  // not here was archived there, or deleted here, and is not made again.
  if (input.born) return null;
  const sibling = chatsIn(listThreads(), input.path)[0];
  if (!sibling || !/^[A-Za-z0-9_-]{1,64}$/.test(chat.chatId)) return null;
  const { title, sourceType, sourceRef, branchName, worktreePath, repoPath, agent, autonomy } = { ...sibling, title: chat.title.slice(0, 200) };
  const thread: Thread = { ...createEmptyThread({ title, sourceType, sourceRef, branchName, worktreePath, repoPath, agent, autonomy }), id: chat.chatId };
  writeThread(thread);
  return thread;
}

const clock = (at: number) => new Date(at).toISOString();

/** A chat whose turns in the cloud are now here, and how the last one ended. */
export type CloudRan = { chatId: string; outcome: 'completed' | 'failed' | 'canceled' };

/** Messages that waited in the cloud: queued here only once the cloud has given them up. */
export type ReturnedQueue = { chatId: string; texts: string[] };

/** What one chat's return left to do once the lead is back. `held`: it was stopped there. */
type TakenChat = { ran: CloudRan | null; queued: string[]; held?: boolean };

/** A turn this Mac cut off ran to its end in the cloud, so the chat no longer reads stopped here. */
function endedAs(last: HandoffChat['last'], queued: boolean): Partial<Thread> {
  if (last === 'failed' || last === 'killed') return { status: 'error', lastError: 'The turn failed in your cloud.' };
  return last === 'done' ? { status: queued ? 'queued' : 'idle' } : {};
}

async function takeChat(input: ReturnedChatsInput, chat: HandoffChat): Promise<TakenChat | null> {
  const found = chatFor(input, chat);
  if (!found || !chat.record) return null;
  if (found.status === 'running') throw new Error('a turn is running here');
  const sameAgent = chat.session?.harness === found.agent;
  // The session comes first, and a failure to read it costs only the resume.
  const usable = chat.session && sameAgent ? await takeSession(input, found, chat.session).catch(() => false) : false;
  // Read after the wait: a message queued here meanwhile is not written over.
  const thread = readThread(found.id);
  if (!thread) return null;
  if (thread.status === 'running') throw new Error('a turn is running here');
  const record = chat.record.messages as RecordMessage[];
  const patch = installChatRecord(
    { version: CHAT_RECORD_VERSION, chatId: chat.chatId, fields: chat.record.fields, messages: record },
    { worktreePath: thread.worktreePath, repoPath: thread.repoPath, autonomy: thread.autonomy },
  );
  if (input.born) return takeBornChat(thread, chat, patch, usable);
  const mine = new Set(messageIds(thread.messages));
  const added = (patch.messages ?? []).filter((_, i) => !mine.has(record[i]!.id));
  const ran = added.filter((m) => m.role === 'agent' && !isResumeNote(m.text));
  // A turn that failed may have said nothing. It still ran there, and its Lead is told.
  const failed = chat.last === 'failed' || chat.last === 'killed';
  const ended = ran.length > 0 || (failed && added.length > 0);

  const waiting = (patch.queue ?? chat.queued ?? []).filter((text) => !thread.queue.includes(text));
  // Stopped there: it stays stopped. Of a chat both sides ran, only one with something waiting from there.
  const held = chat.parked === true && (!input.kept || waiting.length > 0);
  if (added.length === 0) return waiting.length || held ? { ran: null, queued: waiting, held } : null;

  const at = clock(input.since ?? Date.now());
  // A session this Mac has stays its own: the cloud's is taken only as more of it (or where there is none).
  const holds = usable && (!thread.sessionId || thread.sessionId === chat.session!.sessionId);
  // Its next turn is told what ran where it could not see.
  const tell = ran.length > 0 && (input.kept || Boolean(thread.sessionId && !holds));
  const messages: ThreadMessage[] = [...thread.messages];
  if (added.length) {
    const what = input.kept
      ? 'This Mac kept working too, so both histories are here: above is what ran on this Mac, below is what ran in your cloud.'
      : `What follows ran in your cloud.${tell ? ' This Mac kept its own agent session, which is told what ran there at its next turn.' : ''}`;
    messages.push({ role: 'agent', text: `${CLOUD_HEADING_PREFIX}, from ${at}. ${what}`, ts: added[0]!.ts }, ...added);
  }
  if (tell) {
    const turns = buildTurnList(added.filter((m) => !isResumeNote(m.text)), NOTE_CHARS);
    const where = input.kept ? 'on its own copy of the files' : 'and its work on the files is here';
    messages.push({ role: 'agent', text: `${CLOUD_ALSO_PREFIX} from ${at}, ${where}. This session does not hold those turns:\n\n${turns}\n\nCheck what it already did (in git and on the remote, for anything left out here) before repeating anything that pushes, merges, sends or deploys.`, ts: new Date().toISOString() });
  }
  updateThread(thread.id, {
    messages,
    ...(input.kept ? {} : { sessionId: thread.sessionId ?? (usable ? chat.session!.sessionId : null) }),
    ...(!input.kept && typeof patch.planMode === 'boolean' ? { planMode: patch.planMode } : {}),
    // Not queued yet: nothing here runs before the cloud has given the lead back (queueReturned).
    ...(ended && (thread.status === 'stopped' || thread.status === 'error') ? endedAs(chat.last, false) : {}),
  });
  const outcome: CloudRan | null = ended ? { chatId: thread.id, outcome: failed ? 'failed' : chat.last === 'stopped' ? 'canceled' : 'completed' } : null;
  return { ran: outcome, queued: waiting, held };
}

/**
 * A chat of a workspace created in the cloud: the Mac's record of it is the cloud's pages, so the cloud's record
 * takes its place (at the same positions, so a page read meanwhile changes nothing), with its session.
 */
function takeBornChat(thread: Thread, chat: HandoffChat, patch: Partial<Thread>, usable: boolean): TakenChat | null {
  const waiting = (patch.queue ?? chat.queued ?? []).filter((text) => !thread.queue.includes(text));
  const failed = chat.last === 'failed' || chat.last === 'killed';
  if (!patch.messages?.length) return waiting.length ? { ran: null, queued: waiting } : null;
  const { messages, arrived } = withOutgoing(patch.messages, cloudLink(thread.id)?.outgoing ?? []);
  // Sent from here and in the cloud's transcript, so it ran there, whether or not its receipt is back. Off the link
  // now, or releasing the chat would queue it to run again (born-return.ts).
  for (const opId of arrived) setOutgoing(thread.id, opId, null);
  // Stopped there: what waits behind waits for the next send, as it did there.
  const stopped = chat.parked === true || chat.last === 'stopped';
  const why = failed ? 'The turn failed in your cloud.' : stopped ? CLOUD_STOP_NOTE : null;
  updateThread(thread.id, {
    messages,
    sessionId: usable ? chat.session!.sessionId : null,
    ...(typeof patch.planMode === 'boolean' ? { planMode: patch.planMode } : {}),
    // Archived here stays archived: its history comes back, and the tab does not.
    ...(thread.status === 'archived'
      ? {}
      : { status: stopped ? ('stopped' as const) : failed ? ('error' as const) : ('idle' as const), lastError: why, stop: stopped ? { kind: 'stop' as const, reason: why!, at: new Date().toISOString() } : null }),
  });
  return { ran: null, queued: waiting };
}

/** The chats' messages and sessions, in now. What is left to do once the lead is back is returned. */
export async function applyReturnedChats(input: ReturnedChatsInput): Promise<{ ran: CloudRan[]; queued: ReturnedQueue[]; held: string[] }> {
  const ran: CloudRan[] = [];
  const queued: ReturnedQueue[] = [];
  const held: string[] = [];
  for (const chat of input.chats) {
    const one = await takeChat(input, chat);
    if (one?.ran) ran.push(one.ran);
    if (one?.queued.length) queued.push({ chatId: chat.chatId, texts: one.queued });
    if (one?.held) held.push(chat.chatId);
  }
  return { ran, queued, held };
}

/**
 * Once the cloud has given the lead back: what waited there is queued here,
 * ahead of what was typed here, once. A chat with something queued goes on,
 * unless it was stopped there (`held`): then it waits for the next send.
 */
export function queueReturned(queued: ReturnedQueue[], chatIds: string[], held: string[] = []): void {
  const byChat = new Map(queued.map((q) => [q.chatId, q.texts]));
  for (const id of new Set([...chatIds, ...byChat.keys()])) {
    const thread = readThread(id);
    if (!thread) continue;
    const waiting = (byChat.get(id) ?? []).filter((text) => !thread.queue.includes(text));
    // A chat stopped there arrives stopped, whether or not anything waits.
    const stop = held.includes(id) && thread.status !== 'running' && thread.status !== 'archived';
    if (!stop && waiting.length === 0 && thread.queue.length === 0) continue;
    const flags = alignQueuePerson(thread.queue.length, thread.queuePerson);
    updateThread(id, {
      ...(waiting.length
        ? {
            queue: [...waiting, ...thread.queue],
            queueAttachments: [...waiting.map(() => []), ...thread.queue.map((_, i) => thread.queueAttachments?.[i] ?? [])],
            queuePerson: packQueuePerson([...waiting.map(() => true), ...flags]),
          }
        : {}),
      ...(stop
        ? { status: 'stopped' as const, lastError: CLOUD_STOP_NOTE, stop: { kind: 'stop' as const, reason: CLOUD_STOP_NOTE, at: new Date().toISOString() } }
        : thread.status === 'idle'
          ? { status: 'queued' as const }
          : {}),
    });
  }
}

/**
 * The turns this Mac cut off are over once the work is back: what was queued
 * behind them runs, where a plain stop would hold it for the next send.
 */
export function unparkCut(cut: string[]): void {
  for (const id of cut) {
    const thread = readThread(id);
    if (thread?.status === 'stopped' && thread.queue.length) updateThread(id, { status: 'queued' });
  }
}
