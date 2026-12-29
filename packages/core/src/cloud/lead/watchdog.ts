import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { Fence, type Paused, type Stamp } from './fence.js';
import { systemProcessOps, type ProcessOps } from './process-tree.js';
import { keepUnended } from './unended.js';
import { parseLine, type FromWatchdog, type ToWatchdog } from './watchdog-wire.js';

/**
 * The watchdog as a process (docs/system/self-hosted-cloud.md §25.3, F11):
 * its own, so a crashed or hung app does not leave agents running. It holds no
 * key and talks to nobody but the app, over its stdin. When the app is gone it
 * goes on counting, pauses what is armed, records it, and leaves.
 */

/** A file that is not there records nothing. Null: it cannot be read, so what it records is not known. */
export function readPaused(file: string): Record<string, Paused> | null {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { paused: Record<string, Paused> }).paused ?? {};
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

function writePaused(file: string, paused: Record<string, Paused>): void {
  if (Object.keys(paused).length === 0) return rmSync(file, { force: true });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ v: 1, paused })}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export type WatchdogIo = {
  input: NodeJS.ReadableStream;
  output: (message: FromWatchdog) => void;
  ops?: ProcessOps;
  now?: () => Stamp;
  tickMs?: number;
  /** The app is gone and there is nothing left to pause. */
  done: () => void;
};

export function runWatchdog(io: WatchdogIo): { stop: () => void } {
  const now = io.now ?? (() => ({ wall: Date.now(), mono: performance.now() }));
  let file = '';
  let fence: Fence | null = null;
  let orphaned = false;
  const protect = new Set<number>([process.pid]);
  const say = (message: FromWatchdog) => {
    try {
      io.output(message);
    } catch {
      // The app's end of the pipe is gone.
    }
  };
  const guard = (run: () => void) => {
    try {
      run();
    } catch (err) {
      say({ t: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handle = (m: ToWatchdog): void => {
    if (m.t === 'init') {
      file = m.file;
      for (const pid of m.protect) protect.add(pid);
      fence = new Fence({ ops: io.ops ?? systemProcessOps, now, pauseAfterMs: m.pauseAfterMs, protect: () => protect, changed: (paused) => writePaused(file, paused), unended: (procs) => keepUnended(dirname(file), procs) });
      return;
    }
    if (m.t === 'bye') {
      stop();
      return io.done();
    }
    if (!fence) return;
    if (m.t === 'arm') fence.arm(m.workspaces);
    else if (m.t === 'answered') fence.answered({ wall: m.sentWall, mono: now().mono - Math.max(0, m.ageMs) });
    else if (m.t === 'sleep') fence.sleep();
    else if (m.t === 'resume') fence.resume(m.key, m.epoch);
    else if (m.t === 'release') fence.release(m.key);
    else if (m.t === 'keep') fence.keep(m.key);
    else if (m.t === 'end') fence.end(m.refs);
    say({ t: 'state', paused: fence.pausedEntries });
  };

  const lines = createInterface({ input: io.input });
  lines.on('line', (line) => {
    const message = parseLine<ToWatchdog>(line);
    if (message) guard(() => handle(message));
  });
  lines.on('close', () => {
    orphaned = true;
  });

  const timer = setInterval(
    () =>
      guard(() => {
        fence?.tick();
        if (fence) say({ t: 'state', paused: fence.pausedEntries });
        if (orphaned && (!fence || fence.idle)) {
          stop();
          io.done();
        }
      }),
    io.tickMs ?? 1000,
  );
  const stop = () => {
    clearInterval(timer);
    lines.close();
  };
  return { stop };
}
