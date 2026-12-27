import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { applyNodeLaunch, resolveNodeLaunch } from '../../agents/node-launch.js';
import { packagedCursorRuntimeDir } from '../../agents/packaged-runtime.js';
import type { Paused } from './fence.js';
import { parseLine, type FromWatchdog, type ToWatchdog } from './watchdog-wire.js';

/**
 * The app's end of the watchdog. It is detached, so a crash of the app (or a
 * kill of its process group) leaves it counting.
 */

export type Watchdog = {
  pid: number | null;
  /** False once it has exited, or gone quiet: the app then ends its turns itself. */
  alive(): boolean;
  send(message: ToWatchdog): void;
  /** What it last said is paused. */
  paused(): Record<string, Paused>;
  /** Ticks of the app since it last spoke. The app's own ticks, so a sleep does not count. */
  tick(): void;
  /** Ask it to leave once it has done what it was sent; resolves when it has. */
  bye(): Promise<void>;
  stop(): void;
};

export type WatchdogEvents = {
  state: (paused: Record<string, Paused>) => void;
  /** It exited without being asked to. */
  died: () => void;
};

const BYE_MS = 5000;

/** Quiet for this many of the app's one-second ticks is dead. */
const QUIET_TICKS = 30;

function here(): string {
  // Electron main is CJS, where `import.meta.url` is missing.
  // eslint-disable-next-line camelcase
  const cjs = typeof __dirname !== 'undefined' ? __dirname : '';
  if (cjs) return cjs;
  return dirname(fileURLToPath(import.meta.url));
}

export function watchdogRunnerPath(root = here()): string {
  const packaged = packagedCursorRuntimeDir();
  const rel = join('cloud', 'lead', 'watchdog-runner.js');
  const candidates = [
    ...(packaged ? [join(packaged, 'core-dist', rel)] : []),
    join(root, rel),
    join(root, 'dist', rel),
    join(root, 'watchdog-runner.js'),
    join(root, 'watchdog-runner.ts'),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

/** `loader` runs a `.ts` runner from source; a test names it by path. */
export async function startWatchdog(events: WatchdogEvents, runner = watchdogRunnerPath(), loader = 'tsx'): Promise<Watchdog> {
  const launch = applyNodeLaunch(await resolveNodeLaunch(runner), runner.endsWith('.ts') ? ['--import', loader, runner] : [runner]);
  const child: ChildProcess = spawn(launch.file, launch.args, {
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, ...launch.env },
  });
  let paused: Record<string, Paused> = {};
  let quiet = 0;
  let ended = false;
  let stopping = false;
  const died = () => {
    if (ended) return;
    ended = true;
    if (!stopping) events.died();
  };
  child.on('error', died);
  child.on('exit', died);
  child.stdin?.on('error', () => {});
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const message = parseLine<FromWatchdog>(line);
    if (message?.t !== 'state') return;
    quiet = 0;
    paused = message.paused;
    events.state(paused);
  });
  child.unref();
  return {
    pid: child.pid ?? null,
    alive: () => !ended && quiet < QUIET_TICKS,
    send: (message) => {
      if (!ended) child.stdin?.write(`${JSON.stringify(message)}\n`);
    },
    paused: () => paused,
    tick: () => {
      quiet += 1;
    },
    bye: async () => {
      if (ended) return;
      stopping = true;
      const left = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.stdin?.write(`${JSON.stringify({ t: 'bye' } satisfies ToWatchdog)}\n`);
      const late = setTimeout(() => child.kill('SIGKILL'), BYE_MS);
      await left;
      clearTimeout(late);
      ended = true;
    },
    stop: () => {
      stopping = true;
      child.kill('SIGKILL');
      ended = true;
    },
  };
}
