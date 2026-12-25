import { PassThrough, type Readable } from 'node:stream';
import type { AgentEvent } from '../../types/thread.js';
import type { AgentProcess } from './agent-spawner.js';

/**
 * One turn over two processes (docs/system/self-hosted-cloud.md §26.1, F2).
 * Codex fixes its sandbox when it starts, so a plan approved by a read-only
 * process is carried out by a second one that resumes the same session. Their
 * output is one stream, so the turn, its reply and Stop stay one.
 */
export function continuedProcess(first: AgentProcess, next: () => Promise<AgentProcess | null>, drainMs: number): AgentProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let current = first;
  let killed: NodeJS.Signals | null = null;

  const into = (from: Readable, to: PassThrough) =>
    new Promise<void>((resolve) => {
      from.once('end', resolve).once('close', resolve).once('error', () => resolve());
      from.pipe(to, { end: false });
    });
  const forward = async (proc: AgentProcess) => {
    const closed = Promise.all([into(proc.stdout, stdout), into(proc.stderr, stderr)]);
    const code = await proc.exit;
    // A child it left behind may hold its pipes open.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, drainMs)))]);
    clearTimeout(timer);
    proc.stdout.unpipe(stdout);
    proc.stderr.unpipe(stderr);
    return code;
  };
  const run = async () => {
    const code = await forward(first);
    if (code !== 0 || killed) return code;
    try {
      const second = await next();
      if (!second) return code;
      current = second;
      // Stop arrived while it was being started.
      if (killed) second.kill(killed);
      return await forward(second);
    } catch (err) {
      stderr.write(`Could not carry out the plan: ${(err as Error).message}\n`);
      return 1;
    }
  };
  const exit = run().finally(() => {
    stdout.end();
    stderr.end();
  });
  return {
    stdout,
    stderr,
    exit,
    kill: (signal = 'SIGTERM') => {
      killed = signal;
      current.kill(signal);
    },
  };
}

/** The second process numbers its tool calls from the start again: keep them apart from the first's. */
export function laterToolIds(event: AgentEvent): AgentEvent {
  if (event.type !== 'tool_use' && event.type !== 'tool_result' && event.type !== 'stdout' && event.type !== 'thinking') return event;
  const later = (id: string) => `later-${id}`;
  return {
    ...event,
    ...('id' in event ? { id: later(event.id) } : {}),
    ...(event.parentId ? { parentId: later(event.parentId) } : {}),
  };
}
