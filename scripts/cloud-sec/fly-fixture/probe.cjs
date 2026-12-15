/**
 * Network probes run inside the Fly fixture's machines (scripts/cloud-sec/fly-fixture-checks.mjs),
 * written to /tmp by root and run as the uid under test. Prints one JSON line.
 *   node probe.cjs tcp '<[[host,port],…]>' <ms>
 *   node probe.cjs dns <server> <name> [type]
 *   node probe.cjs machine-token <host> <port> <token>
 */
const net = require('net');
const [mode, ...args] = process.argv.slice(2);

function tcp(host, port, ms) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(ms);
    s.on('connect', () => done('OPEN'));
    s.on('timeout', () => done('TIMEOUT'));
    s.on('error', (e) => done(e.code || 'ERR'));
  });
}

async function main() {
  if (mode === 'tcp') {
    const targets = JSON.parse(args[0]);
    const ms = Number(args[1] || 1500);
    const out = {};
    // In batches, so a dropped SYN to many ports does not exhaust anything.
    for (let i = 0; i < targets.length; i += 50) {
      const batch = targets.slice(i, i + 50);
      const res = await Promise.all(batch.map(([h, p]) => tcp(h, p, ms)));
      batch.forEach(([h, p], j) => (out[`[${h}]:${p}`] = res[j]));
    }
    console.log(JSON.stringify(out));
  } else if (mode === 'dns') {
    const [server, name, type = 'A'] = args;
    const r = new (require('dns').promises.Resolver)({ timeout: 2000, tries: 1 });
    r.setServers([server]);
    try {
      console.log(JSON.stringify({ ans: await r.resolve(name, type) }));
    } catch (e) {
      console.log(JSON.stringify({ err: e.code || e.message }));
    }
  } else if (mode === 'machine-token') {
    // Another machine's token on the control route, from this machine's address (S2 check 2).
    const [host, port, token] = args;
    const tls = require('tls');
    const s = tls.connect({ host, port: Number(port), rejectUnauthorized: false }, () => {
      s.write(`GET /v1/control HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Machine ${token}\r\n\r\n`);
    });
    s.setTimeout(8000, () => {
      console.log(JSON.stringify({ status: 'TIMEOUT' }));
      process.exit(0);
    });
    s.on('data', (d) => {
      console.log(JSON.stringify({ status: String(d).split('\r\n')[0] }));
      process.exit(0);
    });
    s.on('error', (e) => {
      console.log(JSON.stringify({ status: e.code || e.message }));
      process.exit(0);
    });
  } else {
    console.log(JSON.stringify({ err: `unknown mode ${mode}` }));
  }
}
main();
