/**
 * What `deploy` runs as root on a release's automation template
 * (docs/system/cloud-automations-sandbox.md): `python3`, the Vercel CLI at the
 * Mac's version, the command runner, the `osascript` stand-in and the run user.
 * Unlike a workspace's template it installs no harness, removes any the default
 * image ships, and defines no service: the cloud host runs each firing over
 * exec. Nothing here is a credential.
 */
import { HARNESS_CLIS, HARNESS_PREFIX, HARNESS_REGISTRY } from '../harness-pins.js';
import { OSASCRIPT_STAND_IN, SANDBOX } from '../automation/sandbox.js';
import type { TemplateBundle } from './template-setup.js';

/** Used when the Mac has no Vercel CLI to take the version from. */
export const DEFAULT_VERCEL_VERSION = '59.10.0';

export function isVercelVersion(version: string): boolean {
  return /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,32})?$/.test(version);
}

/** Model CLIs a default image may carry: an automation's machine has none. */
export const MODEL_CLIS = [...HARNESS_CLIS.map((c) => c.tool), 'gemini', 'agy', 'cursor-agent', 'ollama'];

export function automationTemplateScript(bundle: TemplateBundle, o: { vercelVersion: string }): string {
  if (!/^[0-9a-f]{64}$/.test(bundle.sha256)) throw new Error('the bundle needs a pinned SHA-256');
  if (!/^\/[A-Za-z0-9/._-]+$/.test(bundle.path)) throw new Error('bad bundle path');
  if (!isVercelVersion(o.vercelVersion)) throw new Error(`not a Vercel CLI version: ${JSON.stringify(o.vercelVersion)}`);
  const lib = SANDBOX.lib;
  const clis = MODEL_CLIS.join(' ');
  return `set -eu
export DEBIAN_FRONTEND=noninteractive
echo "${bundle.sha256}  ${bundle.path}" | sha256sum -c - >/dev/null
for i in 1 2 3; do apt-get update -q >/tmp/apt-update.log 2>&1 && break; [ "$i" = 3 ] && { tail -5 /tmp/apt-update.log >&2; echo "apt-get update failed" >&2; exit 1; }; sleep 5; done
apt-get install -y -q --no-install-recommends nftables iproute2 util-linux procps python3 ca-certificates >/tmp/apt-install.log 2>&1 || { tail -5 /tmp/apt-install.log >&2; echo "apt-get install failed" >&2; exit 1; }
for tool in nft ss find setsid timeout setpriv mount umount mountpoint; do command -v "$tool" >/dev/null || { echo "$tool is missing after the install" >&2; exit 1; }; done
[ -x /usr/bin/python3 ] && [ -x /usr/bin/setpriv ] || { echo "python3 or setpriv is missing" >&2; exit 1; }
NODE="$(ls -d /usr/local/share/mise/installs/node/*/bin/node 2>/dev/null | sort -V | tail -1)"; [ -n "$NODE" ] || NODE="$(command -v node)"
[ "$NODE" = /usr/local/bin/node ] || ln -sf "$(readlink -f "$NODE")" /usr/local/bin/node
NPM="$(dirname "$(readlink -f /usr/local/bin/node)")/npm"
rm -rf ${lib} && mkdir -p ${lib}/bin
"$NPM" install -g --prefix ${lib} --registry=${HARNESS_REGISTRY} --omit=dev "vercel@${o.vercelVersion}" >/tmp/vercel-install.log 2>&1 || { tail -5 /tmp/vercel-install.log >&2; echo "installing the Vercel CLI failed" >&2; exit 1; }
echo ${Buffer.from(OSASCRIPT_STAND_IN).toString('base64')} | base64 -d > ${lib}/bin/osascript
chmod -R go-w ${lib} && chmod -R a+rX ${lib} && chmod 0755 ${lib}/bin/osascript
# No model in this machine: the default image's CLIs and any a template left.
rm -rf ${HARNESS_PREFIX}
for tool in ${clis}; do
  for i in 1 2 3 4; do p="$(command -v "$tool" 2>/dev/null)" || break; rm -f "$p"; hash -r; done
  rm -f "/usr/local/bin/$tool" "/usr/bin/$tool" "/opt/homebrew/bin/$tool"
done
# The names a Mac script calls, absolute paths included.
mkdir -p /opt/homebrew/bin /usr/local/bin
for dir in /usr/local/bin /opt/homebrew/bin /usr/bin; do ln -sfn ${lib}/bin/osascript $dir/osascript; ln -sfn ${lib}/bin/vercel $dir/vercel; done
ln -sfn /usr/bin/python3 /usr/local/bin/python3 && ln -sfn /usr/bin/python3 /opt/homebrew/bin/python3
ln -sfn /usr/local/bin/node /opt/homebrew/bin/node
getent group ${SANDBOX.user} >/dev/null || groupadd --system --gid ${SANDBOX.gid} ${SANDBOX.user}
id -u ${SANDBOX.user} >/dev/null 2>&1 || useradd --system --uid ${SANDBOX.uid} --gid ${SANDBOX.user} --no-create-home --home-dir ${SANDBOX.homeLink} --shell /usr/sbin/nologin ${SANDBOX.user}
[ "$(id -u ${SANDBOX.user}):$(id -G ${SANDBOX.user})" = "${SANDBOX.uid}:${SANDBOX.gid}" ] || { echo "${SANDBOX.user} is not ${SANDBOX.uid} with no other groups" >&2; exit 1; }
rm -rf /app && mkdir -p /app && tar -xzf "${bundle.path}" -C /app && chown -R root:root /app && chmod -R go-w /app
test -f ${SANDBOX.app}
# Used here once as a run uses them: a template that cannot run a command fails the deploy, not the first firing.
as_run() { setpriv --reuid=${SANDBOX.uid} --regid=${SANDBOX.gid} --clear-groups --no-new-privs -- env -i PATH=${lib}/bin:/usr/local/bin:/usr/bin:/bin HOME=/tmp "$@"; }
for tool in ${clis}; do if as_run sh -c "command -v $tool" >/dev/null; then echo "$tool is still in the machine" >&2; exit 1; fi; done
as_run python3 -c 'import ssl, json' || { echo "python3 does not run as ${SANDBOX.user}" >&2; exit 1; }
V="$(as_run vercel --version 2>/dev/null | tail -1)"; [ "$V" = "${o.vercelVersion}" ] || { echo "the Vercel CLI is $V, not ${o.vercelVersion}" >&2; exit 1; }
rm -f "${bundle.path}"
echo automation-template-ready
`;
}
