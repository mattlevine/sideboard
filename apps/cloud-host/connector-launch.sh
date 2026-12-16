#!/bin/sh
# The connector child's launcher (docs/system/self-hosted-cloud.md §17.1, S3b check 5).
# Installed root-owned at /usr/local/bin/sideboard-connector-launch. The cloud host
# (uid sideboard) may run exactly this, with no arguments, through one sudoers rule:
#   sideboard ALL=(root) NOPASSWD: /usr/local/bin/sideboard-connector-launch
# `sudo -C 4` keeps fd 3, the IPC socket; every other inherited descriptor is closed.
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
  # Every mount there is now, read-only in this namespace only (the host keeps its own view).
  awk "{print \$5}" /proc/self/mountinfo | sort -r | while read -r m; do mount -o remount,bind,ro "$m" 2>/dev/null || true; done
  # /dev: a new tmpfs with the standard nodes only; whatever was mounted under the old /dev goes.
  awk "\$5 ~ /^\/dev\// {print \$5}" /proc/self/mountinfo | sort -r | while read -r m; do umount -l "$m" 2>/dev/null || true; done
  mount -t tmpfs -o nosuid,noexec,mode=0755,size=64k tmpfs /dev
  mknod -m 666 /dev/null c 1 3; mknod -m 666 /dev/zero c 1 5; mknod -m 666 /dev/full c 1 7
  mknod -m 666 /dev/random c 1 8; mknod -m 666 /dev/urandom c 1 9; mknod -m 666 /dev/tty c 5 0
  # A fresh /proc for the new pid namespace (only the child is visible), with /proc/sys read-only.
  umount -l /proc
  mount -t proc -o nosuid,nodev,noexec proc /proc
  mount --bind /proc/sys /proc/sys && mount -o remount,bind,ro,nosuid,nodev,noexec /proc/sys
  # A private writable /tmp. The host data volume and the Machines API socket are not in this namespace.
  mount -t tmpfs -o nosuid,nodev,noexec,size=16m,mode=1777 tmpfs /tmp
  mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=0000 tmpfs /data
  if [ -d /.fly ]; then mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=0000 tmpfs /.fly; fi
  exec /usr/bin/setpriv --reuid=connector --regid=connector --clear-groups --no-new-privs \
    --inh-caps=-all --ambient-caps=-all --bounding-set=-all \
    -- /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin CONNECTOR_IPC_FD=3 \
    /usr/local/bin/node /app/dist/connector-child.cjs
'
