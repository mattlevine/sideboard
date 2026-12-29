/**
 * What the cloud host and an automation's machine agree on
 * (docs/system/cloud-automations-sandbox.md): the gate, the limits, the paths
 * inside the machine, and which bundles may be laid out there.
 */
import { posix } from 'node:path';
import { AUTOMATIONS_FEATURE, type AutomationBundle, type AutomationRunResult } from './types.js';

/** Nothing of automations runs, and `deploy` builds nothing for them, unless the host lists this (host-options.ts). */
export function automationsListed(lists: readonly string[] | null | undefined): boolean {
  return lists?.includes(AUTOMATIONS_FEATURE) === true;
}

/** Per attempt, at most (the design's limit for a cloud automation). */
export const MAX_TIMEOUT_MINUTES = 10;
/** All of one run's state files together. */
export const STATE_LIMIT_BYTES = 5 * 1024 * 1024;
export const SOURCE_LIMIT_BYTES = 5 * 1024 * 1024;
export const MAX_FILES = 64;
/** Output kept per attempt; past it the middle is cut. */
export const ATTEMPT_OUTPUT_BYTES = 256 * 1024;
export const MAX_NOTIFICATIONS = 20;
export const NOTIFICATION_BYTES = 4 * 1024;

/** Inside the machine. `work` is a fresh tmpfs for every run. */
export const SANDBOX = {
  app: '/app/dist/automation-run.js',
  node: '/usr/local/bin/node',
  work: '/run/sideboard-automation',
  /** Root's alone: a detached run's output, which the host asks for (host/automation-exec.ts). */
  exec: '/run/sideboard-automation-exec',
  /** The run user's passwd home: a link to the Mac's home folder, made each run. */
  homeLink: '/run/sideboard-automation/home',
  notifications: '/run/sideboard-automation/notifications',
  lib: '/usr/local/lib/sideboard-automation',
  user: 'sideboard-run',
  uid: 10020,
  gid: 10020,
} as const;

/** The line of the machine's output that carries the result. */
export const RESULT_MARKER = 'SIDEBOARD-AUTOMATION-RESULT ';

/**
 * Stands in for macOS's `osascript`: a script that raises a notification after
 * saving what it has seen would otherwise crash, and never report it again.
 */
export const OSASCRIPT_STAND_IN = `#!/bin/sh
f="\${SIDEBOARD_NOTIFY_FILE:-${SANDBOX.notifications}}"
line=$({ printf '%s ' "$@"; if [ ! -t 0 ]; then head -c ${NOTIFICATION_BYTES}; fi; } | head -c ${NOTIFICATION_BYTES} | base64 | tr -d '\\n')
printf '%s\\n' "$line" >> "$f"
`;

/** Where the machine's vendor proxy sends requests: the cloud host's router, over the stack's automation grant. */
export type SandboxLink = { host: string; port: number; pin: string };

/** Where root keeps the run's key and machine token, between the host's pin and the run that reads them once. */
export const PIN_DIR = '/dev/shm/sideboard-automation-pin';

/** What the host writes into the machine: the bundle, the run's placeholders and CA variables, and for keys the link. */
export type SandboxRequest = { bundle: AutomationBundle; env: Record<string, string>; link?: SandboxLink };
export type SandboxResponse = { ok: true; result: AutomationRunResult } | { ok: false; error: string };

/** Folders the machine needs for itself: no home folder may be, or be under, one of these. */
const SYSTEM_DIRS = new Set(['app', 'bin', 'boot', 'dev', 'etc', 'lib', 'lib32', 'lib64', 'proc', 'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var', 'opt', 'work', 'data', '.sprite', '.fly']);

export function isPlainAbsolutePath(path: string): boolean {
  return typeof path === 'string' && path.startsWith('/') && path.length <= 1024 && !path.includes('\0') && !path.includes('\n') && posix.normalize(path) === path && (path === '/' || !path.endsWith('/'));
}

export function checkHome(home: string): void {
  const first = home.split('/')[1] ?? '';
  if (!isPlainAbsolutePath(home) || home === '/' || SYSTEM_DIRS.has(first.toLowerCase())) throw new Error(`The home folder ${JSON.stringify(home)} cannot be made in the cloud.`);
}

const under = (home: string, path: string) => path.startsWith(`${home}/`);

/**
 * A state file is data: what a run writes there goes back to the Mac, so none
 * may be anything that runs. The Mac refuses these when files are named; the
 * machine does not take its word.
 */
const CODE_EXTENSIONS = new Set(
  (
    'app applescript awk bash bat bin c cc cjs class clj cmd command cpp csh cts dll dylib egg elf erl ex exe exs ' +
    'fish go h jar java js jsx kt kts ksh lua m mjs mk mm mts nix node php pl plist pm ps1 psm1 pth py pyc pyd pyo pyw pyz r rb ' +
    'rs scala scpt sed sh so swift tcl tool ts tsx vbs wasm whl workflow zip zsh'
  ).split(' '),
);
const CODE_NAMES = new Set(
  (
    'makefile dockerfile rakefile gemfile justfile package.json .gitconfig .envrc .zshrc .zshenv .zprofile .zlogin .zlogout ' +
    '.bashrc .bash_profile .bash_login .bash_logout .profile .kshrc .cshrc .tcshrc .login'
  ).split(' '),
);

/** Why this cannot be a state file; null when it can hold data only. */
export function stateFileProblem(path: string, bytes?: Buffer): string | null {
  const name = posix.basename(path).toLowerCase();
  if (CODE_EXTENSIONS.has(posix.extname(name).slice(1)) || CODE_NAMES.has(name)) return `A state file holds data only, not code: ${path}`;
  if (bytes?.subarray(0, 2).toString() === '#!') return `A state file cannot be a script: ${path}`;
  return null;
}

/**
 * Refused before anything is written: every file named by the grant, under the
 * Mac's home folder, every source file present, no name twice, within the size
 * caps. The Mac checks the same when it names files; this is the machine's own.
 */
export function checkBundle(bundle: AutomationBundle, opts: { home?: (home: string) => void } = {}): void {
  const g = bundle?.grant;
  if (!g || !Array.isArray(bundle.files) || !Array.isArray(g.sourceFiles) || !Array.isArray(g.stateFiles)) throw new Error('not an automation bundle');
  (opts.home ?? checkHome)(g.home);
  if (!isPlainAbsolutePath(g.cwd) || (g.cwd !== g.home && !under(g.home, g.cwd))) throw new Error('The folder the command runs in must be in the home folder.');
  if (typeof g.command !== 'string' || !g.command.trim()) throw new Error('A command is required.');
  if (!Number.isFinite(g.timeoutMinutes) || g.timeoutMinutes <= 0 || g.timeoutMinutes > MAX_TIMEOUT_MINUTES) throw new Error(`A cloud attempt's time limit is at most ${MAX_TIMEOUT_MINUTES} minutes.`);
  const named = [...g.sourceFiles, ...g.stateFiles];
  if (named.length > MAX_FILES || bundle.files.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} files.`);
  for (const p of named) if (!isPlainAbsolutePath(p) || !under(g.home, p)) throw new Error(`${JSON.stringify(p)} is not a file in the home folder.`);
  if (new Set(named).size !== named.length) throw new Error('A file is named twice.');
  const code = g.stateFiles.map((p) => stateFileProblem(p)).find(Boolean);
  if (code) throw new Error(code);
  const clash = named.find((p) => named.some((other) => under(p, other)) || p === g.cwd || under(p, g.cwd));
  if (clash) throw new Error(`${clash} is named both as a file and as a folder.`);
  const seen = new Set<string>();
  const bytes = { source: 0, state: 0 };
  for (const f of bundle.files) {
    const list = f.role === 'source' ? g.sourceFiles : f.role === 'state' ? g.stateFiles : [];
    if (!list.includes(f.path) || seen.has(f.path)) throw new Error(`${JSON.stringify(f.path)} is not a file this automation names.`);
    seen.add(f.path);
    // A time before 1970 is allowed: refusing one a script set would stop the automation for good.
    if (typeof f.bytes !== 'string' || !/^[A-Za-z0-9_-]*$/.test(f.bytes) || !Number.isFinite(f.mtimeMs)) throw new Error(`${f.path} is malformed.`);
    const script = f.role === 'state' ? stateFileProblem(f.path, Buffer.from(f.bytes, 'base64url')) : null;
    if (script) throw new Error(script);
    bytes[f.role] += Buffer.byteLength(f.bytes, 'base64url');
  }
  const missing = g.sourceFiles.find((p) => !seen.has(p));
  if (missing) throw new Error(`The source file ${missing} is not in the bundle.`);
  if (bytes.source > SOURCE_LIMIT_BYTES) throw new Error('The source files are over 5 MB together.');
  if (bytes.state > STATE_LIMIT_BYTES) throw new Error('The state files are over 5 MB together.');
}

/**
 * The caller learns what the host refused during a run only after it: a run
 * with any refused request does not count and keeps no state.
 */
export function withRefusals(result: AutomationRunResult, refused: readonly string[]): AutomationRunResult {
  if (refused.length === 0) return result;
  return { ...result, refused: [...result.refused, ...refused], counted: false, state: null };
}
