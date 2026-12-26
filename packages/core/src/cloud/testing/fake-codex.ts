import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexCli } from '../codex-cli.js';

/**
 * A stand-in `codex` for the cloud host's sign-in jobs (refresh, sign-out,
 * device code, browser login), and made-up `auth.json` files. Nothing here
 * reaches OpenAI. What each command does is read from files in `dir`, so a
 * test can change it while the host runs.
 */

export const FAKE_DEVICE_URL = 'https://auth.openai.com/codex/device';
export const FAKE_DEVICE_CODE = 'FAKE-12345';

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** The claims the real CLI reads from a ChatGPT token. */
const CLAIMS = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fake-account', chatgpt_plan_type: 'pro', chatgpt_user_id: 'fake-user' }, email: 'fake@example.invalid', sub: 'fake-not-real' };

/** Unsigned, and says it is made up. `ttlSeconds` from now. */
export function fakeJwt(name: string, ttlSeconds = 240 * 60 * 60): string {
  return `${b64({ alg: 'none' })}.${b64({ ...CLAIMS, jti: name, exp: Math.floor(Date.now() / 1000) + ttlSeconds })}.fake-not-real`;
}

/**
 * For the real CLI. It ignores proxy variables, so every address it has is named here and what would reach
 * another host is off: with these it connects to nothing but `url` (checked with the network blocked).
 */
export function offlineCodexConfig(url: string): string {
  return `openai_base_url = "${url}/v1"\nchatgpt_base_url = "${url}/backend-api"\ncheck_for_update_on_startup = false\n[analytics]\nenabled = false\n[otel]\nmetrics_exporter = "none"\n[features]\n# Account plugins stay on here: turning them off is the product's job, and a test checks it did.\n# The stand-in reads plain JSON; a ChatGPT login compresses requests by default.\nenable_request_compression = false\n`;
}

/** A ChatGPT login as the CLI writes it. `n` tells one login's tokens from another's. */
export function fakeCodexAuth(n = 0, ttlSeconds?: number): string {
  return JSON.stringify({
    OPENAI_API_KEY: null,
    auth_mode: 'chatgpt',
    tokens: { id_token: fakeJwt(`id-${n}`, ttlSeconds), access_token: fakeJwt(`access-${n}`, ttlSeconds), refresh_token: `fake-refresh-not-real-${n}`, account_id: 'fake-account' },
    last_refresh: new Date().toISOString(),
  });
}

const SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FAKE_CODEX_DIR;
const home = process.env.CODEX_HOME;
const args = process.argv.slice(2);
const file = (n) => path.join(dir, n);
const read = (n, or) => (fs.existsSync(file(n)) ? fs.readFileSync(file(n), 'utf8').trim() : or);
const auth = () => JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
const note = (line) => fs.appendFileSync(file('calls'), line + '\\n');
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const jwt = (name) => b64({ alg: 'none' }) + '.' + b64({ sub: 'fake-not-real', name, exp: Math.floor(Date.now() / 1000) + 240 * 3600 }) + '.fake-not-real';
const login = (n) => ({ OPENAI_API_KEY: 'sk-fake-not-real', tokens: { id_token: jwt('id-' + n), access_token: jwt('access-' + n), refresh_token: 'fake-refresh-not-real-' + n } });

if (args[0] === 'app-server') {
  fs.writeFileSync(file('app-server-args'), args.join(' '));
  fs.writeFileSync(file('pid'), String(process.pid));
  let buffer = '';
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.method === 'account/logout') {
        note('logout ' + auth().tokens.refresh_token);
        // As the real one: it answers success either way, and only its log says the revoke failed.
        if (read('logout', 'ok') === 'fail') process.stderr.write('WARN codex_login::auth::manager: failed to revoke auth tokens during logout: fake outage\\n');
        fs.unlinkSync(path.join(home, 'auth.json'));
        process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
        continue;
      }
      if (message.method !== 'account/read') continue;
      const before = auth();
      note('refresh ' + before.tokens.refresh_token);
      const mode = read('refresh', 'ok');
      setTimeout(() => {
        const reply = (body) => process.stdout.write(JSON.stringify({ id: message.id, ...body }) + '\\n');
        if (mode === 'rejected') return reply({ result: { account: null, requiresOpenaiAuth: true } });
        if (mode === 'fail') return reply({ error: { code: -32603, message: 'fake outage' } });
        const n = Number(read('count', '0')) + 1;
        fs.writeFileSync(file('count'), String(n));
        const next = login('r' + n);
        fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ ...before, tokens: { ...before.tokens, ...next.tokens } }));
        reply({ result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: true } });
      }, Number(read('delay', '0')));
    }
  });
} else if (args[0] === 'login') {
  const device = args.includes('--device-auth');
  note(device ? 'login-device' : 'login-browser');
  if (device) process.stdout.write('\\u001b[94m${FAKE_DEVICE_URL}\\u001b[0m\\nEnter this code: \\u001b[1m${FAKE_DEVICE_CODE}\\u001b[0m\\n');
  fs.writeFileSync(file('home'), home);
  fs.writeFileSync(file('pid'), String(process.pid));
  const wait = () => {
    const say = read('login', device ? '' : 'approve');
    if (!say) return setTimeout(wait, 20);
    // Approved, and the login saved, but the process has not ended yet.
    if (say === 'linger') {
      fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify(login('login')));
      return setInterval(() => {}, 1000);
    }
    if (say !== 'approve') process.exit(1);
    fs.mkdirSync(home, { recursive: true }); // as the real one, which makes its home again if it was removed
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify(login('login')));
    process.exit(0);
  };
  wait();
} else {
  process.exit(2);
}
`;

export type FakeCodex = {
  cli: CodexCli;
  /** `refresh <token>`, `logout <token>`, `login-device`, `login-browser`, in order. */
  calls(): string[];
  /** The arguments the last `app-server` run was started with. */
  appServerArgs(): string;
  /** The process doing the last job (the inner one when wrapped), and the home of the last sign-in. */
  pid(): number;
  home(): string;
  /** `refresh`: ok | rejected | fail. `delay`: ms before a refresh answers. `login`: approve | deny | linger | '' (waits). `logout`: ok | fail. */
  set(what: 'refresh' | 'delay' | 'login' | 'logout', value: string): void;
  remove(): void;
};

/** As npm installs it: a Node script that runs the real program as its child and passes its exit on. */
const WRAPPER = (inner: string) => `
const child = require('node:child_process').spawn(process.execPath, [${JSON.stringify(inner)}, ...process.argv.slice(2)], { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 1));
`;

export function fakeCodex(opts: { wrapped?: boolean } = {}): FakeCodex {
  const dir = mkdtempSync(join(tmpdir(), 'fake-codex-'));
  const bin = join(dir, 'codex');
  const inner = join(dir, 'codex-inner.cjs');
  if (opts.wrapped) writeFileSync(inner, SCRIPT);
  writeFileSync(bin, `#!${process.execPath}\n${opts.wrapped ? WRAPPER(inner) : SCRIPT}`);
  chmodSync(bin, 0o755);
  const text = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
  return {
    cli: { bin, env: { FAKE_CODEX_DIR: dir } },
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean) : []),
    appServerArgs: () => text('app-server-args'),
    pid: () => Number(text('pid')),
    home: () => text('home'),
    set: (what, value) => writeFileSync(join(dir, what), value),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
