import { closeSync, existsSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The index lock an apply holds while it writes. It says whose it is, so one a
 * crashed process left behind (which would stop every `git` command in the
 * checkout, the person's own too) is found and removed by the next mirror run.
 */
const MARK = 'sideboard-mirror-lock pid=';

export function takeIndexLock(gitDir: string): boolean {
  const path = join(gitDir, 'index.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, `${MARK}${process.pid}\n`);
      closeSync(fd);
      return true;
    } catch {
      if (attempt === 0 && clearStaleMirrorLock(gitDir)) continue;
      return false;
    }
  }
  return false;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Remove an index lock the mirror made whose process is gone. Returns whether one was removed. */
export function clearStaleMirrorLock(gitDir: string): boolean {
  const path = join(gitDir, 'index.lock');
  if (!existsSync(path)) return false;
  try {
    const text = readFileSync(path, 'utf8');
    if (!text.startsWith(MARK)) return false;
    const pid = Number(/pid=(\d+)/.exec(text)?.[1]);
    if (Number.isInteger(pid) && pid !== process.pid && alive(pid)) return false;
    if (pid === process.pid) return false;
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}
