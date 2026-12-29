import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fencePath, leadDir, leadHold, pausedPath, writeFence } from './fence-file.js';
import { Fence } from './fence.js';
import { leadViews, LeadNotes } from './lead-views.js';
import { systemProcessOps, type Proc, type ProcessOps, type ProcRef } from './process-tree.js';
import { endPaused } from './recover.js';
import { readPaused } from './watchdog.js';

/** Stopped processes, of which `refusing` refuse every signal (another user's: EPERM). */
function procs(pids: number[], refusing: Set<number>) {
  const table = new Map<number, Proc>(pids.map((pid) => [pid, { pid, ppid: 1, pgid: pid, stat: 'T', started: `t${pid}` }]));
  const ops: ProcessOps = {
    list: () => [...table.values()].map((p) => ({ ...p })),
    signal: (pid, signal) => {
      if (refusing.has(pid)) return false;
      if (signal === 'SIGKILL') table.delete(pid);
      return true;
    },
    command: () => '',
  };
  return { ops, alive: () => [...table.keys()] };
}

const ref = (pid: number): ProcRef => ({ pid, started: `t${pid}` });
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lead() {
  const dir = mkdtempSync(join(tmpdir(), 'unended-'));
  dirs.push(dir);
  mkdirSync(leadDir(dir), { recursive: true });
  const unended = () => {
    const at = join(leadDir(dir), 'unended');
    return existsSync(at) ? readdirSync(at).map((name) => readFileSync(join(at, name), 'utf8')) : [];
  };
  const record = (pids: number[]) => writeFileSync(pausedPath(dir), JSON.stringify({ v: 1, paused: { '/w': { procs: pids.map(ref) } } }));
  const armed = () => writeFence({ v: 1, app: null, watchdog: null, answeredAt: null, workspaces: { '/w': { id: 'w', state: 'armed', epoch: 1, path: '/w', roots: [] } } }, dir);
  return { dir, unended, record, armed };
}

describe('F11: records of what is left to end', () => {
  it('keeps the record of a process that refused the signal until it is ended, out of the next watchdog’s way', () => {
    const t = lead();
    const refusing = new Set([11]);
    const p = procs([10, 11], refusing);
    t.record([10, 11]);
    endPaused(p.ops, t.dir);
    expect(p.alive()).toEqual([11]);
    expect(existsSync(pausedPath(t.dir))).toBe(false);
    expect(t.unended()).toHaveLength(1);
    expect(t.unended()[0]).toContain('"pid":11');
    expect(t.unended()[0]).not.toContain('"pid":10');

    // The next watchdog writes its own record, and it is ended the next time round.
    t.record([]);
    refusing.clear();
    endPaused(p.ops, t.dir);
    expect(p.alive()).toEqual([]);
    expect(t.unended()).toEqual([]);
  });

  it('keeps a root that was never in the record', () => {
    const t = lead();
    const p = procs([10], new Set([10]));
    endPaused(p.ops, t.dir, [ref(10)]);
    expect(t.unended()[0]).toContain('"pid":10');
  });

  it('keeps everything when the processes cannot be listed', () => {
    const t = lead();
    t.record([10]);
    const ops: ProcessOps = { list: () => { throw new Error('ps failed'); }, signal: () => true, command: () => '' };
    expect(() => endPaused(ops, t.dir)).toThrow('ps failed');
    expect(t.unended()).toHaveLength(1);
  });

  it('tells a record that cannot be read from one that is not there', () => {
    const t = lead();
    expect(readPaused(pausedPath(t.dir))).toEqual({});
    t.armed();
    expect(leadHold('/w', t.dir)).toBeNull();
    writeFileSync(pausedPath(t.dir), '{"v":1,"pau');
    expect(readPaused(pausedPath(t.dir))).toBeNull();
    expect(leadHold('/w', t.dir)).toBe('paused');
    expect(leadViews(t.dir, 1000, new LeadNotes(() => 0))).toMatchObject([{ path: '/w', state: 'paused' }]);
    expect(existsSync(fencePath(t.dir))).toBe(true);

    endPaused(procs([], new Set()).ops, t.dir);
    expect(t.unended()).toEqual(['{"v":1,"pau']);
    expect(leadHold('/w', t.dir)).toBeNull();
  });

  it('records what the watchdog itself could not end', () => {
    const left: ProcRef[][] = [];
    const p = procs([10, 11], new Set([11]));
    const fence = new Fence({ ops: p.ops, now: () => ({ wall: 0, mono: 0 }), pauseAfterMs: 1000, protect: () => new Set(), changed: () => undefined, unended: (refs) => void left.push(refs) });
    fence.end([ref(10), ref(11)]);
    expect(left).toEqual([[ref(11)]]);
  });

  it.each([['ESRCH', true], ['EPERM', false]])('reads %s from a signal as the process being gone or not', (code, gone) => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error(code), { code });
    });
    expect(systemProcessOps.signal(4242, 'SIGKILL')).toBe(gone);
  });
});
