import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyIncoming, type ApplyResult, type HeldItem } from '../../mirror/apply.js';
import { receiveCommits, receiveSnapshot } from '../../mirror/bundle.js';
import { inspectCheckout } from '../../mirror/inspect.js';
import { shareSnapshot } from '../../mirror/share.js';
import type { MirrorFilesSet } from '../mirror-wire.js';

/**
 * The cloud's files into the Mac's checkout (docs/system/self-hosted-cloud.md
 * §25.1, §25.3): the same snapshot and merge as on the way up, with the Mac's
 * rules. What runs by itself on this machine is held for the person, and the
 * Mac's version stays where both changed the same lines.
 */

export type ReturnedFiles =
  /** In. `held`: not written, for the person to release. `gitState`: a stopped merge or rebase that stays in the cloud. */
  | { status: 'ok'; held: string[]; gitState: boolean; conflicts: string[] }
  /** Nothing was written: the cloud's commits change held files. Releasing all of them lets the rest in. */
  | { status: 'held'; paths: string[]; branch: string }
  /** Both committed: the cloud's commits are on `peerBranch`, and its files stay there. */
  | { status: 'diverged'; peerBranch: string }
  /** Not now, and why. */
  | { status: 'wait'; why: string };

export type ReturnedFilesInput = {
  path: string;
  /** The store the Mac sent from (mac-mirror-files.ts). */
  storePath: string;
  files: MirrorFilesSet;
  /** The Mac's snapshot the cloud started from. */
  from: string | null;
  allowHeld?: string[];
  /** The branch a cloud-created workspace was cloned on: here it is this checkout's own branch. */
  ownBranch?: string | null;
  turnRunning: () => boolean;
};

const GIT_STATE = 'git state';

const names = (held: HeldItem[]) => held.map((h) => h.path).filter((p) => p !== GIT_STATE);

export function readApplied(result: ApplyResult): ReturnedFiles {
  switch (result.status) {
    case 'applied':
      return { status: 'ok', held: names(result.held), gitState: result.held.some((h) => h.path === GIT_STATE), conflicts: result.conflicts.map((c) => c.path) };
    case 'up-to-date':
      return { status: 'ok', held: [], gitState: false, conflicts: [] };
    case 'held':
      return { status: 'held', paths: names(result.paths), branch: result.peerBranch };
    case 'diverged':
      return { status: 'diverged', peerBranch: result.peerBranch };
    case 'deferred':
      return { status: 'wait', why: result.reason === 'turn-running' ? 'a turn is running here' : 'git is busy in this checkout' };
    case 'needs-commits':
      return { status: 'wait', why: 'a commit the cloud worked from is not in this checkout: fetch it' };
    default:
      return { status: 'wait', why: `the files could not be applied: ${result.detail}` };
  }
}

export async function applyReturnedFiles(input: ReturnedFilesInput): Promise<ReturnedFiles> {
  if (input.turnRunning()) return { status: 'wait', why: 'a turn is running here' };
  const { storePath, files } = input;
  const co = await inspectCheckout(input.path);
  const tmp = mkdtempSync(join(tmpdir(), 'sb-handback-'));
  try {
    if (files.commits) {
      const commits = join(tmp, 'commits.bundle');
      writeFileSync(commits, Buffer.from(files.commits, 'base64'));
      const got = await receiveCommits(co, commits);
      if (!got.ok) return { status: 'wait', why: `the cloud’s commits did not arrive: ${got.detail ?? ''}` };
    }
    // What the cloud started from is what both hold. Without it the merge starts from their common commit.
    if (input.from) await shareSnapshot(storePath, input.from);
    const snapshot = join(tmp, 'snapshot.bundle');
    writeFileSync(snapshot, Buffer.from(files.snapshot, 'base64'));
    const received = await receiveSnapshot(co, { storePath, bundlePath: snapshot, header: files.header });
    if (!received.ok) return { status: 'wait', why: `the cloud’s files did not arrive: ${received.detail}` };
    return readApplied(await applyIncoming(input.path, { storePath, peer: 'cloud', turnRunning: input.turnRunning, ...(input.allowHeld ? { allowHeld: input.allowHeld } : {}), ...(input.ownBranch ? { ownBranch: input.ownBranch } : {}) }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
