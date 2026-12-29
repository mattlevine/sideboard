import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { until } from '../testing/cloud-stack.js';
import { kill, pause, resume, systemProcessOps, treeOf } from './process-tree.js';
import { startWatchdog, watchdogRunnerPath } from './watchdog-client.js';
import { readPaused } from './watchdog.js';

/** Real processes: the pause reaches commands in process groups of their own, and outlives the app. */

const roots: number[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const pid of roots.splice(0)) kill(systemProcessOps, [{ pid, started: null }]);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A turn as the harnesses run it: a group leader whose commands each get a group of their own. */
async function startTurn(): Promise<number> {
  // `set -m` gives each job its own process group.
  const child = spawn('bash', ['-c', 'set -m; sleep 60 & (sleep 61 & wait) & wait'], { detached: true, stdio: 'ignore' });
  child.unref();
  roots.push(child.pid!);
  await until(() => members(child.pid!).length >= 4, 5000, 'the turn’s commands');
  return child.pid!;
}

const members = (pid: number) => treeOf(systemProcessOps.list(), [{ pid, started: null }]);
const allStopped = (pid: number) => members(pid).length >= 4 && members(pid).every((p) => p.stat.startsWith('T'));
const noneStopped = (pid: number) => members(pid).every((p) => !p.stat.startsWith('T'));

describe('F11: the process tree of a turn', () => {
  it('is paused whole, resumed, and ended', async () => {
    const turn = await startTurn();
    expect(new Set(members(turn).map((p) => p.pgid)).size).toBeGreaterThan(1);
    const stopped = pause(systemProcessOps, [{ pid: turn, started: null }]);
    expect(allStopped(turn)).toBe(true);
    resume(systemProcessOps, stopped);
    await until(() => noneStopped(turn), 5000, 'resumed');
    kill(systemProcessOps, [{ pid: turn, started: null }]);
    await until(() => members(turn).length === 0, 5000, 'ended');
  });
});

describe('F11: the watchdog', () => {
  const paths = () => {
    const dir = mkdtempSync(join(tmpdir(), 'lead-watchdog-'));
    dirs.push(dir);
    return { dir, file: join(dir, 'paused.json') };
  };
  const source = () => watchdogRunnerPath(dirname(fileURLToPath(import.meta.url)));
  const tsx = () => pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

  it('pauses on its own when no beat is answered, and resumes on a fresh one', async () => {
    const turn = await startTurn();
    const { dir, file } = paths();
    let said: Record<string, unknown> = {};
    const dog = await startWatchdog({ state: (p) => (said = p), died: () => {} }, source(), tsx());
    dog.send({ t: 'init', protect: [process.pid], pauseAfterMs: 1500, file });
    dog.send({ t: 'arm', workspaces: [{ key: dir, epoch: 3, path: dir, roots: [{ pid: turn, started: null }] }] });
    await until(() => allStopped(turn), 15_000, 'paused');
    await until(() => Boolean(said[dir]), 5000, 'the app is told');
    expect(readPaused(file)![dir]).toMatchObject({ epoch: 3, why: 'silent' });
    dog.send({ t: 'answered', sentWall: Date.now(), ageMs: 0 });
    dog.send({ t: 'resume', key: dir, epoch: 3 });
    await until(() => noneStopped(turn) && !existsSync(file), 5000, 'resumed');
    await dog.bye();
  }, 30_000);

  it('goes on counting after the app is gone, pauses, records it and leaves', async () => {
    const turn = await startTurn();
    const { dir, file } = paths();
    const runner = source();
    const child = spawn(process.execPath, ['--import', tsx(), runner], { stdio: ['pipe', 'pipe', 'ignore'] });
    let exited = false;
    child.on('exit', () => (exited = true));
    child.stdin!.write(`${JSON.stringify({ t: 'init', protect: [process.pid], pauseAfterMs: 1500, file })}\n`);
    child.stdin!.write(`${JSON.stringify({ t: 'arm', workspaces: [{ key: dir, epoch: 1, path: dir, roots: [{ pid: turn, started: null }] }] })}\n`);
    child.stdin!.end();
    child.stdout!.destroy();
    await until(() => exited, 20_000, 'the orphaned watchdog leaves');
    expect(allStopped(turn)).toBe(true);
    expect(readPaused(file)![dir]?.procs.length).toBeGreaterThanOrEqual(4);
  }, 30_000);
});
