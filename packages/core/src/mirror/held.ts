/**
 * Held until the person looks (docs/system/self-hosted-cloud.md §25.1): what the
 * other side changed in files that run by themselves on this machine. These
 * are never written by an apply; the incoming version stays in the store.
 */

const HELD_DIRS = ['.claude', '.codex', '.cursor', '.sideboard', '.conductor', '.vscode', '.husky'];
const HELD_FILES = ['.mcp.json', '.envrc', '.gitattributes'];

export type HeldReason = 'runs-by-itself' | 'env-file';

/** Case-insensitive, as the Mac's file system is: `.Claude/` is `.claude/`. */
export function heldReason(path: string): HeldReason | null {
  const segments = path.normalize('NFC').toLowerCase().split('/');
  const name = segments[segments.length - 1] ?? '';
  if (name === '.env' || name.startsWith('.env.')) return 'env-file';
  if (HELD_FILES.includes(name)) return 'runs-by-itself';
  if (segments.slice(0, -1).some((s) => HELD_DIRS.includes(s))) return 'runs-by-itself';
  return null;
}

export const isHeldPath = (path: string): boolean => heldReason(path) !== null;
