import { WORKSPACE_PATHS } from './wire.js';

/**
 * An automation's checkout, reachable at the path it has on the person's Mac
 * (docs/system/cloud-automations-prompts.md), so a prompt that says `cd` there
 * works. Root makes the link at boot: nothing else may write at `/`.
 */

/** A Mac's home folders. There is no such folder in a workspace, so nothing of the machine's own is in the way. */
const MAC_HOMES = 'Users';
const MAX_SEGMENTS = 32;

/** The path's segments, or null when it is not a folder inside a Mac user's home. */
export function macPathSegments(path: string): string[] | null {
  if (typeof path !== 'string' || path.length > 1024 || !path.startsWith('/') || /[\u0000-\u001f]/.test(path)) return null;
  const segments = path.slice(1).replace(/\/+$/, '').split('/');
  if (segments.length < 3 || segments.length > MAX_SEGMENTS || segments[0] !== MAC_HOMES) return null;
  return segments.some((s) => s === '' || s === '.' || s === '..') ? null : segments;
}

const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The shell script that makes the link, or null when the path is not one. It
 * never goes through a link and never replaces anything: the checkout is the
 * agent's, and a link on the way could lead root's `mkdir` into it.
 * `root`: tests make it under a folder of their own.
 */
export function macPathScript(path: string, checkout: string = WORKSPACE_PATHS.checkout, root = ''): string | null {
  const segments = macPathSegments(path);
  if (!segments) return null;
  const name = segments.pop()!;
  return [
    'set -eu',
    `d=${quoted(root)}`,
    `for s in ${segments.map(quoted).join(' ')}; do`,
    '  d="$d/$s"',
    '  if [ -L "$d" ]; then exit 1; fi',
    '  [ -d "$d" ] || mkdir -m 0755 "$d"',
    'done',
    `t="$d"/${quoted(name)}`,
    `if [ -L "$t" ]; then [ "$(readlink "$t")" = ${quoted(checkout)} ]; exit; fi`,
    '[ ! -e "$t" ]',
    `ln -s ${quoted(checkout)} "$t"`,
  ].join('\n');
}

/** Make the link, if this boot names one. A failure is logged and the machine starts without it. */
export function linkMacPath(path: string | null | undefined, run: (script: string) => void, say: (line: string) => void): void {
  if (!path) return;
  const script = macPathScript(path);
  try {
    if (!script) throw new Error('not a folder in a Mac user’s home');
    run(script);
    say('the checkout is linked at its Mac path');
  } catch (err) {
    say(`the Mac path was not linked: ${(err as Error).message.split('\n')[0]}`);
  }
}
