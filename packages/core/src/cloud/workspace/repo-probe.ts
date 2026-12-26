import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentSpawner } from './agent-spawner.js';

/**
 * What the workspace host asks of the checkout for setup and run scripts
 * (docs/system/self-hosted-cloud.md §25.4, §25.9, C5). The checkout is the
 * agent's, so the host opens nothing in it: these programs run as uid `agent`,
 * where a link to something only the host can read gives nothing. They are
 * source text because they are handed to `node -e`: they use only Node.
 */

/** Committed settings, `.sideboard` first, as on the Mac. `settings.local.toml` is not read in the cloud. */
const SETTINGS_FILES = ['.sideboard/settings.toml', '.conductor/settings.toml'] as const;

export const hasCloudSettings = (checkoutDir: string): boolean => SETTINGS_FILES.some((f) => existsSync(join(checkoutDir, f)));

/** A change to any of these runs setup again. */
const LOCKFILES = [
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'deno.lock',
  'Cargo.lock', 'go.sum', 'Gemfile.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'pdm.lock', 'composer.lock',
  'mix.lock', 'pubspec.lock', 'packages.lock.json', 'Package.resolved', 'gradle.lockfile', 'flake.lock',
];

/** In: the checkout, then the names. Out: `{settings, source, lockHash}`. */
const PROBE = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), cp = require('node:child_process');
const root = process.argv[1], job = JSON.parse(process.argv[2]);
const out = { settings: null, source: null, lockHash: '' };
const file = (p) => { try { const s = fs.statSync(p); return s.isFile() ? s : null; } catch { return null; } };
for (const rel of job.settings) {
  const p = path.join(root, rel), s = file(p);
  if (!s) continue;
  if (s.size <= 262144) { out.settings = fs.readFileSync(p, 'utf8'); out.source = rel; }
  break;
}
const listed = cp.spawnSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 67108864 });
const locks = String(listed.stdout || '').split('\0').filter((p) => p && job.lockfiles.includes(path.basename(p)) && !p.split('/').includes('node_modules'));
const all = crypto.createHash('sha256');
for (const rel of [...new Set(locks)].sort()) {
  const p = path.join(root, rel), s = file(p);
  if (!s) continue;
  all.update(rel + '\0' + (s.size > 67108864 ? String(s.size) : crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')) + '\n');
}
out.lockHash = all.digest('hex');
process.stdout.write(JSON.stringify(out));
`;

/**
 * The workspace's env files, copied to where `SIDEBOARD_ROOT_PATH` points
 * (§25.4), so `cp "$SIDEBOARD_ROOT_PATH/.env" .env` works as on the Mac. In:
 * the checkout, the folder, and the paths.
 */
const ROOT_COPY = String.raw`
const fs = require('node:fs'), path = require('node:path');
const from = fs.realpathSync(process.argv[1]), to = process.argv[2], files = JSON.parse(process.argv[3]);
fs.rmSync(to, { recursive: true, force: true });
fs.mkdirSync(to, { recursive: true, mode: 0o700 });
for (const rel of files) {
  try {
    if (rel.split('/').some((s) => s === '' || s === '.' || s === '..')) continue;
    const src = fs.realpathSync(path.join(from, rel));
    if (!src.startsWith(from + path.sep) || !fs.statSync(src).isFile()) continue;
    const dest = path.join(to, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o600);
  } catch {}
}
`;

export type AsAgent = { spawner: AgentSpawner; checkoutDir: string; env: Record<string, string> };

/** A file the agent put in the way must not hold the host for good. */
const READ_MS = 20_000;

/** Run one short program as the agent and take what it prints. Throws when it fails or takes too long. */
export async function agentOutput(as: AsAgent, argv: string[]): Promise<string> {
  const proc = as.spawner.spawn({ argv, env: as.env, cwd: as.checkoutDir });
  const chunks: Buffer[] = [];
  let size = 0;
  proc.stdout.on('data', (c: Buffer) => {
    size += c.length;
    if (size <= 1024 * 1024) chunks.push(Buffer.from(c));
    else proc.kill('SIGKILL');
  });
  proc.stderr.resume();
  const read = new Promise<void>((resolve) => void proc.stdout.once('end', resolve).once('close', resolve).once('error', () => resolve()));
  let timer: NodeJS.Timeout | undefined;
  const code = await Promise.race([Promise.all([proc.exit, read]).then(([exit]) => exit), new Promise<'slow'>((resolve) => (timer = setTimeout(() => resolve('slow'), READ_MS)))]);
  clearTimeout(timer);
  if (code === 'slow') proc.kill('SIGKILL');
  if (code !== 0 || size > 1024 * 1024) throw new Error(`the checkout could not be read (${argv[0]?.split('/').pop() ?? 'command'})`);
  return Buffer.concat(chunks).toString('utf8');
}

export type RepoProbe = { settings: string | null; source: string | null; lockHash: string };

export async function probeRepo(as: AsAgent): Promise<RepoProbe> {
  const job = JSON.stringify({ settings: SETTINGS_FILES, lockfiles: LOCKFILES });
  return JSON.parse(await agentOutput(as, [process.execPath, '-e', PROBE, as.checkoutDir, job])) as RepoProbe;
}

export async function copyRootFiles(as: AsAgent, to: string, files: string[]): Promise<void> {
  await agentOutput(as, [process.execPath, '-e', ROOT_COPY, as.checkoutDir, to, JSON.stringify(files)]);
}
