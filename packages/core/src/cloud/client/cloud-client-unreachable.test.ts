import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { CloudClient } from './cloud-client.js';
import { MemoryClientStore } from './client-state.js';
import { openNodeSocket } from './node-socket.js';

// A relay that refuses the connection (down, restarting, or the Mac offline) must not throw an
// uncaught 'error' in the desktop's main process: connect() rejects, and nothing else fires.
describe('CloudClient with the relay unreachable', () => {
  it('rejects connect with "relay unreachable" and raises no uncaught error', async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    const client = new CloudClient({
      relayUrl: `ws://127.0.0.1:${port}/remote`,
      deviceId: 'd',
      credentials: { accountToken: 't' },
      store: new MemoryClientStore(),
      openSocket: openNodeSocket,
      mode: 'enrolled',
    });
    await expect(client.connect(5000)).rejects.toThrow('relay unreachable');
    client.close();
  });
});
