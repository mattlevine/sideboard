import type { EvidencePair } from '../computer-use/evidence.js';

/** Worktree files for the desktop: the file tree, previews, the editor, and the Proof tab. */
export interface WorktreeFilesIpc {
  listFiles(threadRef: string): Promise<string[]>;
  /** Newest before/after window captures under `.context/evidence/` (Proof tab). */
  listEvidence(threadRef: string): Promise<EvidencePair[]>;
  /** Classify a worktree path so chat links can preview files or reveal folders. */
  statPath(threadRef: string, relativePath: string): Promise<'file' | 'dir' | 'missing'>;
  readFile(
    threadRef: string,
    relativePath: string,
    tail?: boolean,
  ): Promise<{
    path: string;
    content: string;
    truncated: boolean;
    binary: boolean;
    encoding: 'utf8' | 'base64';
  }>;
  /** Full file bytes (base64) for CMS / file-manager upload from worktree paths. */
  readFileForUpload(
    threadRef: string,
    relativePath: string,
  ): Promise<{ path: string; contentBase64: string; size: number }>;
  writeFile(threadRef: string, relativePath: string, content: string): Promise<{ path: string }>;
  /** Watch the open file in the worktree; replaces any previous watch. */
  watchOpenFile(threadRef: string, relativePath: string): Promise<void>;
  unwatchOpenFile(): Promise<void>;
  /** Fired when the watched open file changes on disk. */
  onOpenFileChanged(
    listener: (payload: { threadRef: string; path: string }) => void,
  ): () => void;
}
