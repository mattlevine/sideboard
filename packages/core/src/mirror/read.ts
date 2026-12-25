import { isSha, mgit, mgitBytes, mgitLine, type GitCtx } from './git.js';
import { unsafeTreePath } from './safe-write.js';
import { isCarriedStateFile, plausibleBranchRef } from './state-files.js';
import type { MirrorManifest, SnapshotInfo } from './types.js';

/** Read a snapshot back out of a store. */
export async function readSnapshot(store: GitCtx, id: string): Promise<SnapshotInfo & { stagedCommit: string; metaCommit: string }> {
  const line = await mgitLine(store, ['rev-list', '--parents', '-n', '1', id]);
  const [, stagedCommit, metaCommit] = line.split(' ');
  if (!stagedCommit || !metaCommit) throw new Error(`${id} is not a mirror snapshot`);
  const work = await mgitLine(store, ['rev-parse', `${id}^{tree}`]);
  const staged = await mgitLine(store, ['rev-parse', `${stagedCommit}^{tree}`]);
  const raw = (await mgit(store, ['cat-file', 'blob', `${metaCommit}:manifest.json`])).stdout;
  const manifest = JSON.parse(raw) as MirrorManifest;
  await validateManifest(store, manifest);
  return { id, work, workFull: work, staged, stagedFull: staged, unmergedFull: manifest.unmerged, manifest, stagedCommit, metaCommit };
}

export async function readStateFile(store: GitCtx, metaCommit: string, name: string): Promise<Buffer | null> {
  try {
    return await mgitBytes(store, ['cat-file', 'blob', `${metaCommit}:state/${name}`]);
  } catch {
    return null;
  }
}

/**
 * The manifest was written by the other side. Everything in it that reaches a
 * git command or a path is checked here, once, where it is read.
 */
export async function validateManifest(store: GitCtx, m: MirrorManifest): Promise<void> {
  const bad = (why: string): never => {
    throw new Error(`the snapshot's manifest is not valid: ${why}`);
  };
  if (m?.v !== 1) bad(`version ${String(m?.v)}`);
  if (m.head !== null && !(typeof m.head === 'string' && isSha(m.head))) bad('head');
  if (typeof m.staged !== 'string' || !isSha(m.staged)) bad('staged tree');
  if (m.headTree !== null && !(typeof m.headTree === 'string' && isSha(m.headTree))) bad('head tree');
  if (m.baseSource !== null && !(typeof m.baseSource === 'string' && isSha(m.baseSource))) bad('base');
  if (m.branch !== null) {
    if (typeof m.branch !== 'string' || !plausibleBranchRef(m.branch)) bad('branch');
    const ok = await mgit(store, ['check-ref-format', m.branch], { reject: false });
    if (ok.exitCode !== 0) bad('branch');
  }
  if (!Array.isArray(m.stateFiles) || !m.stateFiles.every((n) => typeof n === 'string' && isCarriedStateFile(n))) bad('git state files');
  if (!Array.isArray(m.unmerged)) bad('conflicted entries');
  for (const u of m.unmerged) {
    const okMode = ['100644', '100755', '120000', '160000'].includes(u?.mode);
    if (![1, 2, 3].includes(u?.stage) || !okMode || !isSha(String(u?.sha)) || typeof u?.path !== 'string' || unsafeTreePath(u.path)) bad('conflicted entries');
  }
  if (!Array.isArray(m.named)) bad('named items');
  if (m.leftOut !== undefined && !(Array.isArray(m.leftOut) && m.leftOut.every((n) => typeof n === 'string' && !unsafeTreePath(n)))) bad('left-out paths');
}
