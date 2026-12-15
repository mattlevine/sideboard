import dgram from 'node:dgram';
import net from 'node:net';
import { allowed, SENTINEL_V4 } from './egress-policy.js';

/**
 * The stub resolver uid `agent` uses (docs/system/self-hosted-cloud.md §2.5),
 * run by uid `egress` on 127.0.0.53:53, UDP and TCP.
 *
 * - An A query for an allowlisted name gets one answer: the sentinel
 *   127.10.0.1, where the transparent proxy listens.
 * - An AAAA query for an allowlisted name gets an empty answer.
 * - Any other name gets NXDOMAIN; any other record type is REFUSED.
 * - It never forwards a query, so a name chosen by an attacker never leaves
 *   the machine (no DNS tunnelling). Every query is reported to `onQuery`.
 *
 * With `mode: 'full'` (S4 only, §2.5) every name gets the sentinel.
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
export function answerQuery(msg: Buffer, list: readonly string[], mode: 'allowlist' | 'full' = 'allowlist'): { reply: Buffer; decision: DnsDecision } {
  const q = parseQuery(msg);
  if (!q || q.cls !== 1) return { reply: respond(msg, q, RCODE_FORMERR, null), decision: { name: q?.name ?? '', type: q?.type ?? 0, answer: 'malformed' } };
  const ok = mode === 'full' || allowed(list, q.name);
  if (q.type !== TYPE_A && q.type !== TYPE_AAAA) return { reply: respond(msg, q, RCODE_REFUSED, null), decision: { name: q.name, type: q.type, answer: 'refused' } };
  if (!ok) return { reply: respond(msg, q, RCODE_NXDOMAIN, null), decision: { name: q.name, type: q.type, answer: 'nxdomain' } };
  if (q.type === TYPE_AAAA) return { reply: respond(msg, q, 0, null), decision: { name: q.name, type: q.type, answer: 'empty' } };
  return { reply: respond(msg, q, 0, SENTINEL_V4), decision: { name: q.name, type: q.type, answer: 'sentinel' } };
}

export type StubDns = { close(): Promise<void>; port: number };

export async function startStubDns(opts: {
  host: string;
  port: number;
  allow: () => readonly string[];
  mode?: 'allowlist' | 'full';
  onQuery?: (d: DnsDecision) => void;
}): Promise<StubDns> {
  const udp = dgram.createSocket(opts.host.includes(':') ? 'udp6' : 'udp4');
  udp.on('message', (msg, rinfo) => {
    const { reply, decision } = answerQuery(msg, opts.allow(), opts.mode);
    opts.onQuery?.(decision);
    udp.send(reply, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve, reject) => {
    udp.once('error', reject);
    udp.bind(opts.port, opts.host, () => resolve());
  });
  const port = udp.address().port;
  const tcp = net.createServer((sock) => {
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
  });
  await new Promise<void>((resolve, reject) => {
    tcp.once('error', reject);
    tcp.listen(port, opts.host, () => resolve());
  });
  return {
    port,
    close: () =>
      new Promise((resolve) => {
        udp.close();
        tcp.close(() => resolve());
      }),
  };
}
