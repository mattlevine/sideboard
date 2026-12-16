import { spawn } from 'node:child_process';
import { DEV_PORT_BAND } from './port-range.js';

/**
 * Spawn a listener in `cwd` on a port the child picks and holds for the whole
 * test — never a port this test released back to the OS. Like a leftover Dev
 * server, it binds in DEV_PORT_BAND, not the ephemeral range: a reclaim test
 * frees the port and rebinds it, and other workers' `listen(0)` cannot land
 * there in between.
 */
export async function occupyPort(cwd: string) {
  const { first, last } = DEV_PORT_BAND;
  const listenCode = `
    const net = require('net');
    const tryListen = () => {
      const port = ${first} + Math.floor(Math.random() * ${last - first + 1});
      const s = net.createServer();
      s.once('error', tryListen);
      s.listen(port, '127.0.0.1', () => process.stdout.write(port + '\\n'));
    };
    tryListen();`;
  const child = spawn(
    process.execPath,
    ['-e', listenCode],
    { cwd, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let ready = false;
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not listen')), 4000);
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
      reject(new Error(`child exited ${code}`));
    });
  });
  return { child, port };
}

export async function stillAlive(child: ReturnType<typeof spawn>): Promise<boolean> {
  await new Promise((r) => setTimeout(r, 150));
  return child.exitCode === null && child.signalCode === null;
}
