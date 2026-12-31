/**
 * What an automation's earlier runs did, from the chats kept of them: the
 * commands, the files, the tools, and the turns that answered what a run
 * posted to another chat. Only those turns are read, never the rest of a chat.
 */
import { posix } from 'node:path';
import type { ScheduledTask } from '../../../store/schedule-types.js';
import type { MessagePart, Thread, ThreadMessage } from '../../../types/thread.js';
import { shellCommands } from './shell-words.js';
import type { Where } from './source-model.js';
import { VERCEL_IDS } from './vercel-ids.js';

type ToolPart = Extract<MessagePart, { type: 'tool' }>;

export interface PastCommand {
  argv: string[];
  cwd: string;
  /** Which run, or reply to one, it was in. */
  turn: number;
}

export interface PastRuns {
  /** Turns read: runs, then replies to what they posted. */
  runs: number;
  /** How many of those were runs; the rest answered what a run posted. */
  runTurns: number;
  commands: PastCommand[];
  /** The first command of each run that started one. */
  firstCommands: PastCommand[];
  /** Full path → how many turns named it. */
  reads: Map<string, number>;
  writes: Set<string>;
  /** Command lines with a part that could not be read. */
  partial: number;
  /** Past runs whose chats are gone, so nothing was read from them. */
  gone: number;
  /** Vercel ids that runs' tools printed: only ever offered to the person. */
  printed: Set<string>;
  tools: Set<string>;
  /** Tools and pages the runs themselves used, not the replies. */
  runTools: Set<string>;
  runUrls: string[];
  skills: Set<string>;
  /** Chat ref → what the runs sent to it, and when. */
  posts: Map<string, Sent[]>;
  /** Where the runs' chats ran on this Mac. */
  cwds: string[];
}

export interface Sent {
  text: string;
  /** The run chat that sent it. */
  from: string;
  /** When its run started and ended, ms. */
  start: number;
  end: number;
}

/** A sent message may wait behind a turn already going. */
const DELIVERY_MS = 60 * 60_000;

/** Whether `message` is the one a send put there: its very text, or a peer note carrying it, at that time. */
function delivered(message: ThreadMessage, sent: Sent): boolean {
  const at = Date.parse(message.ts);
  if (!(at >= sent.start && at <= sent.end + DELIVERY_MS)) return false;
  const text = message.text.trim();
  const body = sent.text.trim();
  if (text === body) return true;
  const [first, ...rest] = text.split('\n');
  return first!.startsWith('Sideboard: peer note from [') && first!.endsWith(`](sideboard://chat/${sent.from}).`) && rest.join('\n').startsWith(body);
}

const SEND_TOOLS = /(^|__)(send_to_chat|send_to_peer)$/;
const WRITE_TOOLS = /(write|edit|patch|create_file|file_change)/i;

/** The messages that answer a message `starts` accepts: up to the next one from the person. */
function turnsAfter(messages: readonly ThreadMessage[], starts: (m: ThreadMessage) => boolean): ThreadMessage[][] {
  const turns: ThreadMessage[][] = [];
  let open: ThreadMessage[] | null = null;
  for (const message of messages) {
    if (message.role === 'user' && message.origin !== 'continue') {
      open = null;
      if (starts(message)) {
        open = [message];
        turns.push(open);
      }
    } else open?.push(message);
  }
  return turns;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function commandOf(part: ToolPart): string {
  const raw = part.input?.command;
  if (Array.isArray(raw)) {
    // `["bash", "-lc", "…"]`
    const words = raw.filter((w): w is string => typeof w === 'string');
    const flag = words.findIndex((w) => /^-l?c$/.test(w));
    return flag >= 0 ? (words[flag + 1] ?? '') : words.join(' ');
  }
  return str(raw);
}

export interface PastRunsInput {
  task: Pick<ScheduledTask, 'name' | 'threadId' | 'runs' | 'lastThreadId'>;
  chat: (id: string) => Thread | null;
}

export function readPastRuns(input: PastRunsInput, where: Where): PastRuns {
  const past: PastRuns = {
    runs: 0,
    runTurns: 0,
    commands: [],
    firstCommands: [],
    reads: new Map(),
    writes: new Set(),
    partial: 0,
    gone: 0,
    printed: new Set(),
    tools: new Set(),
    runTools: new Set(),
    runUrls: [],
    skills: new Set(),
    posts: new Map(),
    cwds: [],
  };
  const { task } = input;
  const mark = `[Scheduled: ${task.name}]`;
  // What this Mac did: a chat brought home from a cloud run holds its words only, not what it ran.
  const runs = task.runs.filter((r) => !r.cloud);
  const chatIds = [...new Set([task.threadId, task.lastThreadId, ...runs.map((r) => r.threadId)].filter((id): id is string => Boolean(id)))];

  const read = (turns: ThreadMessage[][], cwd: string, from: string | null) => {
    for (const turn of turns) {
      const index = past.runs;
      past.runs += 1;
      const named = new Set<string>();
      let first = true;
      for (const part of turn.flatMap((m) => m.parts ?? [])) {
        if (part.type !== 'tool') continue;
        past.tools.add(part.name);
        if (from) {
          past.runTools.add(part.name);
          for (const m of (part.result ?? '').matchAll(VERCEL_IDS)) past.printed.add(m[1]!);
        }
        const full = (path: string) => posix.resolve(cwd, path.startsWith('~/') ? posix.join(where.home, path.slice(2)) : path);
        const line = commandOf(part);
        if (line) {
          const shell = shellCommands(line, { home: where.home, cwd: str(part.input?.workdir) || cwd });
          if (shell.partial) past.partial += 1;
          for (const c of shell.commands) past.commands.push({ ...c, turn: index });
          if (first && shell.commands[0]) past.firstCommands.push({ ...shell.commands[0], turn: index });
          first = false;
          for (const path of shell.reads) named.add(path);
          for (const path of shell.writes) past.writes.add(path);
        }
        // A search's `path` is a folder, which is never sent.
        const file = str(part.input?.file_path) || str(part.input?.notebook_path) || str(part.filePath) || (/read|write|edit/i.test(part.name) ? str(part.input?.path) : '');
        if (file) {
          if (WRITE_TOOLS.test(part.name)) past.writes.add(full(file));
          else named.add(full(file));
        }
        if (part.name === 'Skill' && str(part.input?.skill)) past.skills.add(str(part.input?.skill));
        if (from && str(part.input?.url)) past.runUrls.push(str(part.input?.url));
        if (from && SEND_TOOLS.test(part.name) && part.status !== 'error') {
          const to = str(part.input?.ref);
          const text = str(part.input?.message) || str(part.input?.prompt);
          const [start, end] = [Date.parse(turn[0]!.ts), Date.parse(turn[turn.length - 1]!.ts)];
          if (to && text) past.posts.set(to, [...(past.posts.get(to) ?? []), { text, from, start, end }]);
        }
      }
      for (const path of named) past.reads.set(path, (past.reads.get(path) ?? 0) + 1);
    }
  };

  const runChats: string[] = [];
  for (const id of chatIds) {
    const chat = input.chat(id);
    if (!chat) continue;
    runChats.push(chat.id);
    const cwd = chat.worktreePath || where.cwd;
    past.cwds.push(cwd);
    // A chat of the run's own may have been named differently then; a shared one must match exactly.
    const own = id !== task.threadId;
    read(turnsAfter(chat.messages, (m) => (own ? m.text.startsWith('[Scheduled: ') : m.text.startsWith(mark))), cwd, chat.id);
  }

  past.runTurns = past.runs;
  past.gone = runs.filter((r) => (r.threadId ? !input.chat(r.threadId) : !r.error)).length;

  for (const [to, sends] of past.posts) {
    const chat = input.chat(to);
    if (!chat || runChats.includes(chat.id)) continue;
    // Each send answers for one message, so the same words typed again are not taken for it.
    const waiting = [...sends];
    const answered = turnsAfter(chat.messages, (m) => {
      const n = waiting.findIndex((sent) => delivered(m, sent));
      if (n >= 0) waiting.splice(n, 1);
      return n >= 0;
    });
    read(answered, chat.worktreePath || where.cwd, null);
  }
  return past;
}
