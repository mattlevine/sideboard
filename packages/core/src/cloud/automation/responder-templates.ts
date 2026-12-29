/**
 * Ready-made responder actions and lookups
 * (docs/system/cloud-automations-actions.md). None has been run against a real
 * account.
 */
import { parseResponderAction, ResponderConfigError, type ResponderHostAction } from './responder-config.js';
import type { ResponderLookup } from './responder-types.js';

interface Caps {
  name?: string;
  /** The responder's own key, in its store. */
  keyName: string;
  maxPerAlert?: number;
  maxPerDay?: number;
}

function id(value: string, what: string, shape = /^[A-Za-z0-9_-]{1,100}$/): string {
  if (!shape.test(value)) throw new ResponderConfigError(`${what} \`${value}\` is not one`);
  return value;
}

/**
 * Block an address in one Vercel project's firewall, and unblock it.
 *
 * `PATCH /v1/security/firewall/config` changes one thing in the live config.
 * It is not the draft the dashboard and CLI stage (`/config/draft`) and
 * publish (`…/draft/activate`), and nothing here publishes a draft. Vercel's
 * docs for the team-wide counterpart say a pending draft is kept; for this
 * project call they say nothing, so that is not verified.
 *
 * The rule carries the action's id in its note. The undo reads the live rules
 * and removes only the one with that note, so a block someone else made of the
 * same address stays.
 */
export function vercelAddressBlock(opts: Caps & { projectId: string; teamId: string; hostname?: string }): ResponderHostAction {
  const query = `projectId=${id(opts.projectId, 'projectId')}&teamId=${id(opts.teamId, 'teamId')}`;
  const url = `https://api.vercel.com/v1/security/firewall/config?${query}`;
  const hostname = opts.hostname === undefined || opts.hostname === '*' ? '*' : id(opts.hostname, 'hostname', /^[A-Za-z0-9.-]{1,253}$/);
  const headers = { authorization: 'Bearer {key}', 'content-type': 'application/json' };
  return parseResponderAction({
    name: opts.name ?? 'block_address',
    description:
      'Block one IP address in the Vercel firewall. It is live at once, without a publish step. It does not publish pending draft changes (not verified against a live account), and publishing a draft made before this block may remove it.',
    value: 'address',
    keyName: opts.keyName,
    maxPerAlert: opts.maxPerAlert ?? 3,
    maxPerDay: opts.maxPerDay ?? 10,
    run: {
      method: 'PATCH',
      url,
      headers,
      body: JSON.stringify({ action: 'ip.insert', id: null, value: { hostname, ip: '{value}', action: 'deny', notes: 'sideboard {record}' } }),
    },
    undo: { method: 'PATCH', url, headers, body: JSON.stringify({ action: 'ip.remove', id: '{result.id}', value: null }) },
    undoFind: {
      request: { method: 'GET', url: `https://api.vercel.com/v1/security/firewall/config/active?${query}`, headers: { authorization: 'Bearer {key}' }, body: null },
      list: 'ips',
      where: { notes: 'sideboard {record}' },
    },
  });
}

/**
 * Ban a Supabase Auth account, and lift the ban (`ban_duration` on
 * `PUT /auth/v1/admin/users/{id}`; `none` lifts it). A secret key
 * (`sb_secret_…`) goes in `apikey` alone; the legacy `service_role` JWT also
 * needs `Authorization`.
 */
export function supabaseAccountBan(opts: Caps & { projectRef: string; legacyServiceRole?: boolean }): ResponderHostAction {
  const url = `https://${id(opts.projectRef, 'projectRef', /^[a-z0-9]{8,40}$/)}.supabase.co/auth/v1/admin/users/{value}`;
  const headers: Record<string, string> = {
    apikey: '{key}',
    'content-type': 'application/json',
    ...(opts.legacyServiceRole ? { authorization: 'Bearer {key}' } : {}),
  };
  const request = (duration: string) => ({ method: 'PUT', url, headers, body: JSON.stringify({ ban_duration: duration }) });
  return parseResponderAction({
    name: opts.name ?? 'ban_account',
    description:
      'Ban one Supabase Auth account: it cannot sign in or refresh its session. An access token it already holds works until it expires. Undo lifts any ban on the account, an earlier one too.',
    value: 'account',
    keyName: opts.keyName,
    maxPerAlert: opts.maxPerAlert ?? 1,
    maxPerDay: opts.maxPerDay ?? 5,
    run: request('876000h'),
    undo: request('none'),
    // The read carries the same key and no body: a banned account has `banned_until` to come.
    inForce: {
      request: { method: 'GET', url, headers: { apikey: '{key}', ...(opts.legacyServiceRole ? { authorization: 'Bearer {key}' } : {}) }, body: null },
      until: 'banned_until',
    },
  });
}

/**
 * Read one Supabase Auth account (`GET /auth/v1/admin/users/{id}`). Its answer
 * can hold text the account's own user wrote.
 */
export function supabaseAccountLookup(opts: Pick<Caps, 'name' | 'keyName' | 'maxPerAlert'> & { projectRef: string; legacyServiceRole?: boolean }): ResponderLookup {
  const url = `https://${id(opts.projectRef, 'projectRef', /^[a-z0-9]{8,40}$/)}.supabase.co/auth/v1/admin/users/{value}`;
  return {
    name: opts.name ?? 'read_account',
    description: 'Read one Supabase Auth account: when it was made, when it last signed in, and whether it is banned.',
    value: 'account',
    keyName: opts.keyName,
    maxPerAlert: opts.maxPerAlert ?? 5,
    run: { method: 'GET', url, headers: { apikey: '{key}', ...(opts.legacyServiceRole ? { authorization: 'Bearer {key}' } : {}) }, body: null },
  };
}
