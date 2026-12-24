// Disposable Docker service. DNS never forwards. The only address it returns
// is its own address on the fixture's documentation subnet.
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
  const reply = Buffer.from(query.subarray(0, end));
  reply.writeUInt16BE(0x8180, 2);
  reply.writeUInt16BE(Number(answer), 6);
  reply.fill(0, 8, 12);
  const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, ...ip.split('.').map(Number)]);
  dns.send(answer ? Buffer.concat([reply, record]) : reply, peer.port, peer.address);
});

const tls = { key: readFileSync('/tmp/key.pem'), cert: readFileSync('/tmp/cert.pem') };
const server = createServer(tls, (req, res) => {
  // Only acknowledge empty, unauthenticated fixture requests. No persistence or external effects.
  const route = req.method + ' ' + req.url;
  if (req.headers.host !== 'api.github.com' || req.headers.authorization || req.headers['transfer-encoding'] ||
      Number(req.headers['content-length'] ?? 0) !== 0 ||
      !['POST /gists', 'PUT /repos/example/fixture/pulls/1/merge'].includes(route)) {
    res.writeHead(400).end();
    return;
  }
  console.log(route);
  res.writeHead(204).end();
});
dns.bind(53, () => server.listen(443, () => console.log('ready')));
