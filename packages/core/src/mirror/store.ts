import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { guardStoreDir } from '../store/test-store-guard.js';
import { enqueueByKey } from '../util/enqueue-by-key.js';
import { mgit, mgitLine, type GitCtx } from './git.js';

/**
 * The mirror's own git stores (docs/system/self-hosted-cloud.md §25.1). One
 * bare repository per workspace, owned by Sideboard, with no remote and no
 * `objects/info/alternates` file. Snapshots live here and are never added to
 * the workspace's repository, the cloud checkout or GitHub.
 */

export type StoreKind = 'mirror' | 'leftovers';

export function mirrorRoot(): string {
  return guardStoreDir(process.env.SIDEBOARD_MIRROR_DIR?.trim() || join(homedir(), '.sideboard', 'mirror'));
}

function kindRoot(kind: StoreKind): string {
  return kind === 'mirror' ? mirrorRoot() : join(mirrorRoot(), 'leftovers');
}

/** An id comes from another machine: it must not name a path outside the root. */
export function validStoreId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.endsWith('.git') && !id.includes('..');
}

export function storeDir(id: string, kind: StoreKind = 'mirror'): string {
  if (!validStoreId(id)) throw new Error(`Not a mirror workspace id: ${JSON.stringify(id)}`);
  return join(kindRoot(kind), `${id}.git`);
}

export const REFS = {
  base: 'refs/mirror/base',
  latest: 'refs/mirror/latest',
  undo: 'refs/mirror/undo',
  /** The checkout as the last apply left it: an undo that finds something else refuses. */
  undoPost: 'refs/mirror/undo-post',
  incoming: 'refs/mirror/incoming',
  theirs: 'refs/mirror/theirs',
  send: 'refs/mirror/send',
  /** The last snapshot this side bundled: the only one a peer's acknowledgement may name. */
  sent: 'refs/mirror/sent',
  leftovers: 'refs/mirror/leftovers',
} as const;

/** Core settings of the checkout that change how files are read from disk, copied as data. */
const COPIED_CORE = ['filemode', 'symlinks', 'ignorecase', 'precomposeunicode', 'longpaths'] as const;

export interface StoreInit {
  /** The checkout's effective ignore rules, copied in as data. */
  exclude: string;
  /** `core.*` values read from the checkout's repository. */
  core: Partial<Record<(typeof COPIED_CORE)[number], string>>;
}

export const copiedCoreKeys = COPIED_CORE;

function configText(dir: string, core: StoreInit['core']): string {
  const q = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const lines = [
    '[core]',
    '\trepositoryformatversion = 0',
    '\tbare = true',
    '\tfsmonitor = false',
    `\thooksPath = ${q(join(dir, 'no-hooks'))}`,
    '\tautocrlf = false',
    '\tsafecrlf = false',
    '\tlogAllRefUpdates = false',
    '\tsparseCheckout = false',
    ...Object.entries(core).filter(([, v]) => v != null).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `\t${k} = ${v}`),
    '[gc]',
    '\tauto = 0',
    '',
  ];
  return lines.join('\n');
}

export async function ensureStore(dir: string, init: StoreInit): Promise<GitCtx> {
  mkdirSync(join(dir, '..'), { recursive: true, mode: 0o700 });
  const ctx: GitCtx = { gitDir: dir };
  if (!existsSync(join(dir, 'HEAD'))) {
    const empty = join(dir, '..', '.empty-template');
    mkdirSync(empty, { recursive: true, mode: 0o700 });
    await mgit({ gitDir: '' }, ['init', '--bare', '-q', `--template=${empty}`, dir], { cwd: join(dir, '..') });
    chmodSync(dir, 0o700);
  }
  // The store's own settings, written as data: nothing a checkout configured is read, and no process runs to set them.
  const config = configText(dir, init.core);
  const configPath = join(dir, 'config');
  if (!existsSync(configPath) || readFileSync(configPath, 'utf8') !== config) writeFileSync(configPath, config);
  mkdirSync(join(dir, 'info'), { recursive: true });
  const excludePath = join(dir, 'info', 'exclude');
  if (!existsSync(excludePath) || readFileSync(excludePath, 'utf8') !== init.exclude) {
    writeFileSync(excludePath, init.exclude);
  }
  mkdirSync(join(dir, 'tmp'), { recursive: true, mode: 0o700 });
  clearOldTemp(join(dir, 'tmp'));
  return ctx;
}

/** What a crashed run left in `tmp/`: indexes, packs and scratch repositories nobody will finish with. */
function clearOldTemp(dir: string): void {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
    } catch {
      /* gone already */
    }
  }
}

/** Work on one store at a time: a snapshot, an apply and a prune never interleave. */
export function withStore<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  return enqueueByKey(`mirror:${dir}`, fn);
}

export async function readRef(ctx: GitCtx, ref: string): Promise<string | null> {
  const r = await mgit(ctx, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { reject: false });
  const sha = r.stdout.trim();
  return r.exitCode === 0 && sha ? sha : null;
}

/** Every ref under refs/mirror, in one command. */
export async function readMirrorRefs(ctx: GitCtx): Promise<Record<string, string>> {
  const r = await mgit(ctx, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/mirror'], { reject: false });
  const out: Record<string, string> = {};
  for (const line of r.stdout.split('\n')) {
    const [name, sha] = line.trim().split(' ');
    if (name && sha) out[name] = sha;
  }
  return out;
}

export async function setRef(ctx: GitCtx, ref: string, sha: string): Promise<void> {
  await mgit(ctx, ['update-ref', ref, sha]);
}

export async function dropRef(ctx: GitCtx, ref: string): Promise<void> {
  await mgit(ctx, ['update-ref', '-d', ref], { reject: false });
}

/**
 * Copy what `tips` need (minus what `known` already reach) into the store as a
 * pack, reading the project's objects through `borrow`. Fails when a borrowed
 * object has been pruned meanwhile; the caller takes the snapshot again.
 */
export async function packInto(ctx: GitCtx, tips: string[], known: string[]): Promise<void> {
  const input = `${[...tips, ...known.map((k) => `^${k}`)].join('\n')}\n`;
  const out = await mgitLine(ctx, ['pack-objects', '--revs', '-q', join(ctx.gitDir, 'objects', 'pack', 'pack')], { input });
  if (out) await mgit({ gitDir: ctx.gitDir }, ['prune-packed']);
}

export async function packCount(ctx: GitCtx): Promise<number> {
  const dir = join(ctx.gitDir, 'objects', 'pack');
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.pack')).length : 0;
}

/** One pack with only what the refs reach: drops superseded snapshots. Needs no borrowing. */
export async function compact(ctx: GitCtx): Promise<void> {
  const own: GitCtx = { gitDir: ctx.gitDir };
  await mgit(own, ['repack', '-a', '-d', '-q']);
  await mgit(own, ['prune', '--expire=now']);
}

export async function deleteStore(id: string, kind: StoreKind = 'mirror'): Promise<boolean> {
  const dir = storeDir(id, kind);
  const had = existsSync(dir);
  await withStore(dir, async () => rmSync(dir, { recursive: true, force: true }));
  return had && !existsSync(dir);
}

/** Every workspace id that has a store of this kind. */
export function listStoreIds(kind: StoreKind = 'mirror'): string[] {
  const root = kindRoot(kind);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.endsWith('.git'))
    .map((e) => e.name.slice(0, -4));
}

/** Stores whose workspace no longer exists (by a sweep at start, §25.1 R2). Returns the ids removed. */
export async function sweepStores(liveIds: Iterable<string>, kind: StoreKind = 'mirror'): Promise<string[]> {
  const live = new Set(liveIds);
  const gone: string[] = [];
  for (const id of listStoreIds(kind)) {
    if (live.has(id)) continue;
    await deleteStore(id, kind);
    gone.push(id);
  }
  return gone;
}

/** `destroy` of the deployment: every mirror store. Leftover saves are not mirrored, so they stay. */
export async function destroyAllStores(): Promise<string[]> {
  return sweepStores([], 'mirror');
}
