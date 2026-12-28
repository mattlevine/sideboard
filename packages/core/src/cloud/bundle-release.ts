import { gunzipSync } from 'node:zlib';

/**
 * The release a Sprites bundle (`pnpm deploy --prod` of apps/cloud-host or apps/workspace, as a .tgz) was built
 * from: the version of the `@sideboard-ai/core` inside it. Null when the archive does not say. `upgrade` refuses
 * a bundle left over from another release, which would otherwise install old code under the new release's name.
 */
export function bundleRelease(bytes: Buffer): string | null {
  let tar: Buffer;
  try {
    tar = gunzipSync(bytes);
  } catch {
    return null;
  }
  let longName: string | null = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header[0] === 0) break;
    const field = (from: number, to: number) => header.subarray(from, to).toString('utf8').split('\0')[0]!;
    const size = Number.parseInt(field(124, 136).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) break;
    const type = field(156, 157);
    const data = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    // GNU ('L') and pax ('x') carry a long name in an entry of its own.
    if (type === 'L') longName = data.toString('utf8').split('\0')[0]!;
    else if (type === 'x') longName = /\d+ path=([^\n]+)\n/.exec(data.toString('utf8'))?.[1] ?? null;
    if (type === 'L' || type === 'x') continue;
    const prefix = field(345, 500);
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    if ((type === '0' || type === '') && name.endsWith('@sideboard-ai/core/package.json')) {
      try {
        const version = (JSON.parse(data.toString('utf8')) as { version?: unknown }).version;
        return typeof version === 'string' ? version : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function refuseOtherRelease(what: string, bytes: Buffer, release: string): void {
  const built = bundleRelease(bytes);
  if (built && built !== release) throw new Error(`The ${what} bundle was built from release ${built}, not ${release}. Build it at v${release} (docs/cloud-preview.md), then run this again.`);
}
