import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostWrapperScript } from '../sprites/host-sprite.js';

/** The platform's DNAT tables as `nft list table` prints them on a Sprite (measured, §21.24, §21.7). */
export const S2DIAL_TABLE = 'table ip s2dial {\n\tchain output {\n\t\ttype nat hook output priority dstnat; policy accept;\n\t\tip daddr 198.18.0.0/15 dnat to 127.0.0.1:44199\n\t}\n}';
export const S2FLY_TABLE = 'table ip6 s2fly {\n\tchain output {\n\t\ttype nat hook output priority dstnat; policy accept;\n\t\toifname "lo" ip6 saddr != fdaa::/16 ip6 daddr fdaa::/16 meta l4proto tcp dnat to [::1]:35311\n\t}\n}';

export type WrapperWorld = {
  /** The tables `nft list tables` prints; s2dial and s2fly by default. */
  tables?: ('s2dial' | 's2fly')[];
  /** What `nft list table ip6 s2fly` prints (S2FLY_TABLE by default). */
  fly?: string;
  /** `nft -f -` fails (the ruleset does not load). */
  failApply?: boolean;
  /** `chmod` on the socket: works, fails, or "succeeds" and changes nothing. */
  chmod?: 'ok' | 'fail' | 'noop';
  /** Whether the control socket is there. */
  socket?: boolean;
};

export type WrapperRun = { status: number; stderr: string; ruleset: string; ran: string; sockMode: string; resolv: { link: boolean; body: string } };

/**
 * The host wrapper (host-sprite.ts) as a real shell runs it: `nft` and `chmod` are stubs on PATH that act out the
 * platform (`world`), and the socket, resolv.conf and the final exec point into a temp dir. Returns the exit status,
 * the ruleset nft was given, and whether the host was started (`ran` is `EXEC` only if the exec line ran).
 */
export function runHostWrapper(world: WrapperWorld = {}, cleanup: (f: () => void) => void = () => {}): WrapperRun {
  const dir = mkdtempSync(join(tmpdir(), 'sbsp-wrapper-'));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const tables = world.tables ?? ['s2dial', 's2fly'];
  writeFileSync(join(dir, 'tables'), tables.map((t) => `table ${t === 's2dial' ? 'ip' : 'ip6'} ${t}\n`).join('') + 'table inet sideboard-host\n');
  writeFileSync(join(dir, 's2dial'), tables.includes('s2dial') ? S2DIAL_TABLE : '');
  writeFileSync(join(dir, 's2fly'), world.fly ?? S2FLY_TABLE);
  const nft = `#!/bin/sh
case "$*" in
  "list tables") cat ${join(dir, 'tables')} ;;
  "list table ip s2dial") [ -s ${join(dir, 's2dial')} ] && cat ${join(dir, 's2dial')} || { echo "Error: No such file or directory" >&2; exit 1; } ;;
  "list table ip6 s2fly") cat ${join(dir, 's2fly')} ;;
  "list table inet sideboard-host") [ -f ${join(dir, 'ruleset')} ] || exit 1 ;;
  "-f -") ${world.failApply ? 'cat > /dev/null; exit 1' : `cat > ${join(dir, 'ruleset')}`} ;;
  *) echo "nft stub: $*" >&2; exit 2 ;;
esac
`;
  writeFileSync(join(bin, 'nft'), nft, { mode: 0o755 });
  const chmod = world.chmod ?? 'ok';
  if (chmod !== 'ok') writeFileSync(join(bin, 'chmod'), chmod === 'fail' ? '#!/bin/sh\necho "chmod: Operation not permitted" >&2\nexit 1\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  mkdirSync(join(dir, 'sprite'));
  if (world.socket !== false) writeFileSync(join(dir, 'sprite', 'api.sock'), '', { mode: 0o666 });
  mkdirSync(join(dir, 'flyrun'));
  writeFileSync(join(dir, 'flyrun', 'resolv.conf'), 'nameserver 127.0.0.1\n');
  symlinkSync(join(dir, 'flyrun', 'resolv.conf'), join(dir, 'resolv.conf'));
  const script = hostWrapperScript()
    .replaceAll('/.sprite/api.sock', join(dir, 'sprite', 'api.sock'))
    .replaceAll('/.fly/run/resolv.conf', join(dir, 'flyrun', 'resolv.conf'))
    .replaceAll('/etc/resolv.conf', join(dir, 'resolv.conf'))
    .replace(/^exec \/usr\/local\/bin\/node .*$/m, `echo EXEC > ${join(dir, 'ran')}`);
  writeFileSync(join(dir, 'wrapper.sh'), script);
  const r = spawnSync('/bin/sh', [join(dir, 'wrapper.sh')], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  const sock = join(dir, 'sprite', 'api.sock');
  return {
    status: r.status ?? -1,
    stderr: r.stderr,
    ruleset: existsSync(join(dir, 'ruleset')) ? readFileSync(join(dir, 'ruleset'), 'utf8') : '',
    ran: existsSync(join(dir, 'ran')) ? readFileSync(join(dir, 'ran'), 'utf8').trim() : '',
    sockMode: existsSync(sock) ? (statSync(sock).mode & 0o777).toString(8) : '',
    resolv: { link: lstatSync(join(dir, 'resolv.conf')).isSymbolicLink(), body: readFileSync(join(dir, 'resolv.conf'), 'utf8') },
  };
}
