import { createHash } from 'node:crypto';
import { CONNECTION_CLI_INSTALL_STEP, HARNESS_INSTALL_STEP } from '../harness-pins.js';
import { AGENT_COMMAND, RUN_FOLDER_COMMAND } from '../workspace/wire.js';
import { SPRITE_BOOT_DIR } from './boot-key.js';
import type { SpritesApi } from './sprites-api.js';

/**
 * What `deploy` runs as root on a new release template, with the person's org
 * login, before its checkpoint (docs/system/self-hosted-cloud.md §21.3). Every
 * workspace forks that checkpoint, so this is the Sprites counterpart of the
 * workspace image's Dockerfile:
 *
 * - nftables, strace and the uids: `sideboard` 10001, `agent` 10002, `egress`
 *   10003, `sbgw` 10004 (the gateway route), `sideboard-run` 10020 (a prompt
 *   run's approved command), group `sbsvc` (sideboard and egress);
 * - the pinned `claude` and `codex` (harness-pins.ts), over the default image's;
 * - the workspace bundle at `/app`, from an archive whose SHA-256 the release
 *   pins (T10); a mismatch stops the setup;
 * - the two sudo rules the workspace host needs (the agent helper as `agent`,
 *   and root's fixed helper for a prompt run's files).
 *   Sprites run Ubuntu 26.04, whose sudo is sudo-rs: it refuses the `syslog`
 *   setting the Machines image's sudoers uses (measured in phase 3), so it is left out;
 * - `sideboard-rekey` and the supervisor as root-owned wrappers. The service's
 *   `sudo` resets the environment, so `SPRITE_NAME` does not survive it; the
 *   wrapper sets it from the hostname, which a Sprite boots with as its name
 *   (both measured in phase 3);
 * - the Sprite service `sideboard`, which starts the supervisor as root on
 *   every wake (Sprites restart services on wake; nothing in the VM can keep
 *   one from starting).
 *
 * Nothing here is a credential: the template is forked by every workspace.
 */

export type TemplateBundle = { path: string; sha256: string };

/**
 * The packages, as their own commands (review rerun): an `apt-get update && apt-get install` list
 * hid a failed update from `set -e`, so a template once reported ready with no nftables and every
 * workspace's supervisor then refused to start. The update is retried; the setup stops unless the
 * tools the supervisor runs exist afterwards.
 */
export const TEMPLATE_INSTALL_STEP = `for i in 1 2 3; do apt-get update -q >/tmp/apt-update.log 2>&1 && break; [ "$i" = 3 ] && { tail -5 /tmp/apt-update.log >&2; echo "apt-get update failed" >&2; exit 1; }; sleep 5; done
apt-get install -y -q --no-install-recommends nftables util-linux sudo strace >/tmp/apt-install.log 2>&1 || { tail -5 /tmp/apt-install.log >&2; echo "apt-get install failed" >&2; exit 1; }
for tool in nft setpriv visudo sudo; do command -v "$tool" >/dev/null || { echo "$tool is missing after the install" >&2; exit 1; }; done
`;

export function bundleDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function templateSetupScript(bundle: TemplateBundle): string {
  if (!/^[0-9a-f]{64}$/.test(bundle.sha256)) throw new Error('the bundle needs a pinned SHA-256');
  if (!/^\/[A-Za-z0-9/._-]+$/.test(bundle.path)) throw new Error('bad bundle path');
  return `set -eu
export DEBIAN_FRONTEND=noninteractive
echo "${bundle.sha256}  ${bundle.path}" | sha256sum -c - >/dev/null
${TEMPLATE_INSTALL_STEP}command -v strace >/dev/null || { echo "strace is missing after the install" >&2; exit 1; }
getent group sbsvc >/dev/null || groupadd --system --gid 10010 sbsvc
for spec in sideboard:10001:/nonexistent:/usr/sbin/nologin agent:10002:/work/home:/bin/bash egress:10003:/nonexistent:/usr/sbin/nologin sbgw:10004:/nonexistent:/usr/sbin/nologin sideboard-run:10020:/nonexistent:/usr/sbin/nologin; do
  IFS=: read -r name uid home shell <<EOF_SPEC
$spec
EOF_SPEC
  getent group "$name" >/dev/null || groupadd --system --gid "$uid" "$name"
  id -u "$name" >/dev/null 2>&1 || useradd --system --uid "$uid" --gid "$name" --home-dir "$home" --shell "$shell" "$name"
done
usermod -aG sbsvc sideboard && usermod -aG sbsvc egress
# mise's installed binary, not its shim (first on PATH on a Sprite, and it needs mise's env); else whatever node is on PATH.
NODE="$(ls -d /usr/local/share/mise/installs/node/*/bin/node 2>/dev/null | sort -V | tail -1)"; [ -n "$NODE" ] || NODE="$(command -v node)"
[ "$NODE" = /usr/local/bin/node ] || ln -sf "$(readlink -f "$NODE")" /usr/local/bin/node
${HARNESS_INSTALL_STEP}${CONNECTION_CLI_INSTALL_STEP}rm -rf /app && mkdir -p /app && tar -xzf "${bundle.path}" -C /app && chown -R root:root /app && chmod -R go-w /app
test -f /app/dist/service.js && test -f /app/dist/sprites-supervisor.js && test -f /app/dist/rekey.js && test -f /app/dist/run-folder.js
mkdir -p /work "${SPRITE_BOOT_DIR}" && chmod 0755 /work "${SPRITE_BOOT_DIR}"
printf '%s\\n' 'Defaults:sideboard !use_pty, !lecture, env_reset' 'sideboard ALL=(agent) NOPASSWD: ${AGENT_COMMAND.join(' ')}' 'sideboard ALL=(root) NOPASSWD: ${RUN_FOLDER_COMMAND.join(' ')}' > /etc/sudoers.d/sideboard
chmod 0440 /etc/sudoers.d/sideboard && visudo -cf /etc/sudoers.d/sideboard >/dev/null
(PATH=/usr/local/bin:/usr/bin:/bin; command -v git >/dev/null) || { echo "git not found" >&2; exit 1; }
# The rule is used here once, as the workspace host uses it: a template whose agents cannot start fails the deploy, not the first turn.
printf '%s\\n' '{"argv":["git","--version"],"env":{"PATH":"/usr/local/bin:/usr/bin:/bin"},"cwd":"/"}' | (cd / && setpriv --reuid=sideboard --regid=sideboard --clear-groups -- sudo -n -u agent -- ${AGENT_COMMAND.join(' ')}) >/dev/null || { echo "the workspace host cannot run commands as agent" >&2; exit 1; }
printf '#!/bin/sh\\nexec /usr/local/bin/node /app/dist/rekey.js "$@"\\n' > /usr/local/bin/sideboard-rekey
printf '#!/bin/sh\\nexport SPRITE_NAME="$(cat /proc/sys/kernel/hostname)"\\nexec /usr/local/bin/node --no-warnings /app/dist/sprites-supervisor.js\\n' > /usr/local/bin/sideboard-sprites-supervisor
chown root:root /usr/local/bin/sideboard-rekey /usr/local/bin/sideboard-sprites-supervisor && chmod 0755 /usr/local/bin/sideboard-rekey /usr/local/bin/sideboard-sprites-supervisor
SPRITE_ENV_SOCKET=/.sprite/api.sock /.sprite/bin/sprite-env services delete sideboard >/dev/null 2>&1 || true
SPRITE_ENV_SOCKET=/.sprite/api.sock /.sprite/bin/sprite-env services create sideboard --restart always -- sudo -n /usr/local/bin/sideboard-sprites-supervisor >/dev/null
rm -f "${bundle.path}"
echo template-ready
`;
}

const PART = 12 * 1024 * 1024;

/** Upload a bundle in parts through the files API, then assemble it as root; returns its SHA-256 for the setup to check. */
export async function uploadBundle(admin: SpritesApi, sprite: string, bytes: Buffer, path: string): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i * PART < bytes.length; i++) {
    const part = `${path}.part${String(i).padStart(3, '0')}`;
    await admin.writeFile(sprite, part, bytes.subarray(i * PART, (i + 1) * PART).toString('base64'), '0600');
    parts.push(part);
  }
  const r = await admin.exec(sprite, ['sh', '-c', `cat ${parts.join(' ')} | base64 -d > ${path} && rm -f ${parts.join(' ')}`], { user: 'root', timeoutMs: 120_000 });
  if (r.exitCode !== 0) throw new Error(`the bundle did not assemble on ${sprite}: ${r.stderr.slice(0, 200)}`);
  return bundleDigest(bytes);
}
