import { mkdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isGlobalThread } from '../store/orchestrator-thread.js';
import type { Thread } from '../types/thread.js';

/**
 * Before/after captures of the window under test. They live under the
 * worktree's `.context/evidence/` (git ignores all of `.context/`), so they
 * are never committed. The file name carries the pairing:
 * `<epoch ms>-<label>-<before|after>.png`.
 */
export const EVIDENCE_DIR = '.context/evidence';

export const EVIDENCE_SIDES = ['before', 'after'] as const;
export type EvidenceSide = (typeof EVIDENCE_SIDES)[number];

export type EvidenceShot = {
  /** Worktree-relative path, for `readFile`. */
  path: string;
  label: string;
  side: EvidenceSide;
  at: number;
};

export type EvidencePair = {
  label: string;
  before: EvidenceShot | null;
  after: EvidenceShot | null;
  /** The newer of the two captures. */
  at: number;
};

const DEFAULT_LABEL = 'window';
const LABEL_MAX = 40;
const FILE_RE = /^(\d{10,16})-([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-(before|after)\.png$/;

export function isEvidenceSide(value: unknown): value is EvidenceSide {
  return EVIDENCE_SIDES.includes(value as EvidenceSide);
}

/** Kebab-case name of the surface under test. A before and an after pair on it. */
export function evidenceLabel(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_LABEL;
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, LABEL_MAX)
    .replace(/^-+|-+$/g, '');
  return slug || DEFAULT_LABEL;
}

/** `review-tab` → `Review tab`. The heading over a pair. */
export function evidenceTitle(label: string): string {
  const words = label.replace(/-+/g, ' ').trim();
  if (!words) return 'Window';
  return words[0].toUpperCase() + words.slice(1);
}

export function parseEvidenceFileName(
  name: string,
): { label: string; side: EvidenceSide; at: number } | null {
  const m = FILE_RE.exec(name);
  if (!m) return null;
  const at = Number(m[1]);
  if (!Number.isSafeInteger(at)) return null;
  return { at, label: m[2], side: m[3] as EvidenceSide };
}

/** Paths for a new capture, and its slugged label. Creates the folder. */
export function evidenceFile(
  worktreePath: string,
  rawLabel: unknown,
  side: EvidenceSide,
  at: number,
): { absolute: string; relative: string; label: string } {
  const label = evidenceLabel(rawLabel);
  const dir = join(worktreePath, EVIDENCE_DIR);
  mkdirSync(dir, { recursive: true });
  const name = `${Math.trunc(at)}-${label}-${side}.png`;
  return { absolute: join(dir, name), relative: `${EVIDENCE_DIR}/${name}`, label };
}

/**
 * Pair captures per label, oldest first. A before opens a pair. Another
 * before while that pair has no after is a retake and replaces it. An after
 * fills the open pair, and a later after replaces it (the change was fixed
 * and exercised again). A before after a complete pair opens a new one. An
 * after with no before is a pair with only an after.
 */
export function pairEvidence(shots: EvidenceShot[]): EvidencePair[] {
  const sorted = [...shots].sort((a, b) => a.at - b.at || a.path.localeCompare(b.path));
  const open = new Map<string, EvidencePair>();
  const pairs: EvidencePair[] = [];
  for (const shot of sorted) {
    let pair = open.get(shot.label);
    if (!pair || (shot.side === 'before' && pair.after)) {
      pair = { label: shot.label, before: null, after: null, at: shot.at };
      open.set(shot.label, pair);
      pairs.push(pair);
    }
    pair[shot.side] = shot;
    pair.at = shot.at;
  }
  return pairs.sort((a, b) => b.at - a.at);
}

/** Pairs the Proof tab shows, desktop and phone. */
export const EVIDENCE_PAIR_LIMIT = 6;

/** Newest pairs first, at most `limit`. A missing folder is no evidence. */
export async function listEvidencePairs(
  worktreePath: string,
  limit = EVIDENCE_PAIR_LIMIT,
): Promise<EvidencePair[]> {
  let names: string[];
  try {
    names = await readdir(join(worktreePath, EVIDENCE_DIR));
  } catch {
    return [];
  }
  const shots: EvidenceShot[] = [];
  for (const name of names) {
    const parsed = parseEvidenceFileName(name);
    if (parsed) shots.push({ ...parsed, path: `${EVIDENCE_DIR}/${name}` });
  }
  return pairEvidence(shots).slice(0, Math.max(0, limit));
}

/** The before of the newest pair on this label (what an after is compared with), or null. */
export async function latestPairBefore(
  worktreePath: string,
  label: string,
): Promise<EvidenceShot | null> {
  const pairs = await listEvidencePairs(worktreePath, Number.POSITIVE_INFINITY);
  return pairs.find((pair) => pair.label === label)?.before ?? null;
}

/** Proof tab (IPC `listEvidence`): a chat's worktree pairs. The global workspace has none. */
export async function threadEvidence(
  thread: Pick<Thread, 'repoPath' | 'worktreePath'> | null,
  ref: string,
): Promise<EvidencePair[]> {
  if (!thread) throw new Error(`Thread not found: ${ref}`);
  return isGlobalThread(thread) ? [] : listEvidencePairs(thread.worktreePath);
}

