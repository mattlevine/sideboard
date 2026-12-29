import { SPRITE_CA_ENV } from '../workspace/sprites-supervisor.js';
import { ROUTER_PORT } from '../workspace/wire.js';
import { automationLabel, automationLinkGrantId, hostSpriteName, HOST_LINK_SERVICE, linkGrantId, stackLabel } from './naming.js';
import type { ServiceGrant, Sprite, SpritesApi } from './sprites-api.js';
import { HARNESS_INSTALL_STEP } from '../harness-pins.js';
import { TEMPLATE_INSTALL_STEP } from './template-setup.js';

/**
 * The cloud host as a Sprite (docs/system/self-hosted-cloud.md §21.24).
 *
 * - **`<stack>-host`**, created by the Mac with the person's login: `auto_idle:
 *   false` (it never sleeps, so it never has a suspend image), URL
 *   `sprite`/`admins`, no labels (no connector or grant by label reaches it),
 *   and outside `<stack>-ws-`, so no stack token can touch it.
 * - **Setup, as root**, to the cloud host image's layout (apps/cloud-host/Dockerfile):
 *   the `apps/cloud-host` bundle at `/app` (its SHA-256 checked first), uid
 *   `sideboard` 10001 (never `sprite`, which has passwordless sudo), `/data`
 *   0700 `sideboard`, `/etc/sideboard` 0700 root, and what S3b's connector
 *   needs (§21.24b): uid `connector` 10004, the original sudo, its launcher and
 *   its one sudoers rule.
 * - **The `link` service** runs `sudo -n sideboard-host` on every boot: it
 *   reinstalls the nftables rules a cold start loses (the host's and the
 *   connector's uids reach nothing in `198.18.0.0/15`: the control API could
 *   suspend or checkpoint the host), closes the control socket to everyone but
 *   root, makes `/etc/resolv.conf` a regular file, and starts the host as
 *   `sideboard` with the env from `/etc/sideboard/host-env.json` (0400 root).
 *   Its endpoint is TCP 8791: the router, which workspaces reach through the
 *   one grant `<stack>-link`.
 * - **No credential in a service env**: the API returns that in plain text, and
 *   a checkpoint holds it. The host never has a checkpoint (status checks).
 */

/** The host's uid and its app path match the cloud host image: S3b's launcher and sudoers name them. */
export const HOST_UID = 10001;
export const HOST_USER = 'sideboard';
export const HOST_APP_DIR = '/app';
export const HOST_DATA_DIR = '/data';
export const HOST_ENV_PATH = '/etc/sideboard/host-env.json';
const LIB = '/usr/local/lib/sideboard-host';
const WRAPPER = '/usr/local/bin/sideboard-host';

/**
 * S3b's connector child (#627: apps/cloud-host/connector-launch.sh, cloud/host/connector-launch.ts), as the host
 * image provides it: uid `connector` 10004, one root-owned launcher the host may run through `sudo -n -C 4` and
 * nothing else, and the child's entry in the bundle. The launcher and sudoers come with a bundle that carries
 * `connector-launch.sh`; a bundle without it gets neither, so nothing stale can run.
 */
export const CONNECTOR_UID = 10004;
export const CONNECTOR_USER = 'connector';
export const CONNECTOR_LAUNCH = '/usr/local/bin/sideboard-connector-launch';
export const CONNECTOR_SUDOERS_PATH = '/etc/sudoers.d/sideboard-connector';
export const CONNECTOR_SUDOERS = [`Defaults!${CONNECTOR_LAUNCH} closefrom_override`, `Defaults!${CONNECTOR_LAUNCH} !requiretty`, `${HOST_USER} ALL=(root) NOPASSWD: ${CONNECTOR_LAUNCH} ""`];

/**
 * What the platform assigned the host Sprite at create, recorded on this Mac (`stack.sprites.hostBirth`): its
 * creation time and its `*.sprites.app` URL, whose suffix is random. A later Sprite of the same name matches
 * neither, so the name alone never makes a Sprite this stack's host (review 2).
 */
export type HostBirth = { createdAt: number; url: string | null; stack?: string; org?: string };
export const birthOf = (s: Sprite): HostBirth => ({ createdAt: s.createdAt, url: s.publicUrl ?? null });
export const sameBirth = (a: HostBirth | undefined, s: Sprite): boolean => !!a && a.createdAt > 0 && a.createdAt === s.createdAt && a.url === (s.publicUrl ?? null);

/** A stack, by its name and its Sprites org: the key every ownership proof must carry (fifth review). */
export type StackKey = { stack: string; org: string };
/**
 * What this Mac recorded, each entry keyed by stack and org (state.json `stack.sprites`): the host's birth (written
 * at its create), a completed `deploy --workspaces` (`deployedFor`, at its cutover), a destroy it began once
 * ownership was proven (`destroying`). Nothing else is proof: not `lockedAt`, not a refusal, not `cloud init`.
 */
export type OwnershipRecord = { birth?: HostBirth; deployedFor?: StackKey; destroying?: StackKey };
export type Ownership =
  | { may: true; via: 'host' | 'deploy-record' | 'host-record' | 'teardown'; detail: string }
  | { may: false; why: 'not-this-macs-host' | 'record-for-another-stack' | 'no-record'; detail: string };

/**
 * The one decision: may this Mac change this stack's resources on Sprites (its host, workspaces, grant, checkpoints,
 * connectors, spend caps)? `host` is a fresh read of `<stack>-host`, or null when it does not exist.
 * - A host that exists is this stack's only if this Mac's birth record names this stack and org and matches it.
 * - With no host, only a record for this exact stack and org counts: a completed deploy, the host's birth (its
 *   delete was this Mac's), or a destroy this Mac began.
 * - A record for another stack or org (`cloud init` of another stack on this Mac) proves nothing here and is kept.
 */
export function stackOwnership(key: StackKey, record: OwnershipRecord, host: Sprite | null): Ownership {
  const keyed = (k: { stack?: string; org?: string } | undefined) => !!k && k.stack === key.stack && k.org === key.org;
  const entries = [record.birth, record.deployedFor, record.destroying].filter(Boolean) as { stack?: string; org?: string }[];
  const elsewhere = entries.length > 0 && !entries.some(keyed);
  const other = elsewhere ? entries.find((e) => !keyed(e)) : undefined;
  const otherText = `this Mac's Sprites record is for stack ${JSON.stringify(other?.stack ?? '?')} in org ${JSON.stringify(other?.org ?? '?')}, not ${key.stack} in ${key.org}`;
  const name = hostSpriteName(key.stack);
  if (host) {
    if (keyed(record.birth) && sameBirth(record.birth, host)) return { may: true, via: 'host', detail: `${name} is the Sprite this Mac created` };
    if (elsewhere) return { may: false, why: 'record-for-another-stack', detail: otherText };
    return { may: false, why: 'not-this-macs-host', detail: `${name} is not the Sprite this Mac created (its creation time or URL differ, or this Mac has no record of creating it)` };
  }
  if (keyed(record.deployedFor)) return { may: true, via: 'deploy-record', detail: `this Mac deployed ${key.stack} in ${key.org}` };
  if (keyed(record.birth)) return { may: true, via: 'host-record', detail: `this Mac created ${name} in ${key.org}` };
  if (keyed(record.destroying)) return { may: true, via: 'teardown', detail: `this Mac began destroying ${key.stack} in ${key.org}` };
  if (elsewhere) return { may: false, why: 'record-for-another-stack', detail: otherText };
  return { may: false, why: 'no-record', detail: `${name} does not exist and this Mac has no record of deploying ${key.stack} there (org ${key.org})` };
}

/** `stackOwnership` with a fresh read of the host (bounded by `capMs` when given). A failed read throws. */
export async function readStackOwnership(api: SpritesApi, key: StackKey, record: OwnershipRecord, opts?: { capMs?: number }): Promise<Ownership> {
  return stackOwnership(key, record, await api.getSprite(hostSpriteName(key.stack), opts));
}

/**
 * Delete the stack's link grants (`<stack>-link` and the automations' on `link`), each only if it names this stack's
 * host Sprite; a same-id grant that targets another Sprite is not this stack's and is left. For `cutLink` and
 * `deleteApp` alike, each after `stackOwnership` allowed the change. True when no grant of ours is left; false when
 * one could not be read or deleted.
 */
export async function deleteLinkGrant(api: SpritesApi, stack: string): Promise<boolean> {
  const results = [await deleteGrantOfHost(api, stack, linkGrant(stack)), await deleteGrantOfHost(api, stack, automationLinkGrant(stack))];
  return results.every(Boolean);
}

async function deleteGrantOfHost(api: SpritesApi, stack: string, g: ServiceGrant): Promise<boolean> {
  const have = await api.listGrants().then(
    (all) => all.find((x) => x.service === g.service && x.id === g.id),
    () => 'unread' as const,
  );
  if (have === 'unread') return false;
  if (!have || !have.targetLabels.includes(`sprite.sprite:${hostSpriteName(stack)}`)) return true;
  return api.deleteGrant(g.service, g.id).then(
    () => true,
    (err: unknown) => (err as { status?: number }).status === 404,
  );
}

/** Caps, not reservations: CPU and memory are billed on use (§21.24 measured ~0.6 GiB in use). */
export const HOST_SPRITE_CONFIG: Sprite['config'] = { autoIdle: false, maxRamGb: 2, maxCpus: 2 };

/** The `link` service's description carries what `deploy` installed, so `status` reads it without waking or exec. */
export function linkDescription(release: string, image: string): string {
  return `Sideboard cloud host router: pinned TLS 1.3 with a per-boot client key (release=${release} image=${image})`;
}

export function parseLinkDescription(d: string | undefined): { release: string; image: string } | null {
  const m = /release=(\S+) image=(\S+)\)$/.exec(d ?? '');
  return m ? { release: m[1]!, image: m[2]! } : null;
}

/**
 * Root, on every boot, before the host. Each step fails closed: if it cannot be done, the host does not start.
 * - the firewall for the host's and the connector's uids, on both sides of each platform DNAT (review 3): the
 *   service proxy and `sprite.internal` (198.18.0.0/15, DNATed by `s2dial` to 127.0.0.1:<port>) and 6PN
 *   (fdaa::/16, DNATed by `s2fly` to [::1]:<port> before this hook sees it). `ct original` matches the address
 *   before the DNAT; the loopback port rule matches it after. `s2dial` must be there (it always is, measured);
 *   `s2fly`, when it is there, must name its port;
 * - the control socket closed to all but root, and checked (review 4);
 * - `/etc/resolv.conf` as a regular file in the root filesystem: the platform makes it a link into `/.fly/run`
 *   (measured), which the connector's launcher hides, so the child would lose DNS;
 * - then the launcher.
 */
export function hostWrapperScript(): string {
  const skuid = `{ ${HOST_UID}, ${CONNECTOR_UID} }`;
  return `#!/bin/sh
set -eu
die() { echo "sideboard-host: $*; the host does not start" >&2; exit 1; }
TABLES="$(nft list tables)" || die "nft cannot list the platform's tables"
DIAL="$(nft list table ip s2dial | sed -n 's/.*dnat to 127\\.0\\.0\\.1:\\([0-9]*\\).*/\\1/p' | head -1)" || die "the platform's s2dial table cannot be read"
[ -n "$DIAL" ] || die "the platform's s2dial table names no loopback port (sprite.internal cannot be fenced)"
FLY_RULE=""
if printf '%s\\n' "$TABLES" | grep -q '^table ip6 s2fly$'; then
  FLY="$(nft list table ip6 s2fly | sed -n 's/.*dnat to \\[::1\\]:\\([0-9]*\\).*/\\1/p' | head -1)" || die "the platform's s2fly table cannot be read"
  [ -n "$FLY" ] || die "the platform's s2fly table names no loopback port (6PN cannot be fenced)"
  # Built here, not in a \${…:+…} expansion: the uid set's braces would end that expansion early (it did once).
  FLY_RULE="meta skuid ${skuid} ip6 daddr ::1 tcp dport $FLY counter drop"
fi
nft -f - <<EOF_NFT || die "the firewall did not load"
table inet sideboard-host {}
delete table inet sideboard-host
table inet sideboard-host {
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid ${skuid} ct original ip daddr 198.18.0.0/15 counter drop
    meta skuid ${skuid} ip daddr 127.0.0.1 tcp dport $DIAL counter drop
    meta skuid ${skuid} ct original ip6 daddr fdaa::/16 counter drop
    meta skuid ${skuid} ip6 daddr fdaa::/16 counter drop
    \$FLY_RULE
  }
}
EOF_NFT
nft list table inet sideboard-host >/dev/null || die "the firewall is not in place"
[ -e /.sprite/api.sock ] || die "the control socket /.sprite/api.sock is not there to close"
chmod 0600 /.sprite/api.sock || die "the control socket could not be closed"
case "$(ls -ld /.sprite/api.sock)" in ?rw-------*) ;; *) die "the control socket is still open to others" ;; esac
if [ -s /.fly/run/resolv.conf ] && { [ -L /etc/resolv.conf ] || ! cmp -s /.fly/run/resolv.conf /etc/resolv.conf; }; then
  cp /.fly/run/resolv.conf /etc/resolv.conf.sb && chmod 0644 /etc/resolv.conf.sb && mv -f /etc/resolv.conf.sb /etc/resolv.conf
fi
exec /usr/local/bin/node --no-warnings ${LIB}/launch.cjs
`;
}

/**
 * The launcher (root): drops to `sideboard` with no supplementary groups and hands
 * the host its env. Not `no_new_privs`: the host reaches S3b's connector launcher
 * through setuid `sudo` (`sudo -n -C 4`), which no_new_privs would make fail; the
 * image runs the host the same way. Its sudo rights are that one rule. `sudo` reset the environment, so the
 * platform's egress CA paths are set here (§21.22 item 9), each only if the file
 * exists: a Sprite with no network policy has no egress proxy and no CA (measured
 * on the host Sprite, SP-e fixture run 2), and Node warns on a missing one.
 */
export function hostLauncherScript(): string {
  return `'use strict';
const fs = require('fs');
const { spawn } = require('child_process');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(HOST_ENV_PATH)}, 'utf8'));
const ca = Object.fromEntries(Object.entries(${JSON.stringify(SPRITE_CA_ENV)}).filter(([, p]) => fs.existsSync(p)));
const env = { PATH: '/usr/local/bin:/usr/bin:/bin', NODE_ENV: 'production', HOME: ${JSON.stringify(HOST_DATA_DIR)}, ...ca, ...cfg.env, ...cfg.secrets, SIDEBOARD_CLOUD_DATA_DIR: ${JSON.stringify(HOST_DATA_DIR)} };
const child = spawn('setpriv', ['--reuid=${HOST_USER}', '--regid=${HOST_USER}', '--clear-groups', '--', '/usr/local/bin/node', '--no-warnings', ${JSON.stringify(`${HOST_APP_DIR}/dist/index.js`)}], { env, stdio: 'inherit' });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 1));
`;
}

/**
 * The env file's one writer (root): `names`, `env`, or `apply <patch>`, which
 * merges `{secrets, unset, env}` from a patch file, deletes the patch, bumps
 * the version and prints it. Secret values only ever travel Mac → Sprite.
 */
export function hostEnvToolScript(): string {
  return `'use strict';
const fs = require('fs');
const P = ${JSON.stringify(HOST_ENV_PATH)};
const read = () => { try { return JSON.parse(fs.readFileSync(P, 'utf8')); } catch { return { version: 0, env: {}, secrets: {} }; } };
const [cmd, patchPath] = process.argv.slice(2);
const cur = read();
if (cmd === 'names') { process.stdout.write(JSON.stringify({ version: cur.version, names: Object.keys(cur.secrets) })); process.exit(0); }
if (cmd === 'env') { process.stdout.write(JSON.stringify({ version: cur.version, env: cur.env })); process.exit(0); }
if (cmd !== 'apply' || !/^\\/tmp\\/sb-host-patch-[0-9a-f]{16}\\.json$/.test(patchPath || '')) { process.stderr.write('usage: names | env | apply /tmp/sb-host-patch-<hex>.json\\n'); process.exit(2); }
let patch;
try { patch = JSON.parse(fs.readFileSync(patchPath, 'utf8')); } finally { fs.rmSync(patchPath, { force: true }); }
const next = { version: cur.version + 1, env: { ...cur.env, ...(patch.env || {}) }, secrets: { ...cur.secrets, ...(patch.secrets || {}) } };
for (const k of patch.unset || []) delete next.secrets[k];
const tmp = P + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o400 });
fs.renameSync(tmp, P);
process.stdout.write(JSON.stringify({ version: next.version }));
`;
}

/** The bundle an installed `/app` came from, so a repeated switch keeps the right one to go back to. */
const APP_MARKER = '.sideboard-bundle';
const PREV = `${HOST_APP_DIR}.prev`;
const NEXT = `${HOST_APP_DIR}.next`;

function checkBundle(bundle: { path: string; sha256: string }): void {
  if (!/^[0-9a-f]{64}$/.test(bundle.sha256)) throw new Error('the host bundle needs a pinned SHA-256');
  if (!/^\/[A-Za-z0-9/._-]+$/.test(bundle.path)) throw new Error('bad bundle path');
}

/** The bundle checked, the uids, the tools and the harness CLIs, and the bundle unpacked beside what runs. */
function stageLines(bundle: { path: string; sha256: string }): string {
  return `set -eu
export DEBIAN_FRONTEND=noninteractive
echo "${bundle.sha256}  ${bundle.path}" | sha256sum -c - >/dev/null
${TEMPLATE_INSTALL_STEP}# The original sudo: a Sprite's /usr/bin/sudo is sudo-rs (measured), which lacks -C and closefrom_override (S3b).
SUDO_WS="$(update-alternatives --list sudo 2>/dev/null | grep -v cargo | head -1)"
[ -n "$SUDO_WS" ] || { echo "the original sudo is not installed" >&2; exit 1; }
update-alternatives --set sudo "$SUDO_WS" >/dev/null
/usr/bin/sudo --version | head -1 | grep -q '^Sudo version 1\\.' || { echo "/usr/bin/sudo is not the original sudo" >&2; exit 1; }
[ -u "$(readlink -f /usr/bin/sudo)" ] || { echo "/usr/bin/sudo is not setuid root" >&2; exit 1; }
for tool in setpriv unshare nsenter mount umount mknod awk visudo; do command -v "$tool" >/dev/null || { echo "$tool is missing after the install" >&2; exit 1; }; done
[ -x /usr/bin/env ] && [ -x /bin/sh ] || { echo "/usr/bin/env or /bin/sh is missing" >&2; exit 1; }
for d in /tmp /dev /proc /sys; do [ -d "$d" ] || { echo "$d is missing" >&2; exit 1; }; done
# The uids, as the image has them: no login, no supplementary groups.
for spec in ${HOST_USER}:${HOST_UID}:${HOST_DATA_DIR} ${CONNECTOR_USER}:${CONNECTOR_UID}:/nonexistent; do
  IFS=: read -r name uid home <<EOF_SPEC
$spec
EOF_SPEC
  getent group "$name" >/dev/null || groupadd --system --gid "$uid" "$name"
  id -u "$name" >/dev/null 2>&1 || useradd --system --uid "$uid" --gid "$name" --no-create-home --home-dir "$home" --shell /usr/sbin/nologin "$name"
  [ "$(id -u "$name"):$(id -g "$name"):$(id -G "$name")" = "$uid:$uid:$uid" ] || { echo "$name is not $uid:$uid with no other groups" >&2; exit 1; }
done
${envToolLines()}${HARNESS_INSTALL_STEP}rm -rf ${NEXT} && mkdir -p ${NEXT} && tar -xzf "${bundle.path}" -C ${NEXT}
test -f ${NEXT}/dist/index.js
printf '%s' '${bundle.sha256}' > ${NEXT}/${APP_MARKER}
chown -R root:root ${NEXT} && chmod -R go-w ${NEXT}
`;
}

/** S3b's connector launcher and sudoers rule, to match the bundle now at `/app`. */
function connectorLines(): string {
  return `# S3b's connector: its launcher and its one sudoers rule, from a bundle that carries them; otherwise neither.
if [ -f ${HOST_APP_DIR}/connector-launch.sh ]; then
  test -f ${HOST_APP_DIR}/dist/connector-child.cjs || { echo "the bundle has the connector launcher but no dist/connector-child.cjs" >&2; exit 1; }
  install -o root -g root -m 0755 ${HOST_APP_DIR}/connector-launch.sh ${CONNECTOR_LAUNCH}
  printf '%s\\n' ${CONNECTOR_SUDOERS.map((l) => `'${l}'`).join(' ')} > ${CONNECTOR_SUDOERS_PATH}.new
  chown root:root ${CONNECTOR_SUDOERS_PATH}.new && chmod 0440 ${CONNECTOR_SUDOERS_PATH}.new
  visudo -cf ${CONNECTOR_SUDOERS_PATH}.new >/dev/null || { rm -f ${CONNECTOR_SUDOERS_PATH}.new; echo "the connector's sudoers rule does not parse" >&2; exit 1; }
  mv -f ${CONNECTOR_SUDOERS_PATH}.new ${CONNECTOR_SUDOERS_PATH}
  echo "connector: launcher and sudoers installed"
else
  rm -f ${CONNECTOR_LAUNCH} ${CONNECTOR_SUDOERS_PATH}
  echo "connector: not in this bundle"
fi
`;
}

/**
 * The staged bundle moved into place, with its wrapper and tools. The install it replaces stays at `/app.prev`
 * (with its wrapper) to go back to; repeating this for the same bundle keeps that one.
 */
function switchLines(sha256: string): string {
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  return `if [ "$(cat ${HOST_APP_DIR}/${APP_MARKER} 2>/dev/null || true)" = "${sha256}" ]; then
  rm -rf ${NEXT}
else
  test -f ${NEXT}/dist/index.js || { echo "no staged bundle to switch to" >&2; exit 1; }
  if [ -d ${HOST_APP_DIR} ]; then
    rm -rf ${PREV}
    for f in ${WRAPPER} ${LIB}/launch.cjs; do [ ! -f "$f" ] || cp -p "$f" "${LIB}/$(basename "$f").prev"; done
    mv ${HOST_APP_DIR} ${PREV}
  fi
  mv ${NEXT} ${HOST_APP_DIR}
fi
mkdir -p ${HOST_DATA_DIR} && chown ${HOST_USER}:${HOST_USER} ${HOST_DATA_DIR} && chmod 0700 ${HOST_DATA_DIR}
${connectorLines()}echo ${b64(hostWrapperScript())} | base64 -d > ${WRAPPER}
echo ${b64(hostLauncherScript())} | base64 -d > ${LIB}/launch.cjs
chown root:root ${WRAPPER} ${LIB}/launch.cjs && chmod 0755 ${WRAPPER} && chmod 0644 ${LIB}/launch.cjs
`;
}

/**
 * Root, at `createMachine`: everything a new host needs, in one run. Idempotent. Nothing is installed at run time.
 */
export function hostSetupScript(bundle: { path: string; sha256: string }): string {
  checkBundle(bundle);
  return `${stageLines(bundle)}${switchLines(bundle.sha256)}rm -f "${bundle.path}" /tmp/sideboard-host-setup.sh
echo host-ready
`;
}

/** Root, `upgrade`'s first half: the next bundle unpacked at `/app.next`. The running host is not touched. */
export function hostStageScript(bundle: { path: string; sha256: string }): string {
  checkBundle(bundle);
  return `${stageLines(bundle)}rm -f "${bundle.path}" /tmp/sideboard-host-setup.sh
echo host-staged
`;
}

/** Root, `upgrade`'s second half, just before the restart. */
export function hostSwitchScript(sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('the host bundle needs a pinned SHA-256');
  return `set -eu
${switchLines(sha256)}rm -f /tmp/sideboard-host-setup.sh
echo host-active
`;
}

/**
 * Root: back to the install `hostSwitchScript` replaced, when the new one (`sha256`) did not come up. A switch that
 * stopped before it moved anything leaves the old install in place, so this moves nothing: never back past it.
 */
export function hostRevertScript(sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('the host bundle needs a pinned SHA-256');
  return `set -eu
back() {
  mv ${PREV} ${HOST_APP_DIR}
  for f in ${WRAPPER} ${LIB}/launch.cjs; do p="${LIB}/$(basename "$f").prev"; [ ! -f "$p" ] || cp -p "$p" "$f"; done
}
if [ ! -d ${HOST_APP_DIR} ]; then
  back
elif [ "$(cat ${HOST_APP_DIR}/${APP_MARKER} 2>/dev/null || true)" = "${sha256}" ]; then
  test -f ${PREV}/dist/index.js || { echo "there is no previous install to go back to" >&2; exit 1; }
  rm -rf ${NEXT} && mv ${HOST_APP_DIR} ${NEXT}
  back
  rm -rf ${NEXT}
fi
${connectorLines()}rm -f /tmp/sideboard-host-setup.sh
echo host-reverted
`;
}

/** The env tool and its file (root only), shared by `createApp` (before any secret is set, review 1) and the setup. */
function envToolLines(): string {
  return `NODE="$(ls -d /usr/local/share/mise/installs/node/*/bin/node 2>/dev/null | sort -V | tail -1)"; [ -n "$NODE" ] || NODE="$(command -v node)"
[ "$NODE" = /usr/local/bin/node ] || ln -sf "$(readlink -f "$NODE")" /usr/local/bin/node
mkdir -p /etc/sideboard ${LIB} && chmod 0700 /etc/sideboard && chmod 0755 ${LIB}
echo ${Buffer.from(hostEnvToolScript()).toString('base64')} | base64 -d > ${LIB}/env.cjs
chown root:root ${LIB}/env.cjs && chmod 0644 ${LIB}/env.cjs
[ -f ${HOST_ENV_PATH} ] || { printf '{"version":0,"env":{},"secrets":{}}' > ${HOST_ENV_PATH}; chmod 0400 ${HOST_ENV_PATH}; }
`;
}

/** Root, at `createApp`: only the env tool and its empty file, so `deploy` can set secrets before the machine exists. */
export function hostEnvBootstrapScript(): string {
  return `set -eu
${envToolLines()}echo env-ready
`;
}

/** Root: whether the env tool, its file and node are in place (a create interrupted before the bootstrap has none). */
export function hostEnvCheckScript(): string {
  return `test -x /usr/local/bin/node && test -f ${LIB}/env.cjs && test -f ${HOST_ENV_PATH} && echo env-present`;
}

export const hostEnvTool = (cmd: 'names' | 'env' | 'apply', arg?: string): string[] => ['/usr/local/bin/node', `${LIB}/env.cjs`, cmd, ...(arg ? [arg] : [])];

/** The `link` service: the wrapper as root (through the default user's sudo), and the router's endpoint. */
export function linkService(release: string, image: string) {
  return { argv: ['sudo', '-n', WRAPPER], endpoint: { port: ROUTER_PORT, protocol: 'tcp' as const }, description: linkDescription(release, image) };
}

/** The one grant naming the host: every workspace of the stack, to `link` on exactly the host Sprite. */
export function linkGrant(stack: string): ServiceGrant {
  return { id: linkGrantId(stack), service: HOST_LINK_SERVICE, sourceLabels: [stackLabel(stack)], targetLabels: [`sprite.sprite:${hostSpriteName(stack)}`], description: `sideboard ${stack}: workspaces to the cloud host` };
}

/** Automation Sprites to the same `link`: a run that holds keys asks the host for them. */
export function automationLinkGrant(stack: string): ServiceGrant {
  return { ...linkGrant(stack), id: automationLinkGrantId(stack), sourceLabels: [automationLabel(stack)], description: `sideboard ${stack}: automation runs to the cloud host` };
}

const sameGrant = (a: ServiceGrant, b: ServiceGrant) => a.service === b.service && a.sourceLabels.join(',') === b.sourceLabels.join(',') && a.targetLabels.join(',') === b.targetLabels.join(',');

/**
 * Create the link grant, or replace one with the right id but other labels. With `automations`, their grant too;
 * without, a leftover one of theirs is removed. Returns what happened to the workspaces' grant. Org login only.
 */
export async function ensureLinkGrant(admin: SpritesApi, stack: string, opts: { automations?: boolean } = {}): Promise<'created' | 'replaced' | 'kept'> {
  const workspaces = await ensureGrant(admin, linkGrant(stack));
  if (opts.automations) await ensureGrant(admin, automationLinkGrant(stack));
  else if (!(await deleteGrantOfHost(admin, stack, automationLinkGrant(stack)))) throw new Error(`the grant ${automationLinkGrantId(stack)} could not be read or deleted`);
  return workspaces;
}

async function ensureGrant(admin: SpritesApi, want: ServiceGrant): Promise<'created' | 'replaced' | 'kept'> {
  // By service and id (review 11): a grant of another service may share the id, and is not ours to delete.
  const have = (await admin.listGrants()).find((g) => g.id === want.id && g.service === want.service);
  if (have && sameGrant(have, want)) return 'kept';
  if (have) await admin.deleteGrant(have.service, have.id);
  await admin.createGrant(want);
  return have ? 'replaced' : 'created';
}

/**
 * Whether a grant may admit something to this stack's host (review 5): every target label is one the host
 * carries, its own name label, or a built-in label that is not another Sprite's name (`sprite.cluster:default`
 * names every Sprite in the cluster, measured on the fake's model). A grant with no target labels names every
 * Sprite. Unknown built-ins count as naming the host: the audit errs toward a line, never toward silence.
 */
export function namesHost(g: ServiceGrant, host: Sprite | null, stack: string): boolean {
  const labels = [`sprite.sprite:${hostSpriteName(stack)}`, ...(host?.labels ?? [])];
  return g.targetLabels.every((l) => labels.includes(l) || (l.startsWith('sprite.') && !l.startsWith('sprite.sprite:')));
}

/**
 * `status` on the host Sprite (§21.24): one line per problem. The vault is safe
 * only while the host has no checkpoint and never suspends; nothing but the
 * one link grant may name it; its URL stays private with nothing behind it.
 */
export async function hostPosture(admin: SpritesApi, stack: string, mine?: { birth: HostBirth | undefined }): Promise<string[]> {
  const name = hostSpriteName(stack);
  const host = await admin.getSprite(name);
  if (!host) return [`The cloud host Sprite ${name} does not exist.`];
  // Ownership first (review 2): nothing below describes this stack's host if the Sprite is someone else's.
  if (mine && !sameBirth(mine.birth, host)) return [`${name} is not the Sprite this Mac created (its creation time or URL differ); Lock, deploy and destroy leave it alone.`];
  const problems: string[] = [];
  if (host.config.autoIdle !== false) problems.push(`${name} would sleep when idle (auto_idle ${JSON.stringify(host.config.autoIdle)}); the host must stay running, so it never has a suspend image.`);
  if (host.url.auth !== 'sprite' || host.url.privateAccess !== 'admins') problems.push(`${name}'s URL is ${host.url.auth}/${host.url.privateAccess}; it must stay sprite/admins (T14).`);
  if (host.labels.length > 0) problems.push(`${name} carries labels (${host.labels.join(', ')}); the host carries none, so no connector or grant by label reaches it.`);
  const checkpoints = await admin.listCheckpoints(name);
  if (checkpoints.length > 0) problems.push(`${name} has ${checkpoints.length} checkpoint(s) (${checkpoints.map((c) => c.id).join(', ')}): a checkpoint holds the vault's disk and key. Delete them (Lock does).`);
  const extra = (await admin.listServices(name)).filter((s) => s.name !== 'http' && s.name !== HOST_LINK_SERVICE);
  if (extra.length > 0) problems.push(`${name} runs services Sideboard did not define: ${extra.map((s) => s.name).join(', ')}.`);
  const want = linkGrant(stack);
  const ours = [want, automationLinkGrant(stack)];
  const grants = await admin.listGrants();
  for (const g of grants) {
    const mine = ours.find((o) => g.id === o.id && g.service === o.service);
    if (mine) {
      if (!sameGrant(g, mine)) problems.push(`The link grant ${g.id} admits ${g.sourceLabels.join('+')} to ${g.targetLabels.join('+')}; deploy recreates it.`);
    } else if (namesHost(g, host, stack)) problems.push(`Grant ${g.id} (${g.service}) names the cloud host; only ${want.id} may. Delete it if it is not yours (T15).`);
  }
  if (!grants.some((g) => g.id === want.id && g.service === want.service)) problems.push(`The link grant ${want.id} is missing; workspaces cannot reach the host (deploy --workspaces creates it).`);
  return problems;
}
