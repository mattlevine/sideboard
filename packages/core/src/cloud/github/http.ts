import http, { type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import { carriesGithubToken } from './credentials.js';

/** The GitHub proxy's HTTP plumbing (proxy.ts): what is read from a workspace's request and what is carried on. */

export const MAX_API_BODY = 40 * 1024 * 1024;
export const MAX_GRAPHQL_BODY = 1024 * 1024;
export const MAX_COMMANDS = 1024 * 1024;
const REQUEST_HEADERS = ['accept', 'accept-encoding', 'content-encoding', 'content-type', 'git-protocol', 'graphql-features', 'if-modified-since', 'if-none-match', 'range', 'user-agent', 'x-github-api-version'];
const DROPPED_RESPONSE = /^(connection|keep-alive|transfer-encoding|upgrade|proxy-.*|set-cookie|strict-transport-security|alt-svc|trailer)$/i;

/** A refusal with the status the workspace gets; the proxy audits it. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const onlyRepo = (repo: string) => new Refused(403, `this workspace can write only to ${repo}`);

/** The credential the request carries: a placeholder, or somebody else's. */
export function presented(req: IncomingMessage): string | null {
  const header = req.headers.authorization?.trim();
  if (!header) return null;
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
  if (basic) {
    const text = Buffer.from(basic[1]!, 'base64').toString('utf8');
    const at = text.indexOf(':');
    const user = at < 0 ? text : text.slice(0, at);
    const pass = at < 0 ? '' : text.slice(at + 1);
    return pass || (user === 'x-access-token' || !user ? null : user);
  }
  return /^(?:Bearer|token)\s+(\S+)$/i.exec(header)?.[1] ?? header;
}

/**
 * A GitHub credential a request carries other than as the launch's placeholder:
 * a cookie, or a token in its address, a header, or either half of Basic. The
 * checkout may hold the person's own token (an env file): wherever an agent
 * puts it, it goes no further (§2.5).
 */
export function otherCredential(req: IncomingMessage): string | null {
  if (req.headers.cookie) return 'a cookie (a web sign-in)';
  const spots = [(req.url ?? '').replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))];
  for (const [name, value] of Object.entries(req.headers)) {
    const basic = name === 'authorization' ? /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(value).trim())?.[1] : undefined;
    spots.push(basic ? Buffer.from(basic, 'base64').toString('utf8') : String(value));
  }
  return spots.some(carriesGithubToken) ? 'a GitHub token of your own' : null;
}

export function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Refused(413, 'the request is too large'));
        req.pause();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function json(buf: Buffer): unknown {
  if (buf.length === 0) return undefined;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Refused(400, 'the request body must be JSON');
  }
}

/** Only the headers GitHub needs: nothing else of the workspace's request goes with it. */
export function outgoingHeaders(req: IncomingMessage, authorization: string | undefined): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const name of REQUEST_HEADERS) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  headers['user-agent'] ??= 'sideboard-cloud-host';
  if (authorization) headers.authorization = authorization;
  return headers;
}

export function openUpstream(url: string, method: string, headers: OutgoingHttpHeaders, signal: AbortSignal) {
  const target = new URL(url);
  return (target.protocol === 'http:' ? http : https).request(target, { method, headers, signal });
}

export function responseHeaders(res: IncomingMessage): OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(res.headers).filter(([k]) => !DROPPED_RESPONSE.test(k)));
}
