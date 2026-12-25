import { spawn } from 'node:child_process';

/**
 * Runs as uid `agent`, started by the workspace host through one fixed sudo
 * rule (docs/system/self-hosted-cloud.md §2.4, §6.3). It reads its job from
 * the first line of stdin, so no launch env value is ever on a command line
 * (`/proc/<pid>/cmdline`):
 * - `{argv, env, cwd, stdin?, duplex?}`: start the harness with exactly that env
 *   (and that text on its stdin), and pass SIGTERM and SIGINT to its process group.
 *   With `duplex`, what follows the first line is passed on to its stdin as it
 *   arrives (Claude's permission answers, §26.1).
 *   A harness that ignores SIGTERM is killed five seconds later, as on the Mac;
 * - `{killAll: true}`: end every process of uid `agent` (revoke, Lock).
 * It imports nothing but Node, so every launch starts fast.
 */
const { job, rest } = await new Promise<{ job: string; rest: Buffer }>((resolve) => {
  const chunks: Buffer[] = [];
  const done = (tail: Buffer) => {
    process.stdin.off('data', onData);
    process.stdin.pause();
    resolve({ job: Buffer.concat(chunks).toString('utf8'), rest: tail });
  };
  const onData = (chunk: Buffer) => {
    const at = chunk.indexOf(10);
    chunks.push(at < 0 ? chunk : chunk.subarray(0, at));
    if (at >= 0) done(chunk.subarray(at + 1));
  };
  process.stdin.on('data', onData);
  process.stdin.once('end', () => done(Buffer.alloc(0)));
});
const spec = JSON.parse(job || '{}') as { argv?: string[]; env?: Record<string, string>; cwd?: string; stdin?: string; duplex?: boolean; killAll?: boolean };
if (spec.killAll) {
  try {
    process.kill(-1, 'SIGKILL'); // every process this uid may signal, except this one
  } catch {
    // nothing else running
  }
  process.exit(0);
}
if (!spec.argv?.length) process.exit(2);
const piped = spec.stdin != null || spec.duplex === true;
const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env ?? {}, stdio: [piped ? 'pipe' : 'ignore', 'inherit', 'inherit'], detached: true });
if (piped) {
  child.stdin!.on('error', () => {});
  if (spec.duplex) {
    child.stdin!.write(spec.stdin ?? '');
    child.stdin!.write(rest);
    process.stdin.pipe(child.stdin!);
  } else child.stdin!.end(spec.stdin);
}
const signalGroup = (sig: NodeJS.Signals) => {
  try {
    if (child.pid) process.kill(-child.pid, sig);
  } catch {
    // gone
  }
};
process.on('SIGTERM', () => {
  signalGroup('SIGTERM');
  setTimeout(() => signalGroup('SIGKILL'), 5_000).unref();
});
process.on('SIGINT', () => signalGroup('SIGINT'));
child.on('error', () => process.exit(127));
child.on('exit', (code, signal) => process.exit(signal ? 143 : (code ?? 1)));
