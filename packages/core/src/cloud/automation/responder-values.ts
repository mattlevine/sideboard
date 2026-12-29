/**
 * What a value the model names has to be before anything is done with it: the
 * right shape, seen verbatim, and not protected
 * (docs/system/cloud-automations-actions.md). Everything here says no when it
 * is not sure.
 */
import { BlockList, isIP } from 'node:net';
import { isForbiddenAddress } from '../workspace/egress-policy.js';
import type { ResponderConfig, ResponderValueType } from './responder-types.js';

/**
 * Public IPv6 is global unicast, `2000::/3`; nothing outside it passes. That
 * also refuses every IPv4-in-IPv6 form, which the protected list could not see
 * through (6to4 and Teredo inside it are refused by `isForbiddenAddress`).
 */
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
/** The old 6to4 relay range, which `isForbiddenAddress` lets through. */
const relayV4 = new BlockList();
relayV4.addSubnet('192.88.99.0', 24, 'ipv4');

/**
 * An account or key id: letters, digits, `_` and `-`, at least 6 long, with a
 * digit (so no ordinary word passes), starting and ending on a letter or digit,
 * with no `--` (a comment in SQL).
 */
const ID = /^(?=.*\d)[A-Za-z0-9][A-Za-z0-9_-]{4,126}[A-Za-z0-9]$/;

/** Why this is not a value of that type, or null. */
export function valueTypeReason(type: ResponderValueType, value: string): string | null {
  if (type === 'address') {
    const kind = isIP(value);
    if (!kind || value.includes('%')) return 'not one IP address';
    if (isForbiddenAddress(value)) return 'not a public address';
    if (kind === 6 && (value.includes('.') || !globalV6.check(value, 'ipv6'))) return 'not a public address';
    if (kind === 4 && relayV4.check(value, 'ipv4')) return 'not a public address';
    return null;
  }
  if (type !== 'account' && type !== 'key') return 'an unknown value type';
  return ID.test(value) && !value.includes('--') ? null : `not a ${type} id`;
}

/** What may not touch a value for it to stand alone in a text. */
const boundaries: Record<'ipv4' | 'ipv6' | 'id', { before: RegExp; after: RegExp }> = {
  // `203.0.113.5` is not in `203.0.113.50`, but is in `203.0.113.5:443` and at the end of a sentence.
  ipv4: { before: /(\d|\d\.)$/, after: /^(\d|\.\d)/ },
  ipv6: { before: /([0-9A-Fa-f]|[0-9A-Fa-f:]:|\.)$/, after: /^([0-9A-Fa-f]|:[0-9A-Fa-f:]|\.\d)/ },
  id: { before: /[A-Za-z0-9_-]$/, after: /^[A-Za-z0-9_-]/ },
};

/** Whether the value is in the text as itself, not as part of a longer one. */
export function appearsIn(text: string, type: ResponderValueType, value: string): boolean {
  if (!value) return false;
  const { before, after } = boundaries[type !== 'address' ? 'id' : isIP(value) === 6 ? 'ipv6' : 'ipv4'];
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    if (!before.test(text.slice(Math.max(0, at - 2), at)) && !after.test(text.slice(at + value.length, at + value.length + 2))) return true;
  }
  return false;
}

/** The same address however it is spelled; an id only as written, since some are case sensitive. */
export function sameValue(type: ResponderValueType, a: string, b: string): boolean {
  if (a === b) return true;
  if (type !== 'address' || isIP(a) !== 6 || isIP(b) !== 6) return false;
  const one = new BlockList();
  one.addAddress(a, 'ipv6');
  return one.check(b, 'ipv6');
}

/** Ids compare without case or dashes, so no other spelling of a protected one gets past. */
const plain = (id: string): string => id.toLowerCase().replace(/-/g, '');

/** A protected entry as `net` takes it, or null when it is neither an address nor a range. */
export function addressRange(entry: string): { net: string; bits: number; type: 'ipv4' | 'ipv6' } | null {
  const [net = '', prefix, extra] = entry.split('/');
  const kind = isIP(net);
  if (!kind || net.includes('%') || extra !== undefined) return null;
  const max = kind === 4 ? 32 : 128;
  if (prefix !== undefined && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > max)) return null;
  return { net, bits: prefix === undefined ? max : Number(prefix), type: kind === 4 ? 'ipv4' : 'ipv6' };
}

export interface ResponderGuard {
  /** Never acted on, beyond the config's list: ids of the host's own keys. */
  keyIds: readonly string[];
  /** Secret values the host holds. A value that is one, or part of one, is never used. */
  secrets: readonly string[];
}

/** Why this value may never be acted on, or null. Call `valueTypeReason` first. */
export function protectedReason(protect: ResponderConfig['protected'], guard: ResponderGuard, type: ResponderValueType, value: string): string | null {
  if (guard.secrets.some((s) => s && (s.includes(value) || value.includes(s)))) return 'it is part of a key this host holds';
  if (type === 'address') {
    const list = new BlockList();
    for (const entry of protect.addresses) {
      const range = addressRange(entry);
      if (!range) return 'the protected list has an entry that is not an address';
      list.addSubnet(range.net, range.bits, range.type);
    }
    return list.check(value, isIP(value) === 6 ? 'ipv6' : 'ipv4') ? 'a protected address' : null;
  }
  const listed = type === 'account' ? protect.accounts : [...protect.keys, ...guard.keyIds];
  return listed.some((id) => plain(id) === plain(value)) ? `a protected ${type}` : null;
}
