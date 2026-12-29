/**
 * A firing can outlast one exec (the platform kills a command after 10 minutes
 * at most, and refuses a longer `timeout_ms`). So root starts the runner
 * detached, its output in a memory folder, and the host asks for it with short
 * execs while its keep-awake lease holds the Sprite
 * (docs/system/cloud-automations-sandbox.md).
 */
import { posix } from 'node:path';
import { SANDBOX } from '../automation/sandbox.js';
import type { SpritesApi } from '../sprites/sprites-api.js';

const SHORT_EXEC_MS = 60_000;
/** Past the machine's own limit, before the host gives up on it. */
const GRACE_MS = 60_000;

export const STARTED = 'SIDEBOARD-AUTOMATION-STARTED';
export const RUNNING = 'SIDEBOARD-AUTOMATION-RUNNING';
export const GONE = 'SIDEBOARD-AUTOMATION-GONE';
export const DONE = 'SIDEBOARD-AUTOMATION-DONE';

/** `$1` the request file, `$2` the run's time limit in seconds. */
export const START_SCRIPT = `set -eu
d=${SANDBOX.exec}
r="$(basename "$1" .json)"
mkdir -p "$d"
mountpoint -q "$d" || mount -t tmpfs -o size=64m,mode=0700,nosuid,nodev tmpfs "$d"
rm -f "$d"/*
: > "$d/$r.out"
setsid sh -c 'timeout -s KILL "$3" ${SANDBOX.node} --no-warnings ${SANDBOX.app} "$2" > "$1.out" 2>&1; echo $? > "$1.tmp"; mv "$1.tmp" "$1.done"' run "$d/$r" "$1" "$2" </dev/null >/dev/null 2>&1 &
echo ${STARTED}
`;

/** `$1` the run. The output once it is done, or whether it still can be. */
export const POLL_SCRIPT = `d=${SANDBOX.exec}
if [ -f "$d/$1.done" ]; then cat "$d/$1.out"; printf '\\n${DONE} %s\\n' "$(cat "$d/$1.done")"
elif [ -f "$d/$1.out" ]; then echo ${RUNNING}
else echo ${GONE}; fi
`;

export type DetachedRun = {
  /** The request file, already written. */
  request: string;
  /** The machine ends the run after this long. */
  limitMs: number;
  /** The longest wait between two looks. */
  pollMs: number;
  now: () => number;
  /** Throws when the run must not go on. Asked before every exec: one would wake a stopped Sprite. */
  check: () => void;
};

/** The runner's output, once it has ended. */
export async function runDetached(api: SpritesApi, name: string, o: DetachedRun): Promise<string> {
  const run = posix.basename(o.request, '.json');
  const root = { user: 'root', timeoutMs: SHORT_EXEC_MS };
  o.check();
  const began = o.now();
  const deadline = began + o.limitMs + GRACE_MS;
  const started = await api.exec(name, ['sh', '-c', START_SCRIPT, 'sideboard-automation', o.request, String(Math.ceil(o.limitMs / 1000))], root);
  if (started.exitCode !== 0 || !started.stdout.includes(STARTED)) throw new Error(`the run did not start: ${(started.stderr || started.stdout).slice(-200)}`);
  let wait = Math.min(1000, o.pollMs);
  for (;;) {
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(wait * 2, o.pollMs);
    o.check();
    let out: string;
    try {
      out = (await api.exec(name, ['sh', '-c', POLL_SCRIPT, 'sideboard-automation', run], root)).stdout;
    } catch (err) {
      // Lost answers do not lose a run that is still going, or has a result waiting: asked again until the deadline.
      if (o.now() > deadline) throw err;
      continue;
    }
    const done = new RegExp(`\\n${DONE} (\\d+)\\n$`).exec(out);
    if (done) {
      // Killed: by `timeout -s KILL` at the limit, or before it by something else, which is memory as a rule.
      if (done[1] === '137') {
        if (o.now() - began < o.limitMs - 5_000) throw new Error('the run was killed before its time was up, likely out of memory');
        break;
      }
      return out;
    }
    if (out.trim() === GONE) throw new Error('the machine restarted during the run');
    if (o.now() > deadline) break;
  }
  throw new Error('the run did not finish in time');
}
