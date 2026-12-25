/**
 * Restart to Update: record the chats with a turn running, then send each one
 * continue after relaunch. Only that restart writes the record, so a plain
 * Quit, a Stop and a crash leave nothing to resume.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prependQueuedItem } from '../composer/consume-attachments.js';
import { appDataDir } from '../store/paths.js';
import {
  listThreads,
  readThread,
  setStatus,
  updateThread,
  withThreadLock,
} from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';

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

type RecordedChat = { id: string; agentPid: number | null };
type RestartRecord = { at: string; chats: RecordedChat[] };

/** The two orchestrator methods this needs. */
export type WorkingChatsHost = {
  threadLooksLive(thread: Pick<Thread, 'id' | 'status' | 'queue' | 'agentPid' | 'updatedAt'>): boolean;
};
export type ResumeHost = { adoptPersistedQueues(): void };

function recordPath(): string {
  return join(appDataDir(), 'restart-resume.json');
}

/** Chats with a turn running now. A queued chat starts by itself after relaunch. */
export function workingChats(host: WorkingChatsHost): Thread[] {
  return listThreads().filter(
    (t) => t.status === 'running' && !t.externalHost && host.threadLooksLive(t),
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
export function recordRestartResume(host: WorkingChatsHost): void {
  const chats = workingChats(host).map((t) => ({ id: t.id, agentPid: t.agentPid ?? null }));
  if (chats.length === 0) return clearRestartResume();
  const record: RestartRecord = { at: new Date().toISOString(), chats };
  writeFileSync(recordPath(), JSON.stringify(record));
}

/** Read and delete, so one record resumes once. Nothing when it is missing, unreadable or old. */
function takeRecordedChats(now: number): RecordedChat[] {
  try {
    const raw = readFileSync(recordPath(), 'utf8');
    clearRestartResume(); // throws → send nothing rather than send on every launch
    const record = JSON.parse(raw) as RestartRecord;
    const age = now - Date.parse(record.at);
    return age <= RESTART_RESUME_MAX_AGE_MS ? record.chats : [];
  } catch {
    return [];
  }
}

/** Put the continue at the head of the chat's queue. False when its turn did not die in the restart. */
async function queueContinue({ id, agentPid }: RecordedChat): Promise<boolean> {
  return withThreadLock(id, async () => {
    const thread = readThread(id);
    if (!thread || thread.externalHost) return false;
    // `running`: the old agent process is still up, or this launch already started a queued wake.
    if (thread.status !== 'running' && thread.status !== 'queued' && thread.status !== 'stopped') {
      return false;
    }
    if (thread.status === 'stopped') {
      // Stop is the person's. A different pid is a later turn than the recorded one.
      if (thread.stop?.kind !== 'crash') return false;
      if (agentPid && thread.agentPid && thread.agentPid !== agentPid) return false;
    }
    updateThread(
      id,
      prependQueuedItem(thread.queue, thread.queueAttachments, RESTART_CONTINUE_PROMPT, [], thread.queuePerson),
    );
    // A turn this launch started keeps `running`. The old one is `queued` so that its
    // process exiting is not reported to a parent chat as a halted child.
    const startedSince = thread.status === 'running' && (thread.agentPid ?? null) !== agentPid;
    if (!startedSince) setStatus(id, 'queued');
    return true;
  });
}

/**
 * Call once on app startup, after the stale-turn reclaim.
 * Returns the chats that were sent a continue.
 */
export async function resumeAfterRestart(host: ResumeHost, now = Date.now()): Promise<string[]> {
  const resumed: string[] = [];
  for (const chat of takeRecordedChats(now)) {
    try {
      if (await queueContinue(chat)) resumed.push(chat.id);
    } catch {
      // Purged or unwritable: the other chats still resume.
    }
  }
  if (resumed.length > 0) host.adoptPersistedQueues();
  return resumed;
}
