import type { ReturnedFiles } from './handback-files.js';
import type { ReturnedCard } from './mac-handback.js';

/** What a return's card says and offers (mac-handback.ts). */

const ENV_NOTE = 'Your cloud changed these env files. Release writes them here and keeps the lines that never left this Mac.';

/** The card with the held env files on it. */
export function withEnv(card: ReturnedCard | null, base: Pick<ReturnedCard, 'path' | 'workspaceId' | 'epoch' | 'kept' | 'since'>, env: string[]): ReturnedCard | null {
  if (env.length === 0) return card;
  if (!card) return { ...base, note: ENV_NOTE, paths: env, release: true, pending: false, env };
  return { ...card, note: `${card.note} It also changed env files; Release writes those here.`, paths: [...card.paths, ...env], release: true, env, files: { note: card.note, release: card.release } };
}

/** A card, or a new one, that also says this. */
export function withNote(card: ReturnedCard | null, base: Pick<ReturnedCard, 'path' | 'workspaceId' | 'epoch' | 'kept' | 'since'>, note: string): ReturnedCard {
  return card ? { ...card, note: `${card.note} ${note}` } : { ...base, note, paths: [], release: false, pending: false };
}

/** Once the env files are written: what is left to look at. `left`: env files still held, to try again. */
export function withoutEnv({ env, files, ...card }: ReturnedCard, said: string, left: string[]): ReturnedCard | null {
  const paths = card.paths.filter((p) => !env?.includes(p) || left.includes(p));
  const note = [files?.note, said].filter(Boolean).join(' ');
  if (left.length) return { ...card, paths, release: true, note, env: left, ...(files ? { files } : {}) };
  return note ? { ...card, paths, release: files?.release === true, note } : null;
}

export function cardFor(base: Pick<ReturnedCard, 'path' | 'workspaceId' | 'epoch' | 'kept' | 'since'>, files: Extract<ReturnedFiles, { status: 'ok' | 'diverged' }>, lost?: string): ReturnedCard | null {
  const card = (note: string, paths: string[] = [], release = false): ReturnedCard => ({ ...base, note, paths, release, pending: false });
  if (lost) return card(`This Mac leads again, but ${lost}, so its work did not come back.`);
  if (files.status === 'diverged') return card(`Both committed. Your cloud’s commits are on ${files.peerBranch}; what it had not committed stays in the cloud workspace.`);
  // The Mac has the conflict markers with no merge in progress, so committing here would commit them.
  if (files.gitState) return card('A merge or rebase stopped in your cloud. Finish it there: do not commit the conflict markers here.', files.held, files.held.length > 0);
  if (files.held.length) return card('Changed in your cloud and held back, because they run by themselves on this Mac.', files.held, true);
  if (files.conflicts.length) return card('Both changed these. Yours stayed; your cloud’s versions are saved under .context/mirror/cloud/.', files.conflicts);
  return null;
}
