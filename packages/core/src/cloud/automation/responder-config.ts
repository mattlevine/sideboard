/**
 * The checks a responder config passes before anything in it is used
 * (docs/system/cloud-automations-actions.md). One bad part refuses the whole
 * config: a typo must not quietly drop a rail.
 */
import { localMcpUrlReason } from '../mcp-address.js';
import { MODEL_KEY } from './responder-model-key.js';
import type { ResponderAction, ResponderConfig, ResponderLookup, ResponderRequest } from './responder-types.js';
import { addressRange, valueTypeReason } from './responder-values.js';

/**
 * A read made just before an undo, for an API whose action response does not
 * name what it created. The one element of `list` matching `where` is what
 * `{result.*}` in the undo then reads.
 */
export interface ResponderUndoFind {
  request: ResponderRequest;
  /** Dot path of an array in the response. */
  list: string;
  where: Record<string, string>;
}

/**
 * A read that says whether what an action did still holds, for one that leaves
 * no thing of its own to look up: the field at `until` is a time still to come.
 * An action with `undoFind` needs none, since that read finds what it made.
 */
export interface ResponderInForce {
  request: ResponderRequest;
  until: string;
}

export type ResponderHostAction = ResponderAction & { undoFind?: ResponderUndoFind; inForce?: ResponderInForce };
export type ResponderHostConfig = Omit<ResponderConfig, 'actions'> & { actions: ResponderHostAction[] };

/**
 * The slots a request may hold. `{value}` is the model's, checked; `{key}` is
 * the responder's key, in headers only; `{record}` is the host's id of the
 * action; `{result.<field>}` is read from a response.
 */
export const SLOT = /\{(value|key|record|result\.[A-Za-z0-9_.]+)\}/g;

type Slot = 'value' | 'record' | 'result';

const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const HEADER = /^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/;
/** Headers that change where a request goes or how it is framed. */
const HOST_HEADERS = /^(host|content-length|transfer-encoding|connection|upgrade|te|trailer|proxy-.*|x-forwarded-.*|x-http-method-override)$/i;
/** Characters that draw nothing: a text holding one reads as another. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
/** A host as typed: a lowercase ASCII name (a capital `I` reads as `l`) or bracketed IPv6 address, and maybe a port. */
const AUTHORITY = /^([a-z0-9.-]+|\[[0-9a-f:]+\])(:\d{1,5})?$/;
/** The confirmation shows every request whole, so none may push what follows it out of sight. */
const HEADERS_MAX = 20;
const HEADER_NAME_MAX = 64;
const HEADER_VALUE_MAX = 500;
const BODY_LINES_MAX = 100;
const WHERE_MAX = 10;
const FIND_TEXT_MAX = 200;
const BLANK_LINE = /\n[^\S\n]*\n/;
const PADDING = /[^\S\n]{80}/;

export class ResponderConfigError extends Error {
  constructor(message: string) {
    super(`Responder config refused: ${message}.`);
    this.name = 'ResponderConfigError';
  }
}

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new ResponderConfigError(what);
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const count = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10_000;

function object(raw: unknown, keys: string[], at: string): Record<string, unknown> {
  need(isRecord(raw), `${at} is not an object`);
  for (const key of Object.keys(raw)) need(keys.includes(key), `${at} has an unknown field \`${key}\``);
  return raw;
}

function strings(raw: unknown, at: string): string[] {
  need(Array.isArray(raw) && raw.every((s) => typeof s === 'string' && s), `${at} is not a list of strings`);
  return raw as string[];
}

/** The slots in a text, each one allowed here. */
function slots(text: string, allowed: readonly Slot[], at: string): Slot[] {
  return [...text.matchAll(SLOT)].map(([whole, name]) => {
    const slot = name!.split('.')[0] as Slot;
    need(allowed.includes(slot), `${at} may not hold ${whole}`);
    return slot;
  });
}

function urlSlots(url: unknown, allowed: readonly Slot[], at: string): Slot[] {
  need(typeof url === 'string' && url.length <= 2000, `${at} has no url`);
  need(!UNSEEN.test(url), `${at} url has hidden characters`);
  // No brace may sit in the scheme, host or port, and nothing may be read as another separator.
  need(/^https:\/\/[^/?#{}\\@\s]+([/?][^#\\\s]*)?$/.test(url), `${at} url is not a plain https URL with its host written out`);
  const bare = url.replace(SLOT, 'x');
  need(!/[{}]/.test(bare), `${at} url has an unknown slot`);
  const why = localMcpUrlReason(bare);
  need(!why, `${at} url is ${why}`);
  // What is read has to be where it goes: a look-alike letter, `%2e` or another kind of full stop parses as some other text.
  const [, authority, path] = /^https:\/\/([^/?#]*)([^?#]*)/.exec(bare)!;
  const host = AUTHORITY.exec(authority!)?.[1];
  const parsed = new URL(bare);
  need(host && parsed.hostname === host, `${at} url host is not written as the plain lowercase name it connects to`);
  // `..` in any spelling (`%2e%2e`) is resolved away before the request leaves.
  need(parsed.pathname === (path || '/'), `${at} url path is not written as the path it connects to`);
  const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
  for (const pair of query.split('&')) need(!/[{}]/.test(pair.split('=')[0]!), `${at} url has a slot in a query name`);
  return slots(url, allowed, `${at} url`);
}

/** A body with slots is JSON, and a slot only ever sits inside one of its strings. */
function bodySlots(body: unknown, allowed: readonly Slot[], at: string): Slot[] {
  need(body === null || (typeof body === 'string' && body.length <= 20_000), `${at} body is not text or null`);
  need(
    body === null || (body.split('\n').length <= BODY_LINES_MAX && !BLANK_LINE.test(body) && !PADDING.test(body)),
    `${at} body is padded out: no blank lines, long runs of spaces or more than ${BODY_LINES_MAX} lines`,
  );
  // Not `SLOT.test`: a global regex remembers where it was.
  if (body === null || !new RegExp(SLOT.source).test(body)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new ResponderConfigError(`${at} body has a slot and is not JSON`);
  }
  const found: Slot[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      found.push(...slots(node, allowed, `${at} body`));
      // Inside SQL or a sentence the model's value is a quoted literal, never a bare word.
      if (/\s/.test(node)) {
        const unquoted = node.replace(/'\{(value|result\.[A-Za-z0-9_.]+)\}'/g, '');
        need(!/\{(value|result\.[A-Za-z0-9_.]+)\}/.test(unquoted), `${at} body must write the slot as '{value}' inside a longer string`);
      }
    } else if (Array.isArray(node)) node.forEach(walk);
    else if (isRecord(node)) {
      for (const [key, value] of Object.entries(node)) {
        need(!new RegExp(SLOT.source).test(key), `${at} body has a slot in a field name`);
        walk(value);
      }
    }
  };
  walk(parsed);
  return found;
}

/** A request's shape, and every slot it holds. */
function request(raw: unknown, methods: readonly string[], allowed: readonly Slot[], at: string): Slot[] {
  const r = object(raw, ['method', 'url', 'headers', 'body'], at);
  need(typeof r.method === 'string' && methods.includes(r.method), `${at} method is not one of ${methods.join(', ')}`);
  need(isRecord(r.headers) && Object.keys(r.headers).length <= HEADERS_MAX, `${at} has no headers, or more than ${HEADERS_MAX}`);
  const names = new Set<string>();
  let keyed = false;
  for (const [name, value] of Object.entries(r.headers)) {
    need(name.length <= HEADER_NAME_MAX, `${at} has a header name longer than ${HEADER_NAME_MAX} characters`);
    need(HEADER.test(name) && !HOST_HEADERS.test(name) && !names.has(name.toLowerCase()), `${at} header \`${name}\` is not allowed`);
    names.add(name.toLowerCase());
    need(typeof value === 'string' && /^[\x20-\x7e]*$/.test(value), `${at} header \`${name}\` is not one line of plain text`);
    need(value.length <= HEADER_VALUE_MAX, `${at} header \`${name}\` is longer than ${HEADER_VALUE_MAX} characters`);
    const rest = value.split('{key}').join('');
    need(!new RegExp(SLOT.source).test(rest), `${at} header \`${name}\` may hold only {key}`);
    keyed ||= rest !== value;
  }
  need(keyed, `${at} sends no {key} in a header`);
  return [...urlSlots(r.url, allowed, at), ...bodySlots(r.body, allowed, at)];
}

function described(t: Record<string, unknown>, at: string): void {
  need(typeof t.name === 'string' && NAME.test(t.name), `${at} has no plain name`);
  need(typeof t.description === 'string' && t.description.length <= 1000, `${at} has no description`);
  need(!UNSEEN.test(t.description), `${at} description has hidden characters`);
  need(!PADDING.test(t.description), `${at} description is padded out`);
  need(t.value === 'address' || t.value === 'account' || t.value === 'key', `${at} value type is unknown`);
  need(typeof t.keyName === 'string' && KEY_NAME.test(t.keyName), `${at} names no key`);
  need(t.keyName !== MODEL_KEY, `${at} may not use the model key`);
  need(count(t.maxPerAlert), `${at} maxPerAlert is not a whole number`);
}

function lookup(raw: unknown): ResponderLookup {
  const l = object(raw, ['name', 'description', 'value', 'run', 'keyName', 'maxPerAlert'], 'a lookup');
  const at = `lookup ${String(l.name)}`;
  described(l, at);
  need(request(l.run, ['GET', 'POST'], ['value'], at).includes('value'), `${at} does not use {value}`);
  return l as unknown as ResponderLookup;
}

export function parseResponderAction(raw: unknown): ResponderHostAction {
  const a = object(raw, ['name', 'description', 'value', 'run', 'undo', 'undoFind', 'inForce', 'keyName', 'maxPerAlert', 'maxPerDay'], 'an action');
  const at = `action ${String(a.name)}`;
  described(a, at);
  need(count(a.maxPerDay), `${at} maxPerDay is not a whole number`);
  // An action disables; it never deletes. Undoing one may (removing a block).
  need(request(a.run, METHODS.filter((m) => m !== 'DELETE'), ['value', 'record'], at).includes('value'), `${at} does not use {value}`);
  need(a.undo === null || isRecord(a.undo), `${at} says neither how to undo it nor null`);
  if (a.undo !== null) {
    need(request(a.undo, METHODS, ['value', 'record', 'result'], `${at} undo`).some((s) => s !== 'record'), `${at} undo names nothing`);
  }
  if (a.undoFind !== undefined) {
    need(a.undo !== null, `${at} has undoFind and no undo`);
    const find = object(a.undoFind, ['request', 'list', 'where'], `${at} undoFind`);
    request(find.request, ['GET'], ['value', 'record'], `${at} undoFind`);
    need(typeof find.list === 'string' && find.list.length <= FIND_TEXT_MAX && /^[A-Za-z0-9_.]+$/.test(find.list), `${at} undoFind has no list`);
    need(isRecord(find.where) && Object.keys(find.where).length > 0, `${at} undoFind matches nothing`);
    need(Object.keys(find.where).length <= WHERE_MAX, `${at} undoFind matches on more than ${WHERE_MAX} fields`);
    for (const [field, value] of Object.entries(find.where)) {
      need(typeof value === 'string', `${at} undoFind where is not text`);
      for (const part of [field, value]) need(part.length <= FIND_TEXT_MAX && !PADDING.test(part), `${at} undoFind where is too long or padded out`);
      slots(value, ['value', 'record'], `${at} undoFind where`);
    }
  }
  if (a.inForce !== undefined) {
    const check = object(a.inForce, ['request', 'until'], `${at} inForce`);
    need(request(check.request, ['GET'], ['value', 'record'], `${at} inForce`).includes('value'), `${at} inForce does not use {value}`);
    need(typeof check.until === 'string' && check.until.length <= FIND_TEXT_MAX && /^[A-Za-z0-9_.]+$/.test(check.until), `${at} inForce names no field`);
  }
  return a as unknown as ResponderHostAction;
}

/** The config as given, or a `ResponderConfigError`. */
export function parseResponderConfig(raw: unknown): ResponderHostConfig {
  const c = object(raw, ['model', 'actions', 'lookups', 'protected', 'maxCallsPerDay', 'mode'], 'the config');
  need(typeof c.model === 'string' && c.model, 'it names no model');
  need(c.mode === 'act' || c.mode === 'ask', 'mode is not `act` or `ask`');
  need(count(c.maxCallsPerDay), 'maxCallsPerDay is not a whole number');
  need(Array.isArray(c.actions) && c.actions.length <= 20, 'actions is not a short list');
  need(Array.isArray(c.lookups) && c.lookups.length <= 20, 'lookups is not a short list');
  const protect = object(c.protected, ['addresses', 'accounts', 'keys'], 'protected');
  for (const entry of strings(protect.addresses, 'protected.addresses')) need(addressRange(entry), `protected address \`${entry}\` is not an address or range`);
  // An entry no value could be (an email, `{uuid}`, a trailing space) would protect nothing.
  for (const type of ['account', 'key'] as const) {
    for (const entry of strings(protect[`${type}s`], `protected.${type}s`)) need(!valueTypeReason(type, entry), `protected ${type} \`${entry}\` is not a ${type} id`);
  }
  for (const list of [c.actions.map(parseResponderAction), c.lookups.map(lookup)]) {
    need(new Set(list.map((t) => t.name)).size === list.length, 'two tools share a name');
  }
  return c as unknown as ResponderHostConfig;
}
