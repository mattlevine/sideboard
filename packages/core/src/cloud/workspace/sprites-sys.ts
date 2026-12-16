import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { pipeLines } from './entry.js';
import { CONTROL_SOCKET, SPRITES_UIDS, type Child, type Sys } from './sprites-supervisor.js';

/**
 * The real system under the Sprites supervisor (sprites-supervisor.ts).
 * Each service runs `unshare --mount` with an empty tmpfs over `/.sprite`, so
 * the control socket is absent in its namespace, then `setpriv` to its uid with
 * no new privileges (`sbgw` and `egress` keep only `CAP_NET_BIND_SERVICE`).
 */

const SERVICE = '/app/dist/service.js';

export function realSpritesSys(): Sys {
  return {
    isRoot: () => process.getuid?.() === 0,
    env: (name) => process.env[name],
    run: (cmd, args, input) => execFileSync(cmd, args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }),
    read: (path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    mtime: (path) => {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
    resolve: async (host) => (await lookup(host, { family: 4 })).address,
    spawn: (service, uid, caps, env): Child => {
      const inner = [
        'setpriv',
        `--reuid=${uid}`,
        `--regid=${uid}`,
        // sbgw gets no group: only sideboard and egress may read this boot's key and token (group sbsvc).
        ...(service === 'gateway' ? ['--clear-groups'] : [`--groups=${SPRITES_UIDS.sbsvc}`]),
        ...(caps.length ? [`--inh-caps=+${caps.join(',+')}`, `--ambient-caps=+${caps.join(',+')}`] : []),
        ...(service === 'host' ? [] : ['--no-new-privs']),
        '--',
        process.execPath,
        SERVICE,
        service,
      ];
      const script = `mount -t tmpfs -o size=4k,mode=0755 tmpfs ${CONTROL_SOCKET.replace(/\/[^/]+$/, '')} && exec "$@"`;
      const child = spawn('unshare', ['--mount', '--propagation', 'private', '--', 'sh', '-c', script, 'sh', ...inner], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', SIDEBOARD_RELEASE: process.env.SIDEBOARD_RELEASE ?? 'dev', ...env },
      });
      pipeLines(child.stdout, `[${service}]`);
      pipeLines(child.stderr, `[${service}!]`);
      return { kill: () => void child.kill('SIGKILL'), onExit: (fn) => void child.on('exit', (code) => fn(code)) };
    },
    every: (ms, fn) => void setInterval(fn, ms),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    exit: (code) => process.exit(code),
    log: (line) => console.log(`[supervisor] ${line}`),
  };
}
