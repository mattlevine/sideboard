#!/bin/sh
# The connector child's launcher (docs/system/self-hosted-cloud.md §17.1, S3b check 5).
# Installed root-owned at /usr/local/bin/sideboard-connector-launch. The cloud host
# (uid sideboard) may run exactly this, with no arguments, through one sudoers rule:
#   sideboard ALL=(root) NOPASSWD: /usr/local/bin/sideboard-connector-launch
# `sudo -C 4` keeps fd 3, the IPC socket; every other inherited descriptor is closed.
#
# It fails closed: any visible mount it cannot make read-only, or a visible writable mount left after
# setup, stops startup before privileges are dropped. "Visible" is the mount a path reaches: where
# mounts are stacked on one point (a Sprite stacks two tmpfs at /run and three procs at /proc), only
# the top one is reachable, and a mount on a covered mount is covered too. Covered mounts cannot be
# reached by any path in the child's namespace, so they are neither remounted nor judged.
#
# The child gets: its own mount and pid namespaces; every visible mount read-only (in its
# namespace only); a private writable /tmp; no /data (the vault, its key, the ACME account
# key and the relay host secret live there); no /.fly (a Fly Machine's API socket); no
# /.sprite (a Sprite's api.sock, bin and log); no /etc/sideboard (a Sprite host's
# host-env.json, vault key and Sprites tokens), each resolved through symlinks and hidden again
# wherever else the same device shows its content (a bind or a second mount); a /dev with the standard nodes only;
# /proc/sys and /sys read-only; uid and gid `connector`, no groups, no capabilities,
# no_new_privs; and an environment of PATH and CONNECTOR_IPC_FD only.
set -eu
[ "$#" -eq 0 ] || { echo "sideboard-connector-launch takes no arguments" >&2; exit 64; }
exec /usr/bin/unshare --mount --pid --fork --kill-child --propagation private -- /bin/sh -eu -c '
  fail() { echo "sideboard-connector-launch: $*; not starting the connector" >&2; exit 78; }
  # The working directory of the host is not inherited: one on a covered mount, or under /data, would survive hiding
  # by path (the child could write or read through ./). And a mount stacked on / would cover the root this
  # process actually walks from, so the visible rule below would skip every mount under it.
  cd / || fail "cannot change to /"
  [ "$(awk "\$5 == \"/\"" /proc/self/mountinfo | wc -l)" -eq 1 ] || fail "a mount is stacked on /"
  # The visible mounts, as "<point> <options>". A mount is covered when another mount sits on it at the same
  # point. It is visible when it is not covered and every mount it hangs under at a different path is visible:
  # walking up, a step down a stack at one point (a mount sitting on its parent) does not hide the parent for
  # this path, and a parent at a shorter path that is covered hides everything under it.
  visible() {
    awk "{ par[NR] = \$2; pt[NR] = \$5; opt[NR] = \$6; dev[NR] = \$3; rt[NR] = \$4; row[\$1] = NR }
      END {
        for (i = 1; i <= NR; i++) { p = row[par[i]]; if (p && p != i && pt[p] == pt[i]) covered[p] = 1 }
        for (i = 1; i <= NR; i++) {
          hidden = covered[i] ? 1 : 0; j = i
          for (k = 0; !hidden && k < 4096; k++) {
            p = row[par[j]]; if (!p || p == j) break
            if (pt[p] != pt[j] && covered[p]) hidden = 1
            j = p
          }
          if (!hidden) print pt[i], opt[i], dev[i], rt[i]
        }
      }" /proc/self/mountinfo
  }
  # A fresh /proc for the new pid namespace (only the child is visible); the old /proc subtree goes.
  umount -l /proc || fail "cannot detach /proc"
  mount -t proc -o nosuid,nodev,noexec proc /proc || fail "cannot mount /proc"
  # /dev: the old subtree goes; a new tmpfs with the standard nodes only.
  umount -l /dev || fail "cannot detach /dev"
  mount -t tmpfs -o nosuid,noexec,mode=0755,size=64k tmpfs /dev || fail "cannot mount /dev"
  mknod -m 666 /dev/null c 1 3 && mknod -m 666 /dev/zero c 1 5 && mknod -m 666 /dev/full c 1 7 \
    && mknod -m 666 /dev/random c 1 8 && mknod -m 666 /dev/urandom c 1 9 && mknod -m 666 /dev/tty c 5 0 || fail "cannot make /dev nodes"
  # Every other visible mount, read-only in this namespace only (the host keeps its own view).
  # Fail closed: a visible mount that cannot be made read-only stops startup.
  visible | awk "{print \$1}" | sort -ru | while read -r m; do
    case "$m" in /proc|/proc/*|/dev|/dev/*) continue ;; esac
    mount -o remount,bind,ro "$m" 2>/dev/null || fail "cannot make $m read-only"
  done
  mount --bind /proc/sys /proc/sys && mount -o remount,bind,ro,nosuid,nodev,noexec /proc/sys || fail "cannot make /proc/sys read-only"
  # A private writable /tmp. The host data volume and the Machines API socket are not in this namespace.
  mount -t tmpfs -o nosuid,nodev,noexec,size=16m,mode=1777 tmpfs /tmp || fail "cannot mount /tmp"
  # Hiding is by path. Each hidden path is resolved first (a symlink hides its target). Before anything is hidden, every
  # other place its content is reachable is found: a visible mount on the same device as the mount holding it, or as
  # any mount at or under it, whose root is inside that content (hidden whole) or above it (hidden at the matching
  # sub-path), as a bind of /etc/sideboard, of /data/sub, of /etc, of / or an rbind of / would be. Each gets the same
  # empty read-only tmpfs as the path itself, and every one must then read empty. Any error stops startup.
  [ -e /data ] || fail "no /data"
  hide=""
  for p in /data /.fly /.sprite /etc/sideboard; do
    [ -e "$p" ] || continue
    r=$(readlink -f "$p") || fail "cannot resolve $p"
    # The lists below are space separated, and mountinfo escapes whitespace and backslashes: refuse any other name.
    case "$r" in *[!A-Za-z0-9._/-]*) fail "$p resolves to a name this launcher does not handle" ;; esac
    [ -d "$r" ] || fail "$p is not a directory"
    hide="$hide $r"
  done
  copies=$(visible | awk -v hide="$hide" "
    function under(a, b) { return a == b || b == \"/\" || substr(a, 1, length(b) + 1) == b \"/\" }
    function at(e, f,   tail) {
      if (under(rt[e], f)) return pt[e]
      tail = rt[e] == \"/\" ? f : substr(f, length(rt[e]) + 1)
      return (pt[e] == \"/\" ? \"\" : pt[e]) tail
    }
    { pt[NR] = \$1; dev[NR] = \$3; rt[NR] = \$4 }
    END {
      n = split(hide, hs, \" \")
      for (h = 1; h <= n; h++) {
        P = hs[h]; c = 0; ns = 0
        for (i = 1; i <= NR; i++) if (under(P, pt[i]) && (!c || length(pt[i]) > length(pt[c]))) c = i
        if (c) {
          rel = pt[c] == \"/\" ? P : substr(P, length(pt[c]) + 1)
          f = (rt[c] == \"/\" ? \"\" : rt[c]) rel; if (f == \"\") f = \"/\"
          ns++; sm[ns] = c; sf[ns] = f
        }
        for (i = 1; i <= NR; i++) if (i != c && under(pt[i], P)) { ns++; sm[ns] = i; sf[ns] = rt[i] }
        for (s = 1; s <= ns; s++)
          for (e = 1; e <= NR; e++) {
            if (e == sm[s] || dev[e] != dev[sm[s]] || under(pt[e], P)) continue
            if (under(rt[e], sf[s]) || under(sf[s], rt[e])) print at(e, sf[s])
          }
      }
    }" | sort -u)
  set -f
  # The child has its own /tmp already, which covers any copy under the host /tmp.
  hidden="/tmp"
  hide_dir() {
    for h in $hidden; do case "$1" in "$h"/*) return 0 ;; esac; done
    # Never hide the root, or a directory the rest of this launch needs: say so rather than fail later.
    [ "$1" != / ] || fail "a copy of a hidden path is the root itself"
    for need in /etc /usr /bin /lib /sbin /app; do
      case "$need" in "$1"|"$1"/*) fail "a copy of a hidden path would cover $need, which the connector needs" ;; esac
    done
    [ -d "$1" ] || fail "cannot hide $1: not a directory"
    mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=0000 tmpfs "$1" || fail "cannot hide $1"
    hidden="$hidden $1"
  }
  for r in $hide; do hide_dir "$r"; done
  for t in $copies; do hide_dir "$t"; done
  for t in $hide $copies; do [ -z "$(ls -A "$t" 2>/dev/null)" ] || fail "$t is not hidden"; done
  # Verify the inventory before dropping privileges: the only visible writable mounts are this namespace own /tmp, /dev and /proc.
  bad=$(visible | awk "{ n = split(\$2, o, \",\"); rw = 0; for (i = 1; i <= n; i++) if (o[i] == \"rw\") rw = 1; if (rw && \$1 != \"/tmp\" && \$1 != \"/dev\" && \$1 != \"/proc\") print \$1 }")
  [ -z "$bad" ] || fail "writable mounts left: $bad"
  exec /usr/bin/setpriv --reuid=connector --regid=connector --clear-groups --no-new-privs \
    --inh-caps=-all --ambient-caps=-all --bounding-set=-all \
    -- /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin CONNECTOR_IPC_FD=3 \
    /usr/local/bin/node /app/dist/connector-child.cjs
'
