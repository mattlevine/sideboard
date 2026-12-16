import { spawn } from 'node:child_process';
import { DEV_PORT_BAND } from './port-range.js';

/** Binds the child tries before it gives up. Only EADDRINUSE is retried. */
export const OCCUPY_PORT_TRIES = 32;

export type OccupyPortOpts = {
  /** Ports the child picks from. Default DEV_PORT_BAND. */
  band?: { first: number; last: number };
  host?: string;
  /** How long to wait for the child to listen before killing it. */
  timeoutMs?: number;
};

/**
 * Spawn a listener in `cwd` on a port the child picks and holds for the whole
 * test — never a port this test released back to the OS. Like a leftover Dev
 * server, it binds in DEV_PORT_BAND, not the ephemeral range: a reclaim test
 * frees the port and rebinds it, and other workers' `listen(0)` cannot land
 * there in between.
 *
 * The child retries a taken port up to OCCUPY_PORT_TRIES times and exits on
 * any other bind error. When it has not listened by `timeoutMs`, it is
 * SIGKILLed; the rejection carries its `pid`.
 */
export async function occupyPort(cwd: string, opts: OccupyPortOpts = {}) {
  const { first, last } = opts.band ?? DEV_PORT_BAND;
  const host = opts.host ?? '127.0.0.1';
  const listenCode = `
    const net = require('net');
    let tries = 0;
    const tryListen = () => {
      tries += 1;
      const port = ${first} + Math.floor(Math.random() * ${last - first + 1});
      const s = net.createServer();
      s.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && tries < ${OCCUPY_PORT_TRIES}) return tryListen();
        process.stderr.write(String(err.code || err.message) + '\\n');
        process.exit(1);
      });
      s.listen(port, ${JSON.stringify(host)}, () => process.stdout.write(port + '\\n'));
    };
    tryListen();`;
  const child = spawn(process.execPath, ['-e', listenCode], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (buf: Buffer) => {
    stderr += String(buf);
  });
  let ready = false;
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(Object.assign(new Error('child did not listen'), { pid: child.pid }));
    }, opts.timeoutMs ?? 4000);
    child.stdout?.once('data', (buf: Buffer) => {
      ready = true;
      clearTimeout(timer);
      resolve(Number.parseInt(String(buf).trim(), 10));
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      if (ready) return;
      clearTimeout(timer);
      reject(new Error(`child exited ${code}: ${stderr.trim()}`));
    });
  });
  return { child, port };
}

export async function stillAlive(child: ReturnType<typeof spawn>): Promise<boolean> {
  await new Promise((r) => setTimeout(r, 150));
  return child.exitCode === null && child.signalCode === null;
}
