/**
 * Restart to Update: record the turns this process is running, then on the next
 * launch put one continue (or the request no agent ever got) at the head of each
 * chat's queue. Only that restart writes the record, so a plain Quit, a Stop and
 * a crash leave nothing to resume.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeTurnAttachments, prependQueuedItem } from '../composer/consume-attachments.js';
import { appDataDir } from '../store/paths.js';
import {
  listThreads,
  readThread,
  setStatus,
  updateThread,
  withThreadLock,
} from '../store/thread-store.js';
import { isGlobalThread } from '../store/orchestrator-thread.js';
import type { Thread, ThreadAttachment } from '../types/thread.js';
import { isPidAlive } from './agent-pid.js';
import type { EnqueueSendHost } from './enqueue-thread-send.js';

/** An install takes a minute or two. An older record belongs to a restart that never happened. */
export const RESTART_RESUME_MAX_AGE_MS = 10 * 60_000;

/**
 * The first sentence is the crash-continue one on purpose: the turn runner and
 * both transcripts key on it, so this is a continue and not the person's message.
 */
export const RESTART_CONTINUE_PROMPT = [
  'The previous agent process ended before it finished.',
  'Sideboard restarted to install an update. This was not a Stop.',
  '',
  'Continue from where you left off. Check what already happened before you repeat a command.',
].join('\n');

type Request = { prompt: string; attachments: ThreadAttachment[] };
/** `request` is set while the agent has not been started: it is then nowhere on disk to resume from. */
type RecordedChat = { id: string; agentPid: number | null; request?: Request };
type RestartRecord = { at: string; chats: RecordedChat[] };

/** The part of the orchestrator this needs: which turns are in this process. */
export type TurnHost = {
  sendHost(): Pick<
    EnqueueSendHost,
    'activeTurns' | 'startingTurns' | 'openSteerPrompt' | 'reusedUserPrompt'
  >;
};

function recordPath(): string {
  return join(appDataDir(), 'restart-resume.json');
}

/**
 * The turn has put a question, plan or decision to the person. A continue would
 * carry on without the answer, and the queued item would hide the question.
 * Permission prompts are not this: they die with the app, so the turn asks again.
 */
function waitsOnPerson(thread: Thread): boolean {
  const source = thread.agentBlock?.source;
  return source === 'ask_user' || source === 'plan' || source === 'decision';
}

/**
 * Chats whose turn is in this process, so a restart ends it. A turn another
 * process runs survives, and a queued chat starts by itself after relaunch.
 */
export function workingChats(host: TurnHost): Thread[] {
  const { activeTurns, startingTurns } = host.sendHost();
  return listThreads().filter(
    (t) =>
      t.status === 'running' &&
      !t.externalHost &&
      // While a turn prepares, the mark is from the question its request may be answering.
      (startingTurns.has(t.id) || (activeTurns.has(t.id) && !waitsOnPerson(t))),
  );
}

/** Body of the "ready to install" dialog. */
export function restartPromptDetail(working: number): string {
  const base = 'Restart now to apply the update.';
  if (working <= 0) return base;
  const who = working === 1 ? '1 agent is' : `${working} agents are`;
  return `${base}\n\n${who} working and will carry on after the restart.`;
}

export function clearRestartResume(): void {
  rmSync(recordPath(), { force: true });
}

/** Call right before `quitAndInstall`. */
export function recordRestartResume(host: TurnHost): void {
  const { startingTurns, openSteerPrompt } = host.sendHost();
  const chats = workingChats(host).map((t): RecordedChat => {
    const draft = startingTurns.has(t.id) ? openSteerPrompt.get(t.id) : undefined;
    const request = draft?.text
      ? {
          prompt: draft.text,
          attachments: mergeTurnAttachments(t.pendingTurnAttachments, draft.attachments),
        }
      : undefined;
    return { id: t.id, agentPid: t.agentPid ?? null, request };
  });
  if (chats.length === 0) return clearRestartResume();
  const record: RestartRecord = { at: new Date().toISOString(), chats };
  writeFileSync(recordPath(), JSON.stringify(record));
}

/** Read and delete, so one record resumes once. Nothing when it is missing, unreadable or old. */
function takeRecord(now: number): RestartRecord | null {
  try {
    const raw = readFileSync(recordPath(), 'utf8');
    clearRestartResume(); // throws → send nothing rather than send on every launch
    const record = JSON.parse(raw) as RestartRecord;
    return now - Date.parse(record.at) <= RESTART_RESUME_MAX_AGE_MS ? record : null;
  } catch {
    return null;
  }
}

/** Queue what the restart interrupted. False when the chat is no longer on the recorded turn. */
async function queueInterrupted(
  host: TurnHost,
  { id, agentPid, request }: RecordedChat,
  recordedAt: number,
): Promise<boolean> {
  return withThreadLock(id, async () => {
    const thread = readThread(id);
    if (!thread || thread.externalHost) return false;
    // Stop is the person's. `running` is not reclaimed yet.
    const interrupted =
      thread.status === 'running' ||
      (thread.status === 'stopped' && thread.stop?.kind === 'crash');
    if (!interrupted) return false;
    // Reconcile is about to mark it broken, and would still run a queue.
    if (!isGlobalThread(thread) && !existsSync(thread.worktreePath)) return false;

    const asked = [...thread.messages].reverse().find((m) => m.role === 'user');
    const ownBubble = Boolean(request) && asked?.text === request?.prompt;
    // A later turn has asked something else since the click.
    if (asked && Date.parse(asked.ts) > recordedAt && !ownBubble) return false;
    // A different pid is another turn, unless it is this request spawned after the
    // click. Never one that is still alive: the queue drain would kill it.
    const otherPid = (thread.agentPid ?? null) !== agentPid;
    if (otherPid && (!ownBubble || isPidAlive(thread.agentPid ?? 0))) return false;

    const undelivered = otherPid ? undefined : request;
    if (!undelivered && waitsOnPerson(thread)) return false; // asked after the click
    const last = thread.messages.at(-1);
    // Its bubble is already in the transcript: do not add a second one.
    if (undelivered && last?.role === 'user' && last.text === undelivered.prompt) {
      host.sendHost().reusedUserPrompt.add(id);
    }
    updateThread(id, {
      ...prependQueuedItem(
        thread.queue,
        thread.queueAttachments,
        undelivered?.prompt ?? RESTART_CONTINUE_PROMPT,
        undelivered?.attachments,
        thread.queuePerson,
      ),
      ...(undelivered ? { pendingTurnAttachments: [] } : {}),
    });
    // `queued`, so the old process exiting is not reported to a parent as a halted child.
    setStatus(id, 'queued');
    return true;
  });
}

/**
 * Call on app startup before anything adopts a queue (reconcile, the store
 * watcher, the heal interval), so the interrupted work runs before what was
 * waiting behind it. The adoption that follows starts it. Returns the chats queued.
 */
export async function queueRestartResume(host: TurnHost, now = Date.now()): Promise<string[]> {
  const record = takeRecord(now);
  const resumed: string[] = [];
  for (const chat of record?.chats ?? []) {
    try {
      if (await queueInterrupted(host, chat, Date.parse(record!.at))) resumed.push(chat.id);
    } catch {
      // Purged or unwritable: the other chats still resume.
    }
  }
  return resumed;
}
