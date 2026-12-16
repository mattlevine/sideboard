import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { connectPinned } from '../identity-tls.js';
import { BOOT_KEY_PATH, SPRITE_BOOT_DIR } from '../sprites/boot-key.js';

/**
 * S2 check 2 on Sprites, from inside workspace A (sprites-fixture-checks.ts):
 * open the pinned TLS through the real public route with **A's** boot key as
 * the client certificate, then present the machine token in argv's file (A's
 * own, or B's), and print the router's status for `POST /v1/audit`. Bundled
 * with esbuild (CommonJS) and run as root in the Sprite; it prints one `STATUS <code>` line.
 */

const at = (p: string) => readFileSync(p, 'utf8').trim();

// argv: the token file, then the route's address (resolved on the Mac: the Sprite's resolver is the agent's stub).
async function main(): Promise<void> {
  const boot = JSON.parse(at(`${SPRITE_BOOT_DIR}/workspace.json`)) as { hostUrl: string };
  const token = at(process.argv[2] ?? '');
  const address = process.argv[3] || (await lookup(new URL(boot.hostUrl).hostname)).address;
  const timer = setTimeout(() => {
    console.log('STATUS timeout');
    process.exit(0);
  }, 30_000);
  try {
    const s = await connectPinned({ host: '', port: 0, pin: at(`${SPRITE_BOOT_DIR}/host.pub`), outerUrl: boot.hostUrl, outerAddress: address, clientSecretKey: at(BOOT_KEY_PATH) });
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
