import { Resolver } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { connectPinned } from '../identity-tls.js';
import { BOOT_KEY_PATH, SPRITE_BOOT_DIR } from '../sprites/boot-key.js';

/**
 * S2 check 2 on Sprites, from inside workspace A (sprites-fixture-checks.ts):
 * open the pinned TLS to the host's link (its grant name, §21.24) with **A's**
 * boot key as the client certificate, then present the machine token in argv's
 * file (A's own, or B's), and print the router's status for `POST /v1/audit`.
 * Bundled with esbuild (CommonJS) and run as root in the Sprite; it prints one `STATUS <code>` line.
 */

const at = (p: string) => readFileSync(p, 'utf8').trim();

// argv: the token file. The link's name is a fake-IP name: the platform's resolver (127.0.0.1) answers it, not the agent's stub.
async function main(): Promise<void> {
  const boot = JSON.parse(at(`${SPRITE_BOOT_DIR}/workspace.json`)) as { hostAddress: string; hostPort: number };
  const token = at(process.argv[2] ?? '');
  const r = new Resolver();
  r.setServers(['127.0.0.1']);
  const address = process.argv[3] || (await r.resolve4(boot.hostAddress))[0]!;
  const timer = setTimeout(() => {
    console.log('STATUS timeout');
    process.exit(0);
  }, 30_000);
  try {
    const s = await connectPinned({ host: address, port: boot.hostPort, pin: at(`${SPRITE_BOOT_DIR}/host.pub`), clientSecretKey: at(BOOT_KEY_PATH) });
    const body = '{"events":[]}';
    s.write(`POST /v1/audit HTTP/1.1\r\nhost: router\r\nauthorization: Machine ${token}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
    let out = '';
    // The status line is the answer; the router may keep the stream open after it.
    s.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      const m = /^HTTP\/1\.1 (\d{3})/.exec(out);
      if (!m) return;
      clearTimeout(timer);
      console.log(`STATUS ${m[1]}`);
      process.exit(0);
    });
  } catch (err) {
    clearTimeout(timer);
    console.log(`STATUS error ${err instanceof Error ? err.message : String(err)}`);
  }
}

void main();
