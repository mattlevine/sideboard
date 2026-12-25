import { lstatSync, mkdirSync, renameSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Write a file the other side's content named, under `root`, without following
 * a link out of it: a snapshot carries symlinks, so `.context/mirror` could
 * be one that points at the person's home.
 */
export function safeRel(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\0')) return false;
  return rel.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && s.toLowerCase() !== '.git');
}

export function safeWrite(root: string, rel: string, bytes: Buffer, mode = 0o644): boolean {
  if (!safeRel(rel)) return false;
  const realRoot = realpathSync(root);
  let dir = root;
  for (const seg of dirname(rel).split('/').filter((s) => s && s !== '.')) {
    dir = join(dir, seg);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) mkdirSync(dir, { mode: 0o755 });
    else if (!st.isDirectory()) return false;
  }
  const target = join(root, rel);
  const parent = realpathSync(dirname(target));
  if (parent !== realRoot && !parent.startsWith(realRoot + sep)) return false;
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) return false;
  const tmp = `${target}.sbtmp-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, bytes, { mode });
  renameSync(tmp, target);
  return true;
}

/** Code points that file systems ignore when comparing names, so `.g\u200cit` can be `.git`. */
const IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * A path in a tree that came from the other side and must not be written: one
 * that is, or reaches into, a `.git` folder under any spelling a file system
 * folds to it. Git refuses most of these itself; this is the check that does
 * not depend on its settings.
 */
export function unsafeTreePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\0')) return true;
  return path.split('/').some((seg) => {
    const folded = foldName(seg);
    return seg === '' || seg === '.' || seg === '..' || folded === '.git' || folded === 'git~1';
  });
}

/**
 * A name as the Mac's file system compares it: compatibility-normalised (so `ſ` is `s` and the Kelvin sign is `k`),
 * without the code points it ignores, case-folded, and without trailing dots or spaces.
 */
export function foldName(name: string): string {
  return name.normalize('NFKC').replace(IGNORABLE, '').toLowerCase().replace(/[. ]+$/, '');
}
