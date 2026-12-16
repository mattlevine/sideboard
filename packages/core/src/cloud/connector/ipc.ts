/**
 * The connector IPC protocol (docs/system/self-hosted-cloud.md §17.1), fully
 * listed. The child is a protocol adapter: it ends TLS, parses HTTP and
 * forwards every request here. It asserts nothing the host trusts; a grant id
 * or scope in a request is ignored because the host decides from the bearer.
 *
 * Host → child: `cert`, `edge`, `state`, `response`, `close`, `shutdown`.
 * Child → host: `request`, `stream-cancel`, `stats`.
 *
 * Frames on the socket are a 4-byte big-endian length, then that many bytes of
 * UTF-8 JSON. Parsing is strict: an unknown type, a missing field, an extra
 * field or a value over its bound is dropped (and counted), never guessed at.
 */

export const IPC_MAX_FRAME = 2 * 1024 * 1024;
/** Request and response bodies, as the child reads them off the wire (and #566's `/mcp` limit). */
export const IPC_MAX_BODY = 1024 * 1024;

/** Request headers the child passes through. Everything else stays in the child. */
export const FORWARDED_HEADERS = ['host', 'authorization', 'content-type', 'accept', 'cookie', 'origin', 'mcp-protocol-version', 'mcp-session-id'] as const;

export type ConnectorRequest = {
  reqId: number;
  /** The client's address as the edge saw it ('' when unknown). Rate limits only; never authority. */
  peer: string;
  method: string;
  /** Path and query, as received. */
  path: string;
  headers: Partial<Record<(typeof FORWARDED_HEADERS)[number], string>>;
  /** UTF-8 body ('' for none). */
  body: string;
};

export type ConnectorResponse = { status: number; headers: Record<string, string>; body: string };

export type ConnectorServingState = 'serving' | 'hold' | 'draining' | 'stopped';

export type HostToChild =
  | { type: 'cert'; chain: string; key: string }
  | { type: 'edge'; credential: string; tunnelUrl: string; host: string }
  | { type: 'state'; state: ConnectorServingState }
  | ({ type: 'response'; reqId: number } & ConnectorResponse)
  | { type: 'close'; reqId: number }
  | { type: 'shutdown' };

export type ChildToHost =
  | ({ type: 'request' } & ConnectorRequest)
  | { type: 'stream-cancel'; reqId: number }
  | { type: 'stats'; open: number; served: number; refused: number; tunnel: 'connecting' | 'connected' | 'closed'; error?: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: string[]) => {
  const have = Object.keys(o).sort();
  const want = [...keys].sort();
  return have.length === want.length && have.every((k, i) => k === want[i]);
};
const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const reqId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

/** A child-to-host message, or null. The host's only parser for what the child says. */
export function parseChildMessage(raw: unknown): ChildToHost | null {
  if (!isObj(raw)) return null;
  switch (raw.type) {
    case 'request': {
      if (!exactKeys(raw, ['type', 'reqId', 'peer', 'method', 'path', 'headers', 'body'])) return null;
      if (!reqId(raw.reqId) || !str(raw.peer, 128) || !str(raw.method, 16) || !/^[A-Z]{3,7}$/.test(raw.method) || !str(raw.path, 8192) || !str(raw.body, IPC_MAX_BODY)) return null;
      if (!raw.path.startsWith('/') || !isObj(raw.headers)) return null;
      const headers: ConnectorRequest['headers'] = {};
      for (const [k, v] of Object.entries(raw.headers)) {
        if (!(FORWARDED_HEADERS as readonly string[]).includes(k) || !str(v, 16 * 1024)) return null;
        headers[k as (typeof FORWARDED_HEADERS)[number]] = v;
      }
      return { type: 'request', reqId: raw.reqId, peer: raw.peer, method: raw.method, path: raw.path, headers, body: raw.body };
    }
    case 'stream-cancel':
      return exactKeys(raw, ['type', 'reqId']) && reqId(raw.reqId) ? { type: 'stream-cancel', reqId: raw.reqId } : null;
    case 'stats': {
      const keys = Object.keys(raw);
      if (!keys.every((k) => ['type', 'open', 'served', 'refused', 'tunnel', 'error'].includes(k))) return null;
      const n = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
      if (!n(raw.open) || !n(raw.served) || !n(raw.refused) || !['connecting', 'connected', 'closed'].includes(String(raw.tunnel))) return null;
      if (raw.error !== undefined && !str(raw.error, 500)) return null;
      return { type: 'stats', open: raw.open as number, served: raw.served as number, refused: raw.refused as number, tunnel: raw.tunnel as 'connecting', ...(raw.error ? { error: raw.error as string } : {}) };
    }
    default:
      return null;
  }
}

/** A host-to-child message, or null. The child's parser (it trusts the host, but still drops malformed frames). */
export function parseHostMessage(raw: unknown): HostToChild | null {
  if (!isObj(raw)) return null;
  switch (raw.type) {
    case 'cert':
      return str(raw.chain, 64 * 1024) && str(raw.key, 16 * 1024) ? { type: 'cert', chain: raw.chain, key: raw.key } : null;
    case 'edge':
      return str(raw.credential, 4096) && str(raw.tunnelUrl, 2048) && str(raw.host, 253) ? { type: 'edge', credential: raw.credential, tunnelUrl: raw.tunnelUrl, host: raw.host } : null;
    case 'state':
      return ['serving', 'hold', 'draining', 'stopped'].includes(String(raw.state)) ? { type: 'state', state: raw.state as ConnectorServingState } : null;
    case 'response': {
      if (!reqId(raw.reqId) || typeof raw.status !== 'number' || !isObj(raw.headers) || !str(raw.body, IPC_MAX_BODY * 2)) return null;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.headers)) if (typeof v === 'string') headers[k] = v;
      return { type: 'response', reqId: raw.reqId, status: raw.status, headers, body: raw.body };
    }
    case 'close':
      return reqId(raw.reqId) ? { type: 'close', reqId: raw.reqId } : null;
    case 'shutdown':
      return { type: 'shutdown' };
    default:
      return null;
  }
}

/** Length-prefixed JSON frames. */
export function encodeIpcFrame(msg: HostToChild | ChildToHost): Buffer {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  if (body.length > IPC_MAX_FRAME) throw new Error('IPC frame too large');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Feed bytes; get whole frames' parsed JSON. A frame over the limit ends the stream (`onOversize`). */
export class IpcFrameReader {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly onFrame: (value: unknown) => void, private readonly onOversize: () => void) {}
  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > IPC_MAX_FRAME) {
        this.buf = Buffer.alloc(0);
        this.onOversize();
        return;
      }
      if (this.buf.length < 4 + len) return;
      const body = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      let value: unknown;
      try {
        value = JSON.parse(body.toString('utf8'));
      } catch {
        value = null;
      }
      this.onFrame(value);
    }
  }
}
