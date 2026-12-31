/**
 * A stand-in machine for root's work on a run folder: every path under one
 * temporary folder, a bind mount as a link, one user for all. The real mounts,
 * users and tracer are checked in cloud/e2e/run-folder-e2e.test.ts.
 */
import { mkdirSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunUses } from '../automation/run-uses.js';
import type { AutomationFile } from '../automation/types.js';
import type { RunSys } from '../workspace/run-folder-sys.js';
import type { RunBundle } from '../workspace/run-folder-wire.js';

export const RIG_HOME = '/Users/alex';
export const RIG_PROJECT = `${RIG_HOME}/code/widgets`;

export function rigSys(root: string): RunSys & { owners: Map<string, number> } {
  const mounted = new Set<string>();
  const owners = new Map<string, number>();
  const me = { uid: process.getuid!(), gid: process.getgid!() };
  const dir = join(root, 'run');
  for (const d of [join(root, 'checkout'), join(root, 'home')]) mkdirSync(d, { recursive: true });
  return {
    owners,
    root,
    dir,
    checkout: join(root, 'checkout'),
    workHome: join(root, 'home'),
    agent: me,
    runner: me,
    shared: [],
    mount: (from, to) => {
      rmdirSync(to);
      symlinkSync(from, to);
      mounted.add(to);
    },
    unmount: (to) => {
      unlinkSync(to);
      mkdirSync(to);
      mounted.delete(to);
    },
    mounts: () => [...mounted],
    chown: (path, uid) => void owners.set(path, uid),
    endProcesses: () => {},
    removeAs: (_user, path) => rmSync(path, { recursive: true, force: true }),
    trust: () => {},
    checkTrace: () => {},
    tracer: () => [],
    commandPrefix: (trace) => (writeFileSync(trace, ''), ''),
  };
}

export const rigFile = (path: string, text: string, role: AutomationFile['role'] = 'source', mtimeMs = 1_700_000_000_000): AutomationFile => ({ path, role, mtimeMs, bytes: Buffer.from(text).toString('base64url') });

export const rigUses = (over: Partial<RunUses> = {}): RunUses => ({
  folder: null,
  source: [],
  instructions: [],
  state: [],
  limits: null,
  queries: [],
  projectKeys: [],
  mcp: [],
  tools: [],
  network: { mode: 'open' },
  command: null,
  postsTo: null,
  ...over,
});

export const rigBundle = (files: AutomationFile[], over: Partial<RunUses> = {}, run = 'r1'): RunBundle => ({
  v: 2,
  run,
  home: RIG_HOME,
  uses: rigUses({
    source: files.filter((f) => f.role === 'source').map((f) => f.path),
    state: files.filter((f) => f.role === 'state').map((f) => f.path),
    ...over,
  }),
  files,
});
