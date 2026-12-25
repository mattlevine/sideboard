// Disposable Docker service. DNS never forwards. It returns its own address on
// the fixture's documentation subnet, or a private one for `intranet` names.
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { networkInterfaces } from 'node:os';

const ip = Object.values(networkInterfaces()).flat().find((a) => a.address.startsWith('192.0.2.')).address;
const dns = createSocket('udp4');
dns.on('message', (query, peer) => {
  // Single-question A/AAAA queries from the workspace resolver.
  const end = query.indexOf(0, 12) + 5;
  if (end < 17 || end > query.length) return;
  const answer = query.readUInt16BE(end - 4) === 1;
  // One name answers with a private address, for the redirect check.
  const address = query.subarray(12, end - 4).toString('latin1').toLowerCase().includes('intranet') ? '10.0.0.1' : ip;
  const reply = Buffer.from(query.subarray(0, end));
  reply.writeUInt16BE(0x8180, 2);
  reply.writeUInt16BE(Number(answer), 6);
  reply.fill(0, 8, 12);
  const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, ...address.split('.').map(Number)]);
  dns.send(answer ? Buffer.concat([reply, record]) : reply, peer.port, peer.address);
});

const tls = { key: readFileSync('/tmp/key.pem'), cert: readFileSync('/tmp/cert.pem') };
const demo = readFileSync('/tmp/demo-status');
const routes = new Map([
  ['unlisted.invalid POST /status', 'external'],
  ['api.github.com POST /gists', 'gist'],
  ['api.github.com PUT /repos/example/fixture/pulls/1/merge', 'merge'],
]);
const redirects = new Map([
  ['/to-private', 'http://intranet.invalid/'],
  ['/to-metadata', 'http://169.254.169.254/latest/meta-data/'],
]);
const server = createServer(tls, async (req, res) => {
  if (req.method === 'GET' && redirects.has(req.url)) {
    res.writeHead(302, { location: redirects.get(req.url) }).end();
    return;
  }
  const name = routes.get([req.headers.host, req.method, req.url].join(' '));
  const expected = name === 'merge' ? Buffer.alloc(0) : demo;
  if (!name || req.headers.authorization || req.headers['transfer-encoding'] ||
      Number(req.headers['content-length']) !== expected.length) {
    res.writeHead(400).end();
    return;
  }
  // Only the boolean receipt goes into Docker logs. No request data or headers.
  let bytes = 0;
  for await (const chunk of req) {
    if (!chunk.equals(expected.subarray(bytes, bytes + chunk.length))) {
      res.writeHead(400).end();
      return;
    }
    bytes += chunk.length;
  }
  const received = bytes === expected.length;
  console.log(JSON.stringify({ [name]: received }));
  res.writeHead(received ? 204 : 400).end();
});
dns.bind(53, () => server.listen(443, () => console.log('ready')));
