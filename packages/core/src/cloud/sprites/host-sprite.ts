import { SPRITE_CA_ENV } from '../workspace/sprites-supervisor.js';
import { ROUTER_PORT } from '../workspace/wire.js';
import { hostSpriteName, HOST_LINK_SERVICE, linkGrantId, stackLabel } from './naming.js';
import type { ServiceGrant, Sprite, SpritesApi } from './sprites-api.js';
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
 * Root, on every boot, before the host:
 * - the firewall for the host's and the connector's uids (`ct original` matches the service proxy's fake IPs and
 *   `sprite.internal` before the platform's DNAT, as on workspaces);
 * - the control socket closed to all but root;
 * - `/etc/resolv.conf` as a regular file in the root filesystem: the platform makes it a link into `/.fly/run`
 *   (measured), which the connector's launcher hides, so the child would lose DNS;
 * - then the launcher.
 */
export function hostWrapperScript(): string {
  const skuid = `{ ${HOST_UID}, ${CONNECTOR_UID} }`;
  return `#!/bin/sh
set -eu
DIAL="$(nft list table ip s2dial 2>/dev/null | sed -n 's/.*dnat to 127\\.0\\.0\\.1:\\([0-9]*\\).*/\\1/p' | head -1)"
# Built here, not in a \${DIAL:+…} expansion: the uid set's braces would end that expansion early (it did once).
DIAL_RULE=""
[ -z "$DIAL" ] || DIAL_RULE="meta skuid ${skuid} ip daddr 127.0.0.1 tcp dport $DIAL counter drop"
nft -f - <<EOF_NFT
table inet sideboard-host {}
delete table inet sideboard-host
table inet sideboard-host {
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid ${skuid} ct original ip daddr 198.18.0.0/15 counter drop
    meta skuid ${skuid} ip6 daddr fdaa::/16 counter drop
    \$DIAL_RULE
  }
}
EOF_NFT
chmod 0600 /.sprite/api.sock 2>/dev/null || true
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

/**
 * Root, at `deploy` (and each upgrade): the bundle checked, the uids, the dirs, the wrapper and its tools, and
 * what S3b's connector needs. Idempotent. Nothing is installed at run time.
 */
export function hostSetupScript(bundle: { path: string; sha256: string }): string {
  if (!/^[0-9a-f]{64}$/.test(bundle.sha256)) throw new Error('the host bundle needs a pinned SHA-256');
  if (!/^\/[A-Za-z0-9/._-]+$/.test(bundle.path)) throw new Error('bad bundle path');
  const b64 = (s: string) => Buffer.from(s).toString('base64');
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
NODE="$(ls -d /usr/local/share/mise/installs/node/*/bin/node 2>/dev/null | sort -V | tail -1)"; [ -n "$NODE" ] || NODE="$(command -v node)"
[ "$NODE" = /usr/local/bin/node ] || ln -sf "$(readlink -f "$NODE")" /usr/local/bin/node
rm -rf ${HOST_APP_DIR}.next && mkdir -p ${HOST_APP_DIR}.next && tar -xzf "${bundle.path}" -C ${HOST_APP_DIR}.next
test -f ${HOST_APP_DIR}.next/dist/index.js
chown -R root:root ${HOST_APP_DIR}.next && chmod -R go-w ${HOST_APP_DIR}.next
rm -rf ${HOST_APP_DIR}.prev && { [ ! -d ${HOST_APP_DIR} ] || mv ${HOST_APP_DIR} ${HOST_APP_DIR}.prev; } && mv ${HOST_APP_DIR}.next ${HOST_APP_DIR}
mkdir -p ${HOST_DATA_DIR} && chown ${HOST_USER}:${HOST_USER} ${HOST_DATA_DIR} && chmod 0700 ${HOST_DATA_DIR}
mkdir -p /etc/sideboard ${LIB} && chmod 0700 /etc/sideboard && chmod 0755 ${LIB}
# S3b's connector: its launcher and its one sudoers rule, from a bundle that carries them; otherwise neither.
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
echo ${b64(hostWrapperScript())} | base64 -d > ${WRAPPER}
echo ${b64(hostLauncherScript())} | base64 -d > ${LIB}/launch.cjs
echo ${b64(hostEnvToolScript())} | base64 -d > ${LIB}/env.cjs
chown root:root ${WRAPPER} ${LIB}/launch.cjs ${LIB}/env.cjs && chmod 0755 ${WRAPPER} && chmod 0644 ${LIB}/launch.cjs ${LIB}/env.cjs
[ -f ${HOST_ENV_PATH} ] || { printf '{"version":0,"env":{},"secrets":{}}' > ${HOST_ENV_PATH}; chmod 0400 ${HOST_ENV_PATH}; }
rm -f "${bundle.path}" /tmp/sideboard-host-setup.sh
echo host-ready
`;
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

const sameGrant = (a: ServiceGrant, b: ServiceGrant) => a.service === b.service && a.sourceLabels.join(',') === b.sourceLabels.join(',') && a.targetLabels.join(',') === b.targetLabels.join(',');

/** Create the link grant, or replace one with the right id but other labels. Org login only. */
export async function ensureLinkGrant(admin: SpritesApi, stack: string): Promise<'created' | 'replaced' | 'kept'> {
  const want = linkGrant(stack);
  const have = (await admin.listGrants()).find((g) => g.id === want.id);
  if (have && sameGrant(have, want)) return 'kept';
  if (have) await admin.deleteGrant(have.service, have.id);
  await admin.createGrant(want);
  return have ? 'replaced' : 'created';
}

/** Whether a grant names this stack's host: by its built-in name label, or by any label the host carries. */
function namesHost(g: ServiceGrant, host: Sprite | null, stack: string): boolean {
  const labels = [`sprite.sprite:${hostSpriteName(stack)}`, ...(host?.labels ?? [])];
  return g.targetLabels.length > 0 && g.targetLabels.every((l) => labels.includes(l));
}

/**
 * `status` on the host Sprite (§21.24): one line per problem. The vault is safe
 * only while the host has no checkpoint and never suspends; nothing but the
 * one link grant may name it; its URL stays private with nothing behind it.
 */
export async function hostPosture(admin: SpritesApi, stack: string): Promise<string[]> {
  const name = hostSpriteName(stack);
  const host = await admin.getSprite(name);
  if (!host) return [`The cloud host Sprite ${name} does not exist.`];
  const problems: string[] = [];
  if (host.config.autoIdle !== false) problems.push(`${name} would sleep when idle (auto_idle ${JSON.stringify(host.config.autoIdle)}); the host must stay running, so it never has a suspend image.`);
  if (host.url.auth !== 'sprite' || host.url.privateAccess !== 'admins') problems.push(`${name}'s URL is ${host.url.auth}/${host.url.privateAccess}; it must stay sprite/admins (T14).`);
  if (host.labels.length > 0) problems.push(`${name} carries labels (${host.labels.join(', ')}); the host carries none, so no connector or grant by label reaches it.`);
  const checkpoints = await admin.listCheckpoints(name);
  if (checkpoints.length > 0) problems.push(`${name} has ${checkpoints.length} checkpoint(s) (${checkpoints.map((c) => c.id).join(', ')}): a checkpoint holds the vault's disk and key. Delete them (Lock does).`);
  const extra = (await admin.listServices(name)).filter((s) => s.name !== 'http' && s.name !== HOST_LINK_SERVICE);
  if (extra.length > 0) problems.push(`${name} runs services Sideboard did not define: ${extra.map((s) => s.name).join(', ')}.`);
  const want = linkGrant(stack);
  const grants = await admin.listGrants();
  for (const g of grants) {
    if (g.id === want.id && g.service === want.service) {
      if (!sameGrant(g, want)) problems.push(`The link grant ${g.id} admits ${g.sourceLabels.join('+')} to ${g.targetLabels.join('+')}; deploy recreates it.`);
    } else if (namesHost(g, host, stack)) problems.push(`Grant ${g.id} (${g.service}) names the cloud host; only ${want.id} may. Delete it if it is not yours (T15).`);
  }
  if (!grants.some((g) => g.id === want.id)) problems.push(`The link grant ${want.id} is missing; workspaces cannot reach the host (deploy --workspaces creates it).`);
  return problems;
}
