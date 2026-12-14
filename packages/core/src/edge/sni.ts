/**
 * Read the SNI hostname from the first bytes of a TLS connection (a
 * ClientHello in one or more TLS records) without decrypting anything.
 */
export type SniResult = { status: 'need-more' } | { status: 'invalid' } | { status: 'ok'; host: string };

/** A ClientHello larger than this is refused (real ones are a few KB). */
const MAX_CLIENT_HELLO_BYTES = 16 * 1024;

export function parseSni(buf: Buffer): SniResult {
  // Reassemble handshake bytes from consecutive TLS records.
  const hs: Buffer[] = [];
  let off = 0;
  let have = 0;
  let need = -1;
  while (off + 5 <= buf.length) {
    if (buf[off] !== 0x16 || buf[off + 1] !== 0x03) return { status: 'invalid' };
    const len = buf.readUInt16BE(off + 3);
    if (off + 5 + len > buf.length) break;
    hs.push(buf.subarray(off + 5, off + 5 + len));
    have += len;
    off += 5 + len;
    if (need < 0 && have >= 4) {
      const first = Buffer.concat(hs);
      if (first[0] !== 0x01) return { status: 'invalid' };
      need = 4 + ((first[1]! << 16) | (first[2]! << 8) | first[3]!);
    }
    if (need >= 0 && have >= need) break;
  }
  if (buf.length > MAX_CLIENT_HELLO_BYTES) return { status: 'invalid' };
  if (need < 0 || have < need) {
    if (buf.length >= 1 && buf[0] !== 0x16) return { status: 'invalid' };
    return { status: 'need-more' };
  }
  const hello = Buffer.concat(hs).subarray(4, need);
  try {
    let p = 2 + 32; // version, random
    p += 1 + hello[p]!; // session id
    p += 2 + hello.readUInt16BE(p); // cipher suites
    p += 1 + hello[p]!; // compression
    if (p + 2 > hello.length) return { status: 'invalid' };
    const extEnd = p + 2 + hello.readUInt16BE(p);
    p += 2;
    while (p + 4 <= extEnd) {
      const type = hello.readUInt16BE(p);
      const len = hello.readUInt16BE(p + 2);
      p += 4;
      if (type === 0x0000) {
        let q = p + 2;
        const listEnd = p + 2 + hello.readUInt16BE(p);
        while (q + 3 <= listEnd) {
          const nameType = hello[q]!;
          const nameLen = hello.readUInt16BE(q + 1);
          if (nameType === 0) {
            const host = hello.subarray(q + 3, q + 3 + nameLen).toString('ascii').toLowerCase();
            return /^[a-z0-9.-]+$/.test(host) ? { status: 'ok', host } : { status: 'invalid' };
          }
          q += 3 + nameLen;
        }
      }
      p += len;
    }
    return { status: 'invalid' };
  } catch {
    return { status: 'invalid' };
  }
}

/**
/** The longest PROXY v1 line, without its CRLF (spec: 107 bytes). */
const PROXY_V1_MAX_LINE = 107;

/**
 * A PROXY protocol v1 header (`PROXY TCP4 <src> <dst> <sport> <dport>\r\n`),
 * which Fly's `proxy_proto` handler puts before the client's bytes so the edge
 * learns the client's address. `rest` is what follows it (the ClientHello).
 */
export function parseProxyV1(buf: Buffer): { status: 'ok'; source: string | undefined; rest: Buffer } | { status: 'need-more' } | { status: 'invalid' } {
  const end = buf.indexOf('\r\n');
  if (end < 0) {
    const startsRight = 'PROXY '.startsWith(buf.toString('latin1', 0, 6));
    return startsRight && buf.length < PROXY_V1_MAX_LINE + 2 ? { status: 'need-more' } : { status: 'invalid' };
  }
  const parts = buf.toString('latin1', 0, end).split(' ');
  if (parts[0] !== 'PROXY' || end > PROXY_V1_MAX_LINE) return { status: 'invalid' };
  const source = parts[1] === 'TCP4' || parts[1] === 'TCP6' ? parts[2] : undefined;
  return { status: 'ok', source, rest: buf.subarray(end + 2) };
}
