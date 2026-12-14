import { readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Longest mount point that contains `dir`. `/data` on a volume is durable.
 * A directory on the root filesystem is wiped by the next image deploy.
 */
export function longestMountPoint(dir: string, mounts: string): string {
  let best = '/';
  for (const line of mounts.split('\n')) {
    const point = line.split(' ')[1]?.replace(/\\040/g, ' ');
    if (!point) continue;
    if (dir === point || dir.startsWith(point.endsWith('/') ? point : `${point}/`)) {
      if (point.length > best.length) best = point;
    }
  }
  return best;
}

/**
 * Production accounts must sit on a volume, not the container root filesystem.
 * Non-Linux (desktop tests) skips the check. Set `SIDEBOARD_RELAY_ACCOUNTS_EPHEMERAL=1`
 * only for a local production-mode process.
 */
export function assertRelayAccountsDurable(filePath: string): void {
  if (process.env.SIDEBOARD_RELAY_ACCOUNTS_EPHEMERAL === '1') return;
  if (process.env.NODE_ENV !== 'production') return;
  if (process.platform !== 'linux') return;
  const dir = realpathSync(dirname(filePath));
  const mounts = readFileSync('/proc/mounts', 'utf8');
  const point = longestMountPoint(dir, mounts);
  if (point === '/') {
    throw new Error(
      `Relay accounts at ${filePath} are on the machine root filesystem. Mount a volume there so sign-ins survive restarts.`,
    );
  }
}
