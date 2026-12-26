import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function withHome<T>(cli: CodexCli, auth: CodexAuth | null, job: (home: string, env: Record<string, string>) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(existsSync('/dev/shm') ? '/dev/shm' : tmpdir(), 'sb-codex-'));
  writeFileSync(join(home, 'config.toml'), `cli_auth_credentials_store = "file"\n${cli.config ?? ''}`, { mode: 0o600 });
  if (auth) writeFileSync(join(home, 'auth.json'), JSON.stringify(auth), { mode: 0o600 });
  const env: Record<string, string> = { HOME: home };
  for (const name of INHERITED) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  Object.assign(env, cli.env, { CODEX_HOME: home });
  return job(home, env).finally(() => rmSync(home, { recursive: true, force: true }));
}

const start = (cli: CodexCli, args: string[], env: Record<string, string>, cwd: string) =>
  spawn(cli.bin ?? 'codex', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });

/** Resolves with the exit code; null when it could not start, was killed or ran over `timeoutMs`. */
function ended(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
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

/**
 * `codex app-server`'s `account/read` with `refreshToken: true`. Success is a
 * new access token in the file, whatever the answer says: Codex saves it before
 * the account lookup that follows, which can fail on its own. `requiresOpenaiAuth`
 * means the login is over; anything else is tried again later.
 */
export function refreshCodexLogin(cli: CodexCli, auth: CodexAuth, timeoutMs = 60_000): Promise<RefreshResult> {
  return withHome(cli, auth, async (home, env) => {
    // The account's apps and installed plugins stay out of this process: it only renews the login.
    const child = start(cli, ['app-server', ...toCodexUnattendedAppsArgs()], env, home);
    child.stdin!.on('error', () => {});
    child.stderr!.resume();
    let buffer = '';
    let over = false;
    child.stdout!.on('data', (chunk) => {
      buffer += String(chunk);
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message: { id?: unknown; result?: { requiresOpenaiAuth?: unknown; account?: unknown } };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== 2) continue;
        over = message.result?.requiresOpenaiAuth === true && !message.result.account;
        child.kill('SIGKILL');
      }
    });
    const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'sideboard', version: '1' } } });
    send({ method: 'initialized' });
    send({ id: 2, method: 'account/read', params: { refreshToken: true } });
    await ended(child, timeoutMs);
    const now = read(home);
    if (now && now.tokens.access_token !== auth.tokens.access_token) return { kind: 'refreshed', auth: now };
    return { kind: over ? 'rejected' : 'failed' };
  });
}

/** `codex logout`: ends the login at OpenAI. False when it did not report success. */
export function logoutCodex(cli: CodexCli, auth: CodexAuth, timeoutMs = 60_000): Promise<boolean> {
  return withHome(cli, auth, async (home, env) => {
    const child = start(cli, ['logout'], env, home);
    child.stdin!.end();
    child.stdout!.resume();
    child.stderr!.resume();
    return (await ended(child, timeoutMs)) === 0;
  });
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

export type CodexLoginResult = { ok: true } | { ok: false; reason: 'not-installed' | 'cancelled' | 'failed' | 'not-kept' };

const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * A login made for the cloud, in a home of its own: not this computer's login.
 * When `use` does not keep it, it is signed out again, so no live login is left
 * that nobody holds.
 */
export function loginCodex(cli: CodexCli, login: CodexLogin): Promise<CodexLoginResult> {
  return withHome(cli, null, async (home, env) => {
    if (login.signal?.aborted) return { ok: false, reason: 'cancelled' };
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
    const cancel = () => child.kill('SIGKILL');
    login.signal?.addEventListener('abort', cancel);
    const code = await ended(child, login.timeoutMs ?? 15 * 60_000);
    login.signal?.removeEventListener('abort', cancel);
    if (missing) return { ok: false, reason: 'not-installed' };
    if (login.signal?.aborted) return { ok: false, reason: 'cancelled' };
    const auth = code === 0 ? read(home) : null;
    if (!auth) return { ok: false, reason: 'failed' };
    if (await login.use(auth).catch(() => false)) return { ok: true };
    const out = start(cli, ['logout'], env, home);
    out.stdin!.end();
    out.stdout!.resume();
    out.stderr!.resume();
    await ended(out, 60_000);
    return { ok: false, reason: 'not-kept' };
  });
}
