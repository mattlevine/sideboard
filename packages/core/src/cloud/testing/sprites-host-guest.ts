import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOST_ENV_PATH } from '../sprites/host-sprite.js';

/** Where the fake keeps which bundle an install directory came from, as the real scripts do. */
export const APP_MARK = '/.sideboard-bundle';

/** Where the env tool lives once a script installed it (host-sprite.ts `envToolLines`). Before that, `node` cannot find it. */
export const HOST_ENV_TOOL_PATH = '/usr/local/lib/sideboard-host/env.cjs';
import { bundleDigest } from '../sprites/template-setup.js';
import type { ExecHandler } from './fake-sprites.js';

/**
 * The host Sprite's guest side for the fake platform (§21.24), as `sprites-guest.ts`
 * is the workspace's: it assembles the uploaded bundle, runs the setup only if the
 * bundle's SHA-256 is the one the script pins (T10), and answers the root-only env
 * tool (`names`, `env`, `apply <patch>`) on the env file in the Sprite's disk, the
 * patch deleted after it is read. The tool answers only once a script installed it
 * (`createApp`'s env bootstrap, or the setup): before that the call fails as node
 * would, so a deploy that sets secrets first fails here as on a real Sprite (review 1). The real tool's script is tested on its own
 * (host-sprite.test.ts); this is its contract, for flows through the platform.
 */
export function hostGuest(): ExecHandler {
  return (s, argv, user) => {
    // `sh -c <script>`, or `sh <file>` (the setup goes through a file: the exec API caps an argument at 8 KiB).
    const sh = argv[0] === 'sh' && argv[1] === '-c' ? (argv[2] ?? '') : argv[0] === 'sh' && argv.length === 2 ? (s.disk.get(argv[1]!) ?? null) : null;
    const assemble = sh && /^cat (\S+\.part\d{3}( \S+\.part\d{3})*) \| base64 -d > (\/tmp\/sideboard-cloud-host\.tgz) && rm -f /.exec(sh);
    if (assemble) {
      const parts = assemble[1]!.split(' ');
      const b64 = parts.map((p) => s.disk.get(p) ?? '').join('');
      for (const p of parts) s.disk.delete(p);
      s.disk.set(assemble[3]!, b64);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (sh?.includes('echo env-present')) {
      const ok = user === 'root' && s.disk.has(HOST_ENV_TOOL_PATH) && s.disk.has(HOST_ENV_PATH);
      return ok ? { exitCode: 0, stdout: 'env-present\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: '' };
    }
    if (sh?.includes('echo env-ready') && !sh.includes('echo host-ready')) {
      if (user !== 'root') return { exitCode: 1, stdout: '', stderr: 'not root' };
      s.disk.set(HOST_ENV_TOOL_PATH, 'env tool');
      if (!s.disk.has(HOST_ENV_PATH)) s.disk.set(HOST_ENV_PATH, JSON.stringify({ version: 0, env: {}, secrets: {} }));
      return { exitCode: 0, stdout: 'env-ready\n', stderr: '' };
    }
    const done = /\necho (host-ready|host-staged|host-active|host-reverted)\n$/.exec(sh ?? '')?.[1];
    if (sh && done) {
      if (user !== 'root') return { exitCode: 1, stdout: '', stderr: 'not root' };
      // `/app`, `/app.next` and `/app.prev`, each as the digest of the bundle it came from (host-sprite.ts).
      const move = (from: string, to: string) => {
        const digest = s.disk.get(from + APP_MARK);
        s.disk.delete(from + APP_MARK);
        if (digest === undefined) s.disk.delete(to + APP_MARK);
        else s.disk.set(to + APP_MARK, digest);
      };
      const installed = () => {
        s.disk.set('/app/dist/index.js', '');
        s.disk.set(HOST_ENV_TOOL_PATH, 'env tool');
        if (!s.disk.has(HOST_ENV_PATH)) s.disk.set(HOST_ENV_PATH, JSON.stringify({ version: 0, env: {}, secrets: {} }));
      };
      if (done === 'host-ready' || done === 'host-staged') {
        const pinned = /^echo "([0-9a-f]{64})  (\S+)" \| sha256sum -c -/m.exec(sh);
        const bytes = pinned ? Buffer.from(s.disk.get(pinned[2]!) ?? '', 'base64') : null;
        if (!pinned || !bytes || bundleDigest(bytes) !== pinned[1]) return { exitCode: 1, stdout: '', stderr: 'sha256sum: WARNING: 1 computed checksum did NOT match' };
        s.disk.delete(pinned[2]!);
        s.disk.set('/app.next' + APP_MARK, pinned[1]!);
      }
      if (done === 'host-ready' || done === 'host-active') {
        const want = /\.sideboard-bundle 2>\/dev\/null \|\| true\)" = "([0-9a-f]{64})"/.exec(sh)![1]!;
        if (s.disk.get('/app' + APP_MARK) !== want) {
          if (s.disk.get('/app.next' + APP_MARK) === undefined) return { exitCode: 1, stdout: '', stderr: 'no staged bundle to switch to' };
          move('/app', '/app.prev');
          move('/app.next', '/app');
        } else s.disk.delete('/app.next' + APP_MARK);
        installed();
      }
      if (done === 'host-reverted' && s.disk.get('/app' + APP_MARK) === /"\$\(cat \/app\/\.sideboard-bundle [^=]*= "([0-9a-f]{64})"/.exec(sh)![1]) move('/app.prev', '/app');
      return { exitCode: 0, stdout: `${done}\n`, stderr: '' };
    }
    // `upgrade`'s running-turns check, run for real on this Sprite's `/data` files.
    if (argv[0] === '/usr/local/bin/node' && argv[1] === '-e' && argv[3] === '/data') {
      const dir = mkdtempSync(join(tmpdir(), 'sbsp-data-'));
      try {
        for (const [path, body] of s.disk) if (/^\/data\/[\w.-]+$/.test(path)) writeFileSync(join(dir, path.slice('/data/'.length)), body);
        return { exitCode: 0, stdout: execFileSync(process.execPath, ['-e', argv[2]!, dir], { encoding: 'utf8' }), stderr: '' };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (argv[0] === '/usr/local/bin/node' && argv[1]?.endsWith('/env.cjs')) {
      if (user !== 'root') return { exitCode: 1, stdout: '', stderr: 'EACCES' };
      if (!s.disk.has(HOST_ENV_TOOL_PATH)) return { exitCode: 1, stdout: '', stderr: `Error: Cannot find module '${HOST_ENV_TOOL_PATH}'` };
      const cur = JSON.parse(s.disk.get(HOST_ENV_PATH) ?? '{"version":0,"env":{},"secrets":{}}') as { version: number; env: Record<string, string>; secrets: Record<string, string> };
      if (argv[2] === 'names') return { exitCode: 0, stdout: JSON.stringify({ version: cur.version, names: Object.keys(cur.secrets) }), stderr: '' };
      if (argv[2] === 'env') return { exitCode: 0, stdout: JSON.stringify({ version: cur.version, env: cur.env }), stderr: '' };
      const path = argv[3] ?? '';
      if (argv[2] !== 'apply' || !/^\/tmp\/sb-host-patch-[0-9a-f]{16}\.json$/.test(path) || !s.disk.has(path)) return { exitCode: 2, stdout: '', stderr: 'usage' };
      const patch = JSON.parse(s.disk.get(path)!) as { env?: Record<string, string>; secrets?: Record<string, string>; unset?: string[] };
      s.disk.delete(path);
      const next = { version: cur.version + 1, env: { ...cur.env, ...(patch.env ?? {}) }, secrets: { ...cur.secrets, ...(patch.secrets ?? {}) } };
      for (const k of patch.unset ?? []) delete next.secrets[k];
      s.disk.set(HOST_ENV_PATH, JSON.stringify(next));
      return { exitCode: 0, stdout: JSON.stringify({ version: next.version }), stderr: '' };
    }
    return null;
  };
}
