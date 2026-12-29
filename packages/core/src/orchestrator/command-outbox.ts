/**
 * What command automations owe their chats. Each attempt's output is written
 * as it is printed and removed only once it was quiet or the person has it, so
 * a retry, an app crash or a failed send never loses what a script printed.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT_OUTPUT_LABEL } from '../composer/script-output.js';
import { appDataDir } from '../store/paths.js';
import { PRIVATE_FILE_MODE } from '../store/private-file.js';

/** Longest message sent: past this the middle of the output is cut. */
export const MESSAGE_MAX_BYTES = 64 * 1024;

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

/** An attempt's file, which the command writes into while it runs. */
export function openAttempt(id: string, stamp: number, attempt: number) {
  const dir = commandOutboxDir(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${stamp}-${attempt}.out`);
  writeFileSync(file, '', { mode: PRIVATE_FILE_MODE });
  return {
    file,
    /** Keep the finished output, or drop it when the attempt was quiet or printed nothing. */
    finish(status: string, output: string, quiet: boolean): void {
      if (quiet || !output) {
        rmSync(file, { force: true });
        return;
      }
      writeFileSync(file, output, { mode: PRIVATE_FILE_MODE });
      renameSync(file, join(dir, `${stamp}-${attempt}.${status}.out`));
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
  if (status === 'overflow') return 'printed too much and was stopped';
  if (status === 'signal') return 'was stopped by a signal';
  if (status === 'spawn') return 'did not start';
  return `exited ${status.replace(/^exit/, '')}`;
}

/** The first and last part of `text`, `max` bytes in all, saying what was cut. */
export function cutMiddle(text: string, max: number, keeps = 'the automation’s kept output has all of it'): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  const half = Math.floor(max / 2);
  const cut = Math.ceil((bytes.length - 2 * half) / 1024);
  return `${bytes.subarray(0, half).toString('utf8')}\n… ${cut} KB cut from the middle; ${keeps} …\n${bytes.subarray(bytes.length - half).toString('utf8')}`;
}

/** Fenced so the output cannot close its own block. */
export function fenced(output: string): string {
  const longest = Math.max(0, ...[...output.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${output.replace(/\n$/, '')}\n${fence}`;
}

/** Shares `max` bytes so short outputs stay whole and long ones lose their middles. */
function shares(sizes: number[], max: number): number[] {
  const out = new Array<number>(sizes.length).fill(0);
  let left = max;
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a]! - sizes[b]!);
  order.forEach((i, done) => {
    out[i] = Math.min(sizes[i]!, Math.floor(left / (order.length - done)));
    left -= out[i]!;
  });
  return out;
}

/** The message for these entries, every attempt in order; null when there is nothing to say. */
export function outboxMessage(
  name: string,
  entries: readonly OutboxEntry[],
  maxBytes: number = MESSAGE_MAX_BYTES,
): string | null {
  const said = entries.filter((entry) => entry.attempt === 0 || entry.output);
  if (!said.length) return null;
  const sizes = said.map((entry) => Buffer.byteLength(entry.output));
  const room = Number.isFinite(maxBytes) ? shares(sizes, maxBytes) : sizes;
  const blocks = said.map((entry, i) => {
    const when = new Date(entry.stamp).toLocaleString();
    if (entry.attempt === 0) return `${when}: ${entry.output}`;
    return `${when}, attempt ${entry.attempt} (${ended(entry.status)}):\n${fenced(cutMiddle(entry.output, room[i]!))}`;
  });
  return [SCRIPT_OUTPUT_LABEL, `Automation: ${name}`, '', blocks.join('\n\n')].join('\n');
}
