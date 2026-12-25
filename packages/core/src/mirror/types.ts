/** What a mirror snapshot says beyond its two trees (stored as `manifest.json` in the meta tree). */
export interface MirrorManifest {
  v: 1;
  /** The commit HEAD pointed at, null on an unborn branch. */
  head: string | null;
  /** `refs/heads/<name>`, null when HEAD is detached. */
  branch: string | null;
  /** Newest commit of HEAD's history that a remote-tracking ref holds (what GitHub has), if any. */
  baseSource: string | null;
  /** The tree of HEAD's commit: what restoring saved work on a branch that moved is measured against. */
  headTree: string | null;
  /** The staged tree (what the index holds). */
  staged: string;
  /** A merge, rebase, cherry-pick or revert that was stopped. */
  op: OpKind | null;
  /** Carried git state files, relative to the git dir. */
  stateFiles: string[];
  /** Conflicted index entries, blobs under `unmerged/<n>` in the meta tree. */
  unmerged: UnmergedEntry[];
  named: NamedItem[];
  /** Env files left out by the copy rule, whose names do not show it (§25.5): the receiver leaves its own out too. */
  leftOut?: string[];
}

export type OpKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

export interface UnmergedEntry {
  stage: 1 | 2 | 3;
  mode: string;
  sha: string;
  path: string;
}

/** Things the snapshot names and does not carry. */
export type NamedItem =
  | { kind: 'nested-repo'; path: string }
  | { kind: 'submodule-dirty'; path: string; reason: string }
  | { kind: 'oversized'; path: string; bytes: number; tracked: boolean }
  | { kind: 'unreadable'; path: string }
  | { kind: 'unsupported-state'; name: string }
  | { kind: 'not-carried'; name: string; reason: string };

export interface SnapshotInfo {
  /** The snapshot commit id (the same on both sides for the same content). */
  id: string;
  /** Tree of what is sent: what is on disk, but for token lines left out of untracked env files. */
  work: string;
  /** Tree of what is on disk, token lines and all. Never sent. */
  workFull: string;
  /** Tree of what is staged, as sent: token lines added since the last commit are left out of env files. */
  staged: string;
  /** Tree of what is staged, token lines and all. Never sent. */
  stagedFull: string;
  /** The conflicted entries as they are in the index, token lines and all. Never sent. */
  unmergedFull: UnmergedEntry[];
  manifest: MirrorManifest;
}

export interface MirrorLimits {
  /** A file over this is left out of the snapshot and named. */
  maxFileBytes: number;
  /** A workspace whose snapshot passes this is not mirrored. */
  maxSnapshotBytes: number;
  /** Largest carried git state file. */
  maxStateFileBytes: number;
}

export const DEFAULT_LIMITS: MirrorLimits = {
  maxFileBytes: 10 * 1024 * 1024,
  maxSnapshotBytes: 200 * 1024 * 1024,
  maxStateFileBytes: 1024 * 1024,
};
