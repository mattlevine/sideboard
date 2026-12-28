/**
 * What command automations owe their chats. Each attempt's output is written
 * as it arrives and removed only once it was quiet or the chat took it, so a
 * retry, an app crash or a failed send never loses what a script printed.
 */
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { SCRIPT_OUTPUT_LABEL } from '../composer/script-output.js';
import { appDataDir } from '../store/paths.js';
import { PRIVATE_FILE_MODE } from '../store/private-file.js';

/** Longest message sent. Older entries are dropped first. */
const MESSAGE_MAX_CHARS = 24_000;

export function commandOutboxDir(id: string): string {
  return join(appDataDir(), 'command-outbox', id.replace(/[^A-Za-z0-9-]/g, ''));
}

/** `<run start ms>-<attempt>[.<status>].out`. Attempt 0 is a note from Sideboard. */
export interface OutboxEntry {
  file: string;
  stamp: number;
  attempt: number;
  /** Null while the attempt runs, and after a crash that cut it off. */
  status: string | null;
  output: string;
}

const NAME_RE = /^(\d+)-(\d+)(?:\.([a-z0-9]+))?\.out$/;

export function readOutbox(id: string): OutboxEntry[] {
  const dir = commandOutboxDir(id);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: OutboxEntry[] = [];
  for (const name of names) {
    const match = NAME_RE.exec(name);
    if (!match) continue;
    const file = join(dir, name);
    try {
      out.push({
        file,
        stamp: Number(match[1]),
        attempt: Number(match[2]),
        status: match[3] ?? null,
        output: readFileSync(file, 'utf8'),
      });
    } catch {
      // Removed while listing.
    }
  }
  return out.sort((a, b) => a.stamp - b.stamp || a.attempt - b.attempt);
}

/** An attempt's file, appended to while the command runs. */
export function openAttempt(id: string, stamp: number, attempt: number) {
  const dir = commandOutboxDir(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let file = join(dir, `${stamp}-${attempt}.out`);
  writeFileSync(file, '', { mode: PRIVATE_FILE_MODE });
  return {
    append(chunk: Buffer): void {
      try {
        appendFileSync(file, chunk);
      } catch {
        // Deleted mid-run, or a full disk: the finished output is still held in memory.
      }
    },
    /** Keep the finished output, or drop it when the attempt was quiet or printed nothing. */
    finish(status: string, output: string, quiet: boolean): void {
      if (quiet || !output) {
        rmSync(file, { force: true });
        return;
      }
      writeFileSync(file, output, { mode: PRIVATE_FILE_MODE });
      const done = join(dir, `${stamp}-${attempt}.${status}.out`);
      renameSync(file, done);
      file = done;
    },
  };
}

export function addOutboxNote(id: string, stamp: number, note: string): void {
  const dir = commandOutboxDir(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${stamp}-0.note.out`), note, { mode: PRIVATE_FILE_MODE });
}

export function removeOutboxEntries(entries: readonly OutboxEntry[]): void {
  for (const entry of entries) rmSync(entry.file, { force: true });
}

export function removeOutbox(id: string): void {
  rmSync(commandOutboxDir(id), { recursive: true, force: true });
}

function ended(status: string | null): string {
  if (status == null) return 'cut off before it finished';
  if (status === 'timeout') return 'ran past its time limit';
  if (status === 'signal') return 'was stopped by a signal';
  if (status === 'spawn') return 'did not start';
  return `exited ${status.replace(/^exit/, '')}`;
}

/** Fenced so the output cannot close its own block. */
function fenced(output: string): string {
  const longest = Math.max(0, ...[...output.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${output.replace(/\n$/, '')}\n${fence}`;
}

/** The message for these entries; null when there is nothing to say. */
export function outboxMessage(
  name: string,
  entries: readonly OutboxEntry[],
  maxChars: number = MESSAGE_MAX_CHARS,
): string | null {
  const blocks = entries
    .filter((entry) => entry.attempt === 0 || entry.output)
    .map((entry) => {
      const when = new Date(entry.stamp).toLocaleString();
      if (entry.attempt === 0) return `${when}: ${entry.output}`;
      return `${when}, attempt ${entry.attempt} (${ended(entry.status)}):\n${fenced(entry.output)}`;
    });
  if (!blocks.length) return null;
  let dropped = 0;
  while (blocks.length > 1 && blocks.join('\n\n').length > maxChars) {
    blocks.shift();
    dropped += 1;
  }
  return [
    SCRIPT_OUTPUT_LABEL,
    `Automation: ${name}`,
    ...(dropped ? [`(${dropped} older entries left out for length.)`] : []),
    '',
    blocks.join('\n\n'),
  ].join('\n');
}
