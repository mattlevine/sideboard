import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { AgentProcess } from './agent-spawner.js';
import { continuedProcess, laterToolIds } from './continued-process.js';

function stand(line: string) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const killed: string[] = [];
  let end!: (code: number | null) => void;
  const exit = new Promise<number | null>((resolve) => (end = resolve));
  const proc: AgentProcess = { stdout, stderr, exit, kill: (signal = 'SIGTERM') => void killed.push(signal) };
  return {
    proc,
    killed,
    finish: (code: number | null) => {
      stdout.end(`${line}\n`);
      stderr.end();
      end(code);
    },
  };
}

const read = (stream: AgentProcess['stdout']) => {
  let text = '';
  stream.on('data', (c) => (text += String(c)));
  return () => text;
};

describe('continuedProcess (F2: one turn over two Codex processes)', () => {
  it('gives the second process’s output after the first’s, and exits with its code', async () => {
    const [a, b] = [stand('plan'), stand('built')];
    const both = continuedProcess(a.proc, async () => (queueMicrotask(() => b.finish(3)), b.proc), 100);
    const out = read(both.stdout);
    a.finish(0);
    expect(await both.exit).toBe(3);
    expect(out()).toBe('plan\nbuilt\n');
  });

  it('starts nothing after a failed or stopped first process', async () => {
    for (const stop of [false, true]) {
      const a = stand('plan');
      let asked = false;
      const both = continuedProcess(a.proc, async () => ((asked = true), null), 100);
      read(both.stdout);
      if (stop) both.kill();
      a.finish(stop ? 0 : 1);
      await both.exit;
      expect(asked).toBe(false);
    }
  });

  it('stops a second process that Stop overtook while it was starting', async () => {
    const [a, b] = [stand('plan'), stand('built')];
    const both = continuedProcess(a.proc, async () => {
      both.kill('SIGTERM');
      queueMicrotask(() => b.finish(null));
      return b.proc;
    }, 100);
    read(both.stdout);
    a.finish(0);
    expect(await both.exit).toBeNull();
    expect(b.killed).toEqual(['SIGTERM']);
  });

  it('keeps the second process’s tool calls apart from the first’s', () => {
    expect(laterToolIds({ type: 'tool_use', id: 'item_0', name: 'Bash' })).toMatchObject({ id: 'later-item_0' });
    expect(laterToolIds({ type: 'tool_result', id: 'item_0' })).toMatchObject({ id: 'later-item_0' });
    expect(laterToolIds({ type: 'session_id', data: 's' })).toEqual({ type: 'session_id', data: 's' });
  });
});
