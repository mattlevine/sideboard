import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { kill, type ProcessOps, type ProcRef } from './process-tree.js';
import { readPaused } from './watchdog.js';

/**
 * Processes that still have to be ended (docs/system/self-hosted-cloud.md §25.3,
 * F11), recorded in files of their own: the next watchdog writes `paused.json`
 * afresh, over whatever is there. A file goes only once everything it names is
 * ended. One that cannot be read stays, and is tried again.
 */

const unendedDir = (leadDir: string) => join(leadDir, 'unended');
let count = 0;

function newRecord(leadDir: string): string {
  mkdirSync(unendedDir(leadDir), { recursive: true, mode: 0o700 });
  return join(unendedDir(leadDir), `${Date.now()}-${process.pid}-${++count}.json`);
}

function write(file: string, procs: ProcRef[]): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ v: 1, paused: { left: { procs } } })}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export function keepUnended(leadDir: string, procs: ProcRef[]): void {
  if (procs.length) write(newRecord(leadDir), procs);
}

/** Moves a watchdog's `paused.json`, unread, to where no watchdog writes. */
export function setPausedAside(paused: string): void {
  try {
    renameSync(paused, newRecord(dirname(paused)));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Tries every record again, signalling only what is still the process recorded. */
export function endUnended(ops: ProcessOps, leadDir: string): void {
  let names: string[];
  try {
    names = readdirSync(unendedDir(leadDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const file = join(unendedDir(leadDir), name);
    const records = readPaused(file);
    if (!records) continue;
    const refs = Object.values(records).flatMap((r) => r.procs);
    const left = refs.length ? kill(ops, refs, new Set([process.pid]), true) : [];
    if (left.length) write(file, left);
    else rmSync(file, { force: true });
  }
}
