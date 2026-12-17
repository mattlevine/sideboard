#!/bin/sh
# The connector child's launcher (docs/system/self-hosted-cloud.md §17.1, S3b check 5).
# Installed root-owned at /usr/local/bin/sideboard-connector-launch. The cloud host
# (uid sideboard) may run exactly this, with no arguments, through one sudoers rule:
#   sideboard ALL=(root) NOPASSWD: /usr/local/bin/sideboard-connector-launch
# `sudo -C 4` keeps fd 3, the IPC socket; every other inherited descriptor is closed.
#
# It fails closed: any mount it cannot make read-only, or a writable mount left after setup, stops
# startup before privileges are dropped.
#
# The child gets: its own mount and pid namespaces; every mount read-only (in its
# namespace only); a private writable /tmp; no /data (the vault, its key, the ACME account
# key and the relay host secret live there); no /.fly (the host's Machines API socket);
# a /dev with the standard nodes only; /proc/sys and /sys read-only; uid and gid
# `connector`, no groups, no capabilities, no_new_privs; and an environment of PATH and
# CONNECTOR_IPC_FD only.
set -eu
[ "$#" -eq 0 ] || { echo "sideboard-connector-launch takes no arguments" >&2; exit 64; }
exec /usr/bin/unshare --mount --pid --fork --kill-child --propagation private -- /bin/sh -eu -c '
  fail() { echo "sideboard-connector-launch: $*; not starting the connector" >&2; exit 78; }
  # A fresh /proc for the new pid namespace (only the child is visible); the old /proc subtree goes.
  umount -l /proc || fail "cannot detach /proc"
  mount -t proc -o nosuid,nodev,noexec proc /proc || fail "cannot mount /proc"
  # /dev: the old subtree goes; a new tmpfs with the standard nodes only.
  umount -l /dev || fail "cannot detach /dev"
  mount -t tmpfs -o nosuid,noexec,mode=0755,size=64k tmpfs /dev || fail "cannot mount /dev"
  mknod -m 666 /dev/null c 1 3 && mknod -m 666 /dev/zero c 1 5 && mknod -m 666 /dev/full c 1 7 \
    && mknod -m 666 /dev/random c 1 8 && mknod -m 666 /dev/urandom c 1 9 && mknod -m 666 /dev/tty c 5 0 || fail "cannot make /dev nodes"
  # Every other mount there is now, read-only in this namespace only (the host keeps its own view).
  # Fail closed: a mount that cannot be made read-only stops startup.
  awk "{print \$5}" /proc/self/mountinfo | sort -r | while read -r m; do
    case "$m" in /proc|/proc/*|/dev|/dev/*) continue ;; esac
    mount -o remount,bind,ro "$m" 2>/dev/null || fail "cannot make $m read-only"
  done
  mount --bind /proc/sys /proc/sys && mount -o remount,bind,ro,nosuid,nodev,noexec /proc/sys || fail "cannot make /proc/sys read-only"
  # A private writable /tmp. The host data volume and the Machines API socket are not in this namespace.
  mount -t tmpfs -o nosuid,nodev,noexec,size=16m,mode=1777 tmpfs /tmp || fail "cannot mount /tmp"
  mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=0000 tmpfs /data || fail "cannot hide /data"
  if [ -d /.fly ]; then mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=0000 tmpfs /.fly || fail "cannot hide /.fly"; fi
  # Verify the inventory before dropping privileges: the only writable mounts are this namespace own /tmp, /dev and /proc.
  bad=$(awk "{ n = split(\$6, o, \",\"); rw = 0; for (i = 1; i <= n; i++) if (o[i] == \"rw\") rw = 1; if (rw && \$5 != \"/tmp\" && \$5 != \"/dev\" && \$5 != \"/proc\") print \$5 }" /proc/self/mountinfo)
  [ -z "$bad" ] || fail "writable mounts left: $bad"
  for p in /data /.fly; do
    [ ! -d "$p" ] || [ -z "$(ls -A "$p")" ] || fail "$p is not hidden"
  done
  exec /usr/bin/setpriv --reuid=connector --regid=connector --clear-groups --no-new-privs \
    --inh-caps=-all --ambient-caps=-all --bounding-set=-all \
    -- /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin CONNECTOR_IPC_FD=3 \
    /usr/local/bin/node /app/dist/connector-child.cjs
'
