import dgram from 'node:dgram';
import net from 'node:net';
import { permits, SENTINEL_V4, type EgressMode } from './egress-policy.js';

/**
 * The stub resolver uid `agent` uses (docs/system/self-hosted-cloud.md §2.5),
 * run by uid `egress` on 127.0.0.53:53, UDP and TCP.
 *
 * - An A query for a permitted name gets one answer: the sentinel
 *   127.10.0.1, where the transparent proxy listens.
 * - An AAAA query for a permitted name gets an empty answer.
 * - Any other name gets NXDOMAIN; any other record type is REFUSED.
 * - It never forwards a query. Every query is reported to `onQuery`.
 *
 * Permitted is any public host name with `mode: 'full'` (the default for a
 * cloud workspace), and only listed names with `'allowlist'`. With `full` a
 * name an attacker chose does leave the machine, when the proxy resolves it
 * for a connection.
 */

export type DnsDecision = { name: string; type: number; answer: 'sentinel' | 'empty' | 'nxdomain' | 'refused' | 'malformed' };

const TYPE_A = 1;
const TYPE_AAAA = 28;
const RCODE_NXDOMAIN = 3;
const RCODE_REFUSED = 5;
const RCODE_FORMERR = 1;

type Query = { id: number; flags: number; name: string; type: number; cls: number; questionEnd: number };

function parseQuery(msg: Buffer): Query | null {
  if (msg.length < 12 || msg.length > 512) return null;
  const id = msg.readUInt16BE(0);
  const flags = msg.readUInt16BE(2);
  if (flags & 0x8000) return null; // a response, not a query
  if (msg.readUInt16BE(4) !== 1) return null; // exactly one question
  let p = 12;
  const labels: string[] = [];
  for (;;) {
    if (p >= msg.length) return null;
    const len = msg[p]!;
    if (len === 0) {
      p += 1;
      break;
    }
    if (len > 63 || p + 1 + len > msg.length) return null; // no compression in a question
    labels.push(msg.toString('latin1', p + 1, p + 1 + len));
    p += 1 + len;
  }
  if (p + 4 > msg.length) return null;
  const name = labels.join('.').toLowerCase();
  if (name.length > 253) return null;
  return { id, flags, name, type: msg.readUInt16BE(p), cls: msg.readUInt16BE(p + 2), questionEnd: p + 4 };
}

function respond(msg: Buffer, q: Query | null, rcode: number, answerV4: string | null): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(q?.id ?? (msg.length >= 2 ? msg.readUInt16BE(0) : 0), 0);
  // QR=1, opcode copied, RD copied, RA=1.
  const flags = 0x8000 | ((q?.flags ?? 0) & 0x7900) | 0x0080 | rcode;
  header.writeUInt16BE(flags, 2);
  if (!q) return header;
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answerV4 ? 1 : 0, 6);
  const question = msg.subarray(12, q.questionEnd);
  if (!answerV4) return Buffer.concat([header, question]);
  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0); // pointer to the question name
  answer.writeUInt16BE(TYPE_A, 2);
  answer.writeUInt16BE(1, 4);
  answer.writeUInt32BE(30, 6);
  answer.writeUInt16BE(4, 10);
  answerV4.split('.').forEach((o, i) => answer.writeUInt8(Number(o), 12 + i));
  return Buffer.concat([header, question, answer]);
}

/** The answer for one query, as bytes, and what was decided. */
export function answerQuery(msg: Buffer, list: readonly string[], mode: EgressMode = 'allowlist'): { reply: Buffer; decision: DnsDecision } {
  const q = parseQuery(msg);
  if (!q || q.cls !== 1) return { reply: respond(msg, q, RCODE_FORMERR, null), decision: { name: q?.name ?? '', type: q?.type ?? 0, answer: 'malformed' } };
  const ok = permits(mode, list, q.name);
  if (q.type !== TYPE_A && q.type !== TYPE_AAAA) return { reply: respond(msg, q, RCODE_REFUSED, null), decision: { name: q.name, type: q.type, answer: 'refused' } };
  if (!ok) return { reply: respond(msg, q, RCODE_NXDOMAIN, null), decision: { name: q.name, type: q.type, answer: 'nxdomain' } };
  if (q.type === TYPE_AAAA) return { reply: respond(msg, q, 0, null), decision: { name: q.name, type: q.type, answer: 'empty' } };
  return { reply: respond(msg, q, 0, SENTINEL_V4), decision: { name: q.name, type: q.type, answer: 'sentinel' } };
}

export type StubDns = { close(): Promise<void>; port: number };

export async function startStubDns(opts: {
  host: string;
  /** 53 on Fly. 0: any free port, the same one for UDP and TCP. */
  port: number;
  allow: () => readonly string[];
  mode?: EgressMode;
  onQuery?: (d: DnsDecision) => void;
  /** Tests: the port to try next when `port` is 0 (default 0: the system's choice for UDP, which TCP then takes). */
  pickPort?: () => number;
}): Promise<StubDns> {
  const onUdp = (udp: dgram.Socket) => (msg: Buffer, rinfo: dgram.RemoteInfo) => {
    const { reply, decision } = answerQuery(msg, opts.allow(), opts.mode);
    opts.onQuery?.(decision);
    udp.send(reply, rinfo.port, rinfo.address);
  };
  const onTcp = (sock: net.Socket) => {
    let buf = Buffer.alloc(0);
    sock.setTimeout(5000, () => sock.destroy());
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length > 2 + 512) return void sock.destroy();
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const len = buf.readUInt16BE(0);
        const { reply, decision } = answerQuery(buf.subarray(2, 2 + len), opts.allow(), opts.mode);
        opts.onQuery?.(decision);
        const out = Buffer.alloc(2);
        out.writeUInt16BE(reply.length, 0);
        sock.write(Buffer.concat([out, reply]));
        buf = buf.subarray(2 + len);
      }
    });
    sock.on('error', () => {});
  };
  // UDP and TCP on one port. With port 0, a port whose UDP or TCP side is taken is given
  // up (both sockets closed) and another tried; a fixed port that is taken is an error.
  let udp: dgram.Socket | null = null;
  let tcp: net.Server | null = null;
  let port = 0;
  for (let attempt = 0; ; attempt++) {
    const want = opts.port !== 0 ? opts.port : (opts.pickPort?.() ?? 0);
    const u = dgram.createSocket(opts.host.includes(':') ? 'udp6' : 'udp4');
    u.on('message', onUdp(u));
    const t = net.createServer(onTcp);
    try {
      await new Promise<void>((resolve, reject) => {
        u.once('error', reject);
        u.bind(want, opts.host, () => resolve());
      });
      const bound = u.address().port;
      await new Promise<void>((resolve, reject) => {
        t.once('error', reject);
        t.listen(bound, opts.host, () => resolve());
      });
      [udp, tcp, port] = [u, t, bound];
      break;
    } catch (err) {
      u.close();
      t.close();
      if (opts.port !== 0 || (err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= 20) throw err;
    }
  }
  const [boundUdp, boundTcp] = [udp!, tcp!];
  return {
    port,
    close: () =>
      new Promise((resolve) => {
        boundUdp.close();
        boundTcp.close(() => resolve());
      }),
  };
}
