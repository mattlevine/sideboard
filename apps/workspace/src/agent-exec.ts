import { spawn } from 'node:child_process';

/**
 * Runs as uid `agent`, started by the workspace host through one fixed sudo
 * rule (docs/system/self-hosted-cloud.md §2.4, §6.3). It reads its job from
 * stdin, so no launch env value is ever on a command line (`/proc/<pid>/cmdline`):
 * - `{argv, env, cwd, stdin?}`: start the harness with exactly that env (and
 *   that text on its stdin), and pass SIGTERM and SIGINT to its process group.
 *   A harness that ignores SIGTERM is killed five seconds later, as on the Mac;
 * - `{killAll: true}`: end every process of uid `agent` (revoke, Lock).
 * It imports nothing but Node, so every launch starts fast.
 */
const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const spec = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { argv?: string[]; env?: Record<string, string>; cwd?: string; stdin?: string; killAll?: boolean };
if (spec.killAll) {
  try {
    process.kill(-1, 'SIGKILL'); // every process this uid may signal, except this one
  } catch {
    // nothing else running
  }
  process.exit(0);
}
if (!spec.argv?.length) process.exit(2);
const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env ?? {}, stdio: [spec.stdin != null ? 'pipe' : 'ignore', 'inherit', 'inherit'], detached: true });
if (spec.stdin != null) {
  child.stdin!.on('error', () => {});
  child.stdin!.end(spec.stdin);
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
