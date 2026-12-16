import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { lookup, Resolver } from 'node:dns/promises';
import { pipeLines } from './entry.js';
import { platformResolvers } from './sprites-firewall.js';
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
    // The platform's resolver, from its own per-boot file (/.fly/run is tmpfs): /etc/resolv.conf names our stub once the supervisor has run.
    resolve: async (host) => {
      let servers: string[] = [];
      try {
        servers = platformResolvers(readFileSync('/.fly/run/resolv.conf', 'utf8'));
      } catch {}
      if (servers.length === 0) return (await lookup(host, { family: 4 })).address;
      const r = new Resolver({ timeout: 5000, tries: 2 });
      r.setServers(servers);
      const [addr] = await r.resolve4(host);
      if (!addr) throw new Error(`no address for ${host}`);
      return addr;
    },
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
      // A spawn that fails (EMFILE, ENOENT) is an exit, never an unhandled 'error' that ends the supervisor.
      child.on('error', (err) => console.log(`[supervisor] ${service}: ${err.message}`));
      return { kill: () => void child.kill('SIGKILL'), onExit: (fn) => void child.once('close', (code) => fn(code)) };
    },
    every: (ms, fn) => void setInterval(fn, ms),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    exit: (code) => process.exit(code),
    log: (line) => console.log(`[supervisor] ${line}`),
  };
}

export { platformResolvers } from './sprites-firewall.js';
