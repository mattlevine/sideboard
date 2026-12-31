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
  tools: Set<string>;
  skills: Set<string>;
  urls: string[];
  /** Chat ref → the texts sent to it. */
  posts: Map<string, string[]>;
  /** Where the runs' chats ran on this Mac. */
  cwds: string[];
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
    tools: new Set(),
    skills: new Set(),
    urls: [],
    posts: new Map(),
    cwds: [],
  };
  const { task } = input;
  const mark = `[Scheduled: ${task.name}]`;
  const chatIds = [...new Set([task.threadId, task.lastThreadId, ...task.runs.map((r) => r.threadId)].filter((id): id is string => Boolean(id)))];

  const read = (turns: ThreadMessage[][], cwd: string) => {
    for (const turn of turns) {
      const index = past.runs;
      past.runs += 1;
      const named = new Set<string>();
      let first = true;
      for (const part of turn.flatMap((m) => m.parts ?? [])) {
        if (part.type !== 'tool') continue;
        past.tools.add(part.name);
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
        if (str(part.input?.url)) past.urls.push(str(part.input?.url));
        if (SEND_TOOLS.test(part.name) && part.status !== 'error') {
          const to = str(part.input?.ref);
          const text = str(part.input?.message) || str(part.input?.prompt);
          if (to && text) past.posts.set(to, [...(past.posts.get(to) ?? []), text]);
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
    read(turnsAfter(chat.messages, (m) => (own ? m.text.startsWith('[Scheduled: ') : m.text.startsWith(mark))), cwd);
  }

  past.runTurns = past.runs;

  for (const [to, texts] of [...past.posts]) {
    const chat = input.chat(to);
    if (!chat || runChats.includes(chat.id)) continue;
    const answered = turnsAfter(chat.messages, (m) => runChats.some((id) => m.text.includes(`sideboard://chat/${id})`)) || texts.some((t) => m.text.includes(t)));
    read(answered, chat.worktreePath || where.cwd);
  }
  return past;
}
