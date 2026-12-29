/**
 * Fill a fixed request's slots and send it: public addresses only, no redirect
 * followed, a time limit and a size limit. The request's host, path shape,
 * header names and body structure are the person's; a slot value cannot change
 * any of them.
 */
import { publicOnlyFetch } from '../mcp-address.js';
import { SLOT } from './responder-config.js';
import type { ResponderRequest } from './responder-types.js';

export const RESPONDER_TIMEOUT_MS = 20_000;
export const LOOKUP_MAX_BYTES = 64 * 1024;
/** A firewall's whole config comes back from some of these. */
export const ACTION_MAX_BYTES = 1024 * 1024;

export type ResponderSend = (url: string, init: RequestInit) => Promise<Response>;

export type Slots = { value: string; record: string; result?: unknown };

/** What a response field may be to reach a later request. */
const FIELD = /^[A-Za-z0-9_.:-]{1,256}$/;

export const dig = (from: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((at, key) => (at && typeof at === 'object' && Object.hasOwn(at, key) ? (at as Record<string, unknown>)[key] : undefined), from);

function resolve(name: string, slots: Slots): string | number | boolean {
  if (name === 'value') return slots.value;
  if (name === 'record') return slots.record;
  const found = name.startsWith('result.') ? dig(slots.result, name.slice('result.'.length)) : undefined;
  if (typeof found === 'boolean' || (typeof found === 'number' && Number.isFinite(found))) return found;
  if (typeof found === 'string' && FIELD.test(found) && found !== '.' && found !== '..' && !found.includes('--')) return found;
  throw new Error(`the response has no usable \`${name.slice('result.'.length)}\``);
}

export const fillText = (text: string, slots: Slots): string => text.replace(SLOT, (_, name: string) => String(resolve(name, slots)));

function fillBody(body: string, slots: Slots): string {
  if (!new RegExp(SLOT.source).test(body)) return body;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      // A string that is only a slot keeps the field's own type.
      const only = new RegExp(`^${SLOT.source}$`).exec(node);
      return only ? resolve(only[1]!, slots) : fillText(node, slots);
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    return node;
  };
  return JSON.stringify(walk(JSON.parse(body)));
}

/** The request as it goes out. Throws when a slot has nothing safe to hold. */
export function buildRequest(template: ResponderRequest, slots: Slots, key: string): { url: string; init: RequestInit } {
  if (!key || !/^[\x21-\x7e]+$/.test(key)) throw new Error('the key is missing or is not one plain line');
  const url = template.url.replace(SLOT, (_, name: string) => encodeURIComponent(String(resolve(name, slots))));
  // Checked again on the result: same place, same path shape.
  const shape = (raw: string): string => {
    const u = new URL(raw);
    return `${u.origin} ${u.pathname.split('/').length} ${[...u.searchParams.keys()].join('&')} ${u.username}${u.hash}`;
  };
  if (shape(url) !== shape(template.url.replace(SLOT, 'x'))) throw new Error('the value would change where the request goes');
  const headers = Object.fromEntries(Object.entries(template.headers).map(([name, v]) => [name, v.split('{key}').join(key)]));
  return { url, init: { method: template.method, headers, ...(template.body === null ? {} : { body: fillBody(template.body, slots) }) } };
}

export type Sent =
  | { ok: true; status: number; text: string }
  /** `sent: false`: nothing reached the vendor. `unknown`: it may or may not have acted. */
  | { ok: false; unknown: boolean; why: string };

async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString('utf8');
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
}

/**
 * One request, once. A redirect is an answer, not somewhere to go. A response
 * past the limit is thrown away whole: cutting one could turn part of a value
 * into another value.
 */
export async function sendRequest(
  request: { url: string; init: RequestInit },
  max: number,
  send: ResponderSend = publicOnlyFetch,
  timeoutMs = RESPONDER_TIMEOUT_MS,
): Promise<Sent> {
  let status = 0;
  try {
    const res = await send(request.url, { ...request.init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    status = res.status;
    if (status >= 300 && status < 400) {
      await res.body?.cancel().catch(() => {});
      // A 303 often follows a write that was made.
      return { ok: false, unknown: request.init.method !== 'GET', why: `the server answered with a redirect (${status}), which is not followed` };
    }
    // The status only: a vendor's error text can echo the key, and a cut echo would slip past redaction.
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, unknown: status >= 500, why: `the server answered ${status}` };
    }
    const text = await readCapped(res, max);
    // The vendor took it; only its answer is unusable.
    if (text === null) return { ok: false, unknown: true, why: `the answer is larger than ${max / 1024} KB` };
    return { ok: true, status, text };
  } catch (err) {
    return { ok: false, unknown: true, why: status ? `the answer (${status}) could not be read` : `no answer: ${err instanceof Error ? err.message : String(err)}` };
  }
}
