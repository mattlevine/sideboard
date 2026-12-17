import { HOST_ENV_PATH } from '../sprites/host-sprite.js';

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
    if (sh?.includes('echo host-ready')) {
      if (user !== 'root') return { exitCode: 1, stdout: '', stderr: 'not root' };
      const pinned = /^echo "([0-9a-f]{64})  (\S+)" \| sha256sum -c -/m.exec(sh);
      const bytes = pinned ? Buffer.from(s.disk.get(pinned[2]!) ?? '', 'base64') : null;
      if (!pinned || !bytes || bundleDigest(bytes) !== pinned[1]) return { exitCode: 1, stdout: '', stderr: 'sha256sum: WARNING: 1 computed checksum did NOT match' };
      s.disk.delete(pinned[2]!);
      s.disk.set('/app/dist/index.js', '');
      s.disk.set(HOST_ENV_TOOL_PATH, 'env tool');
      if (!s.disk.has(HOST_ENV_PATH)) s.disk.set(HOST_ENV_PATH, JSON.stringify({ version: 0, env: {}, secrets: {} }));
      return { exitCode: 0, stdout: 'host-ready\n', stderr: '' };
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
