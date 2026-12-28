import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBundles, lastingTips } from '../mirror/bundle.js';
import { mgit, type GitCtx } from '../mirror/git.js';
import { inspectCheckout, type Checkout } from '../mirror/inspect.js';
import { takeSnapshot } from '../mirror/snapshot.js';
import type { SnapshotInfo } from '../mirror/types.js';
import { missingIdentity, readGitIdentity } from './git-identity.js';
import { maskTokens } from './github/credentials.js';
import { MIRROR_COMMAND_CHARS, type MirrorCommand } from './mirror-wire.js';

/**
 * A workspace's files, kept on the cloud host so it can continue a running turn
 * there, or start an idle chat the person writes to while this Mac is away
 * (docs/system/self-hosted-cloud.md §25.3, F11): a mirror snapshot (§25.1),
 * sent again when it changed. The host runs no git; a workspace machine applies
 * it at takeover.
 *
 * A change that adds a GitHub, Fly or Sprites token is not sent, and the host
 * is told why, so it does not take that workspace over on older files.
 */

export type FilesTarget = {
  workspaceId: string;
  /** Null: the project folder itself, which is not copied. */
  checkout: string | null;
  /** Nothing runs here: it is looked at again only when this changes, or every few minutes. */
  idle?: string;
  /** Not looked at now: the cloud may lead it, and its copy is what a return merges from. */
  hold?: true;
};

/** For edits made by hand, which change no chat. */
const IDLE_AGAIN_MS = 5 * 60_000;
/** A first copy of many idle workspaces takes a few passes, and holds up no chat. */
const IDLE_PER_PASS = 3;
const IN_PROJECT_FOLDER = 'it runs in the project folder itself, which is not copied';

/** Base64 of the two bundles, with room for the rest of the command. */
const MAX_BUNDLE_BYTES = Math.floor((MIRROR_COMMAND_CHARS * 3) / 4) - 64 * 1024;
const DIFF = ['-p', '-U0', '--no-color', '--no-textconv', '--no-ext-diff', '--no-renames'];

const addsToken = (patch: string): boolean => patch.split('\n').some((line) => line.startsWith('+') && !line.startsWith('+++') && maskTokens(line) !== line);

/** Added lines only: a token already on GitHub is not new to the cloud. */
async function holdsNewToken(co: Checkout, storePath: string, snapshot: SnapshotInfo): Promise<boolean> {
  const store: GitCtx = { gitDir: storePath };
  // The snapshot is (staged commit on the base, meta); the base is what GitHub has.
  for (const tree of [snapshot.work, snapshot.staged]) {
    if (addsToken((await mgit(store, ['diff-tree', '-r', ...DIFF, `${snapshot.id}^1^1`, tree])).stdout)) return true;
  }
  // The commit bundle carries history, a token added and later removed included: all it carries is read.
  if (!snapshot.manifest.head) return false;
  const project: GitCtx = { gitDir: co.commonDir };
  const tips = await lastingTips(project);
  return addsToken((await mgit(project, ['log', '--format=', ...DIFF, snapshot.manifest.head, '--not', ...tips, '--'])).stdout);
}

const LEFT_OUT: Record<string, string> = {
  'nested-repo': 'a repository inside this one',
  'submodule-dirty': 'a submodule with local changes',
  oversized: 'too large to copy',
  unreadable: 'could not be read',
};

/** What the snapshot names and does not carry, a line each, for the note at a takeover. */
function leftOut(snapshot: SnapshotInfo): string[] {
  const named = snapshot.manifest.named.flatMap((n) => ('path' in n && LEFT_OUT[n.kind] ? [maskTokens(`${n.path} (${LEFT_OUT[n.kind]})`)] : []));
  return named.length > 30 ? [...named.slice(0, 30), `and ${named.length - 30} more`] : named;
}

export class MacMirrorFiles {
  /** What the host was last told of each workspace: a snapshot id, or why there is none. */
  private readonly sent = new Map<string, string>();
  /** When each was last known to be on the host as it was here: the time its snapshot was taken. */
  private readonly confirmed = new Map<string, number>();
  /** Each idle one as it was last looked at. */
  private readonly looked = new Map<string, { as: string; at: number }>();

  constructor(private readonly storeRoot: () => string) {}

  /**
   * A new session with the host: say it all again. What it held stays known,
   * so a reconnect leaves a workspace armed; the host checks its own copy too.
   */
  reset(): void {
    this.sent.clear();
    this.looked.clear();
  }

  /** The host holds none of it now (the mirror is off), or this Mac is not its owner. */
  forget(): void {
    this.sent.clear();
    this.confirmed.clear();
    this.looked.clear();
  }

  at(workspaceId: string): number | null {
    return this.confirmed.get(workspaceId) ?? null;
  }

  /** A workspace no longer mirrored keeps no store here. */
  keep(listed: ReadonlySet<string>): void {
    const root = this.storeRoot();
    if (!existsSync(root)) return;
    for (const name of readdirSync(root)) if (!listed.has(name.replace(/\.git$/, ''))) rmSync(join(root, name), { recursive: true, force: true });
  }

  /** Never throws for one workspace's files: the host is told, and the others still go. */
  async send(targets: FilesTarget[], send: (command: MirrorCommand) => Promise<unknown>, rethrow: (err: unknown) => boolean): Promise<string | null> {
    let problem: string | null = null;
    for (const id of this.sent.keys()) {
      if (targets.some((t) => t.workspaceId === id)) continue;
      this.sent.delete(id);
      this.confirmed.delete(id);
      this.looked.delete(id);
    }
    let idle = IDLE_PER_PASS;
    for (const target of targets) {
      const { workspaceId, checkout } = target;
      const before = this.looked.get(workspaceId);
      if (target.idle === undefined) this.looked.delete(workspaceId);
      else if (target.hold || (before?.as === target.idle && Date.now() - before.at < IDLE_AGAIN_MS) || idle <= 0) continue;
      // A checkout that is not there, or is no git checkout, has no files to say anything about.
      if (checkout !== null && !existsSync(join(checkout, '.git'))) continue;
      try {
        if (checkout === null) await this.none(workspaceId, IN_PROJECT_FOLDER, send);
        else await this.sendOne(workspaceId, checkout, send);
        if (target.idle !== undefined) {
          idle -= 1;
          this.looked.set(workspaceId, { as: target.idle, at: Date.now() });
        }
      } catch (err) {
        if (rethrow(err)) throw err;
        this.sent.delete(workspaceId);
        problem = err instanceof Error ? err.message : String(err);
      }
    }
    return problem;
  }

  private async none(workspaceId: string, why: string, send: (command: MirrorCommand) => Promise<unknown>): Promise<void> {
    if (this.sent.get(workspaceId) === why) return;
    await send({ cmd: 'files', workspaceId, files: null, why });
    this.sent.set(workspaceId, why);
  }

  private async sendOne(workspaceId: string, checkout: string, send: (command: MirrorCommand) => Promise<unknown>): Promise<void> {
    const storePath = join(this.storeRoot(), `${workspaceId}.git`);
    const co = await inspectCheckout(checkout);
    const at = Date.now();
    const taken = await takeSnapshot(co, { storePath });
    if (!taken.ok) return this.none(workspaceId, taken.reason === 'too-large' ? 'its files are too large to copy' : 'its files could not be read on your Mac', send);
    const { snapshot } = taken;
    // A takeover commits as the person, so a changed name or email is sent again too.
    const identity = await readGitIdentity(checkout);
    const as = `${snapshot.id} ${JSON.stringify(identity)}`;
    if (this.sent.get(workspaceId) === as) return void this.confirmed.set(workspaceId, at);
    if (await holdsNewToken(co, storePath, snapshot)) return this.none(workspaceId, 'a changed file holds a GitHub, Fly or Sprites token', send);
    const out = mkdtempSync(join(tmpdir(), 'sb-lead-files-'));
    try {
      // Against the base: a new cloud workspace holds no earlier snapshot.
      const bundle = await createBundles(co, snapshot, { storePath, outDir: out, acked: null, lastingOnly: true });
      const bytes = statSync(bundle.snapshotBundle).size + (bundle.commitBundle ? statSync(bundle.commitBundle).size : 0);
      if (bytes > MAX_BUNDLE_BYTES) return await this.none(workspaceId, 'its changes are too large to copy', send);
      const missing = identity && missingIdentity(identity);
      const left = [...leftOut(snapshot), ...(missing ? [missing] : [])];
      await send({
        cmd: 'files',
        workspaceId,
        files: { header: bundle.header, snapshot: readFileSync(bundle.snapshotBundle).toString('base64'), commits: bundle.commitBundle ? readFileSync(bundle.commitBundle).toString('base64') : null, ...(left.length ? { left } : {}), ...(identity ? { identity } : {}) },
      });
      this.sent.set(workspaceId, as);
      this.confirmed.set(workspaceId, at);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }
}
