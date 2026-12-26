import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toCodexUnattendedAppsArgs } from '../agents/orch-mcp-isolation.js';
import { parseCodexAuth, type CodexAuth } from './codex-auth.js';
import { isDeviceSignInCode, isDeviceSignInUrl } from './sign-in.js';

/**
 * The unmodified `codex`, run in a home of its own for one sign-in job
 * (docs/system/self-hosted-cloud.md §22.3): refresh, sign-out, and the two
 * sign-ins. Sideboard never calls OpenAI's token endpoint itself. Each home is
 * removed when the job ends; on Linux it is in `/dev/shm`, so the login is in
 * memory there. Nothing Codex prints is logged.
 */

export type CodexCli = {
  /** `codex` on PATH by default. */
  bin?: string;
  /** Added to the job's environment (tests: the stand-in endpoints). */
  env?: Record<string, string>;
  /** Lines added to the home's `config.toml` (tests). */
  config?: string;
};

export type RefreshResult = { kind: 'refreshed'; auth: CodexAuth } | { kind: 'rejected' } | { kind: 'failed' };

/** All a job takes from this process: the cloud host's own environment holds its tokens. */
const INHERITED = ['PATH', 'LANG', 'TMPDIR', 'USER', 'LOGNAME', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];

const homesDir = (): string => (existsSync('/dev/shm') ? '/dev/shm' : tmpdir());
/** The homes this process has open, and what runs in them. */
const open = new Map<string, Set<ChildProcess>>();

/**
 * In a sign-in's home while no one else can hold its login: gone once the login
 * is handed on. A login in a home without it may be the cloud host's, so it is
 * never signed out from here.
 */
export const UNHELD_MARKER = 'unheld';
const savedUnheld = (home: string): boolean => existsSync(join(home, UNHELD_MARKER)) && existsSync(join(home, 'auth.json'));

/**
 * The app is quitting: no job gets to remove its own home, so it happens here,
 * now. A saved login nobody holds stays for the next start to sign out.
 */
export function removeOpenCodexHomes(): void {
  for (const [home, children] of open) {
    for (const child of children) killTree(child);
    if (!savedUnheld(home)) rmSync(home, { recursive: true, force: true });
  }
  open.clear();
}

/**
 * Removes the homes of processes that are gone: one that quit or was killed in
 * the middle of a sign-in left its login there. A login nobody holds is signed
 * out first; the home goes whether or not that reached OpenAI.
 */
export async function sweepCodexHomes(cli: () => CodexCli, dir: string = homesDir()): Promise<void> {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(/^sb-codex-(\d+)-/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
    }
    const home = join(dir, name);
    if (savedUnheld(home)) {
      open.set(home, new Set()); // a quit now ends the sign-out, and keeps the home for next time
      try {
        const codex = cli();
        await signOutAt(codex, home, jobEnv(codex, home), 60_000);
      } catch {
        // Removed all the same.
      }
      open.delete(home);
    }
    rmSync(home, { recursive: true, force: true });
  }
}

function jobEnv(cli: CodexCli, home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home };
  for (const name of INHERITED) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  return Object.assign(env, cli.env, { CODEX_HOME: home });
}

function withHome<T>(cli: CodexCli, auth: CodexAuth | null, job: (home: string, env: Record<string, string>) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(homesDir(), `sb-codex-${process.pid}-`));
  open.set(home, new Set());
  writeFileSync(join(home, 'config.toml'), `cli_auth_credentials_store = "file"\n${cli.config ?? ''}`, { mode: 0o600 });
  if (auth) writeFileSync(join(home, 'auth.json'), JSON.stringify(auth), { mode: 0o600 });
  return job(home, jobEnv(cli, home)).finally(() => {
    open.delete(home);
    rmSync(home, { recursive: true, force: true });
  });
}

/**
 * npm's `codex` is a Node script that runs the real binary: killing only that
 * leaves the binary running, still able to finish a sign-in and write its login.
 * Each job is its own process group, and the group is what gets killed.
 */
function killTree(child: ChildProcess): void {
  try {
    if (child.pid) return void process.kill(-child.pid, 'SIGKILL');
  } catch {
    // No such group: it has ended, or this is Windows.
  }
  child.kill('SIGKILL');
}

function start(cli: CodexCli, args: string[], env: Record<string, string>, home: string): ChildProcess {
  const child = spawn(cli.bin ?? 'codex', args, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  open.get(home)?.add(child);
  return child;
}

/** Resolves with the exit code; null when it could not start, was killed or ran over `timeoutMs`. */
function ended(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => killTree(child), timeoutMs);
    const done = (code: number | null) => {
      clearTimeout(timer);
      resolve(code);
    };
    child.once('error', () => done(null));
    child.once('close', done);
  });
}

const read = (home: string): CodexAuth | null => {
  try {
    return parseCodexAuth(readFileSync(join(home, 'auth.json'), 'utf8'));
  } catch {
    return null;
  }
};

type Answer = { result?: { requiresOpenaiAuth?: unknown; account?: unknown }; error?: unknown };

/**
 * One request to `codex app-server`, which is ended `linger` ms after its answer.
 * The account's apps and installed plugins stay out of this process: it only
 * touches the login. What it printed is searched, never kept or logged.
 */
async function askAppServer(cli: CodexCli, home: string, env: Record<string, string>, request: { method: string; params?: unknown }, timeoutMs: number, linger = 0): Promise<{ answer: Answer | null; printed: string }> {
  const child = start(cli, ['app-server', ...toCodexUnattendedAppsArgs()], env, home);
  child.stdin!.on('error', () => {});
  let printed = '';
  child.stderr!.on('data', (chunk) => (printed = (printed + String(chunk)).slice(-32_000)));
  let buffer = '';
  let answer: Answer | null = null;
  child.stdout!.on('data', (chunk) => {
    buffer += String(chunk);
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message: Answer & { id?: unknown };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== 2) continue;
      answer = message;
      if (linger) setTimeout(() => killTree(child), linger);
      else killTree(child);
    }
  });
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'sideboard', version: '1' } } });
  send({ method: 'initialized' });
  send({ id: 2, ...request });
  await ended(child, timeoutMs);
  return { answer, printed };
}

/**
 * `account/read` with `refreshToken: true`. Success is a new access token in the
 * file, whatever the answer says: Codex saves it before the account lookup that
 * follows, which can fail on its own. `requiresOpenaiAuth` means the login is
 * over; anything else is tried again later.
 */
export function refreshCodexLogin(cli: CodexCli, auth: CodexAuth, timeoutMs = 60_000): Promise<RefreshResult> {
  return withHome(cli, auth, async (home, env) => {
    const { answer } = await askAppServer(cli, home, env, { method: 'account/read', params: { refreshToken: true } }, timeoutMs);
    const now = read(home);
    if (now && now.tokens.access_token !== auth.tokens.access_token) return { kind: 'refreshed', auth: now };
    const over = answer?.result?.requiresOpenaiAuth === true && !answer.result.account;
    return { kind: over ? 'rejected' : 'failed' };
  });
}

/**
 * Ends the login in `home` at OpenAI. `codex logout` says it succeeded even when
 * its revoke request failed, and prints nothing about it; `app-server`'s
 * `account/logout` logs that failure (measured with 0.177.4). False unless it
 * answered, removed the login and logged no failure.
 */
async function signOutAt(cli: CodexCli, home: string, env: Record<string, string>, timeoutMs: number): Promise<boolean> {
  const { answer, printed } = await askAppServer(cli, home, { ...env, RUST_LOG: 'warn' }, { method: 'account/logout' }, timeoutMs, 500);
  return Boolean(answer?.result) && !printed.includes('failed to revoke') && !existsSync(join(home, 'auth.json'));
}

export function logoutCodex(cli: CodexCli, auth: CodexAuth, timeoutMs = 60_000): Promise<boolean> {
  return withHome(cli, auth, (home, env) => signOutAt(cli, home, env, timeoutMs));
}

export type CodexLogin = {
  /** `browser` needs a browser on this computer; `device` prints a code to enter anywhere. */
  mode: 'browser' | 'device';
  onCode?: (url: string, code: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Takes the new login while its home still exists. */
  use: (auth: CodexAuth) => Promise<boolean>;
};

/** `signedOut`: false when a login nobody kept may still be live at OpenAI; absent when none was saved. */
export type CodexLoginResult = { ok: true } | { ok: false; reason: 'not-installed' | 'cancelled' | 'failed'; signedOut?: boolean } | { ok: false; reason: 'not-kept'; signedOut: boolean };

const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * A login made for the cloud, in a home of its own: not this computer's login.
 * When `use` does not keep it, it is signed out again, so no live login is left
 * that nobody holds.
 */
export function loginCodex(cli: CodexCli, login: CodexLogin): Promise<CodexLoginResult> {
  return withHome(cli, null, async (home, env) => {
    if (login.signal?.aborted) return { ok: false, reason: 'cancelled' };
    const marker = join(home, UNHELD_MARKER);
    writeFileSync(marker, '');
    const child = start(cli, login.mode === 'device' ? ['login', '--device-auth'] : ['login'], env, home);
    child.stdin!.end();
    let missing = false;
    child.once('error', (err: NodeJS.ErrnoException) => (missing = err.code === 'ENOENT'));
    let printed = '';
    let told = false;
    const look = (chunk: unknown) => {
      if (told || login.mode !== 'device') return;
      printed = (printed + String(chunk)).slice(-8000).replace(ANSI, '');
      const url = /https:\/\/\S+/.exec(printed)?.[0];
      const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,8}\b/.exec(printed)?.[0];
      if (!isDeviceSignInUrl(url) || !isDeviceSignInCode(code)) return;
      told = true;
      login.onCode?.(url, code);
    };
    child.stdout!.on('data', look);
    child.stderr!.on('data', look);
    const cancel = () => killTree(child);
    login.signal?.addEventListener('abort', cancel);
    const code = await ended(child, login.timeoutMs ?? 15 * 60_000);
    login.signal?.removeEventListener('abort', cancel);
    if (missing) return { ok: false, reason: 'not-installed' };
    const auth = read(home);
    const signOut = () => signOutAt(cli, home, env, 60_000);
    if (login.signal?.aborted || code !== 0 || !auth) {
      const reason = login.signal?.aborted ? 'cancelled' : 'failed';
      // The browser's approval may have saved a login before the kill: nobody will hold it.
      return auth ? { ok: false, reason, signedOut: await signOut() } : { ok: false, reason };
    }
    rmSync(marker, { force: true }); // from here it may be held
    if (await login.use(auth).catch(() => false)) return { ok: true };
    writeFileSync(marker, '');
    return { ok: false, reason: 'not-kept', signedOut: await signOut() };
  });
}
