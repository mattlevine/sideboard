/**
 * What root's work on a run folder (run-folder-root.ts) needs of the machine.
 * Every path is fixed here: a job carries the run's data and never a path of
 * the machine's own.
 */
import { execFileSync } from 'node:child_process';
import { lchownSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SANDBOX } from '../automation/sandbox.js';
import { endUserProcesses } from './automation-machine.js';
import type { RunUser } from './automation-files.js';
import { STRACE, traceArgv } from './run-trace.js';
import { WORKSPACE_PATHS } from './wire.js';

export type RunSys = {
  /** Put in front of every Mac path: '' on a machine, a test's folder. */
  root: string;
  /** Root's folder on the volume: the run's home folder, its record and traces. */
  dir: string;
  checkout: string;
  /** The home setup scripts and turns outside a run use. */
  workHome: string;
  agent: RunUser;
  /** Runs the approved command and owns its state. */
  runner: RunUser;
  /** Folders anyone may write to: what an earlier turn left there goes. */
  shared: readonly string[];
  /** `to` shows `from`. The mount is private, so one made under it does not reach `from`. */
  mount(from: string, to: string): void;
  unmount(to: string): void;
  /** Every mount point. */
  mounts(): string[];
  /** No link is followed. */
  chown(path: string, uid: number, gid: number): void;
  endProcesses(uid: number): void;
  /** `rm -rf` with that user's own reach; what it cannot remove stays. */
  removeAs(user: RunUser, path: string): void;
  /** Git reads these although another user owns the folder. */
  trust(dirs: readonly string[]): void;
  /** Throws when the agent's programs cannot be traced here. */
  checkTrace(): void;
  /** In front of an agent's command line: traced into `trace`. */
  tracer(trace: string): string[];
  /** In front of the command: traced into `trace`, as the runner, with no new privileges. */
  commandPrefix(trace: string): string;
};

/** The same folders in the image and in a Sprite (supervisor.ts, sprites-supervisor.ts). */
export const RUN_DIR = `${WORKSPACE_PATHS.work}/.sideboard/run`;
export const RUN_UIDS = { agent: 10002, runner: SANDBOX.uid } as const;

const run = (cmd: string, args: string[]): string => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** `/proc/self/mountinfo` writes a space in a path as `\040`. */
export const mountPoints = (mountinfo: string): string[] =>
  mountinfo
    .split('\n')
    .map((line) => line.split(' ')[4] ?? '')
    .filter(Boolean)
    .map((p) => p.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8))));

const SETPRIV = '/usr/bin/setpriv';
const as = (user: RunUser): string[] => [`--reuid=${user.uid}`, `--regid=${user.gid}`, '--clear-groups', '--no-new-privs', '--'];

/**
 * What removes `path`, run as its owner. A folder the owner left without write
 * permission would keep its files from `rm`. `find` follows no link.
 */
export const removalArgv = (path: string): string[][] => [
  ['/bin/chmod', 'u+rwx', '--', dirname(path)],
  ['/usr/bin/find', path, '-type', 'd', '!', '-perm', '-700', '-exec', '/bin/chmod', 'u+rwx', '{}', ';'],
  ['/bin/rm', '-rf', '--', path],
];

export const realRunSys = (): RunSys => ({
  root: '',
  dir: RUN_DIR,
  checkout: WORKSPACE_PATHS.checkout,
  workHome: `${WORKSPACE_PATHS.work}/home`,
  agent: { uid: RUN_UIDS.agent, gid: RUN_UIDS.agent },
  runner: { uid: RUN_UIDS.runner, gid: RUN_UIDS.runner },
  shared: ['/tmp', '/var/tmp', '/dev/shm', '/run/lock', '/var/spool/cron/crontabs', '/var/spool/cron/atjobs'],
  mount: (from, to) => {
    run('mount', ['--bind', from, to]);
    run('mount', ['--make-private', to]);
  },
  unmount: (to) => void run('umount', ['-l', to]),
  // The bytes of a name with other than ASCII are escaped one by one: read them as UTF-8 again.
  mounts: () => mountPoints(readFileSync('/proc/self/mountinfo', 'latin1')).map((p) => Buffer.from(p, 'latin1').toString('utf8')),
  chown: (path, uid, gid) => lchownSync(path, uid, gid),
  endProcesses: (uid) => endUserProcesses(uid),
  removeAs: (user, path) => {
    for (const argv of removalArgv(path)) {
      try {
        run(SETPRIV, [...as(user), ...argv]);
      } catch {
        // Not theirs to change or remove: nothing of theirs is in it.
      }
    }
  },
  trust: (dirs) => {
    // The system file: the workspace's own git config for GitHub includes it (github-ca.ts).
    const have = (() => {
      try {
        return run('git', ['config', '--system', '--get-all', 'safe.directory']).split('\n');
      } catch {
        return [];
      }
    })();
    for (const dir of dirs) if (!have.includes(dir)) run('git', ['config', '--system', '--add', 'safe.directory', dir]);
  },
  // As the agent, as its turns are traced: root may be able to where it is not.
  checkTrace: () => void run(SETPRIV, [...as({ uid: RUN_UIDS.agent, gid: RUN_UIDS.agent }), ...traceArgv('/dev/null'), '/bin/true']),
  tracer: (trace) => traceArgv(trace),
  commandPrefix: (trace) => {
    writeFileSync(trace, '', { mode: 0o600 });
    return `${STRACE} ${traceArgv(trace).slice(1).join(' ')} /usr/bin/setpriv --reuid=${RUN_UIDS.runner} --regid=${RUN_UIDS.runner} --clear-groups --no-new-privs -- `;
  },
});
