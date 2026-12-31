import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CloudRelayHub } from './cloud-hub.js';
import type { CloudHostRow } from './cloud-protocol.js';
import type { RelayCloudStore } from './cloud-store.js';

/**
 * Signed-in Mac endpoints for cloud hosts (docs/system/self-hosted-cloud.md §5.1).
 * All take the Mac's account credential as a bearer token.
 *
 * - `POST /remote/cloud/enroll` `{ label }` → `device_enroll`: a one-time,
 *   10-minute token for the cloud host's first `host_register`.
 * - `GET /remote/cloud` → this account's cloud hosts (Settings → Remote).
 * - `POST /remote/cloud/forget` `{ deviceId }` → signs the cloud host out and
 *   drops the relay's copies (`sideboard cloud destroy`).
 * - `POST /remote/cloud/bootstrap` `{ deviceId, bootstrapKey }` → `deploy --re-pair`
 *   moves the owner-bound anchor, only before approval.
 * Enrollment carries the owner secret's bootstrap public key: the anchor the
 * relay checks every `owner-bound` against (§2.7).
 */
export const REMOTE_CLOUD_PATH = '/remote/cloud';
export const REMOTE_CLOUD_ENROLL_PATH = '/remote/cloud/enroll';
export const REMOTE_CLOUD_FORGET_PATH = '/remote/cloud/forget';
export const REMOTE_CLOUD_BOOTSTRAP_PATH = '/remote/cloud/bootstrap';

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 4096) throw new Error('body too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid body');
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function bearerToken(req: IncomingMessage): string {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return '';
  const match = /^Bearer\s+(\S+)/i.exec(header.trim());
  return match?.[1]?.trim() ?? '';
}

/** Handles the three cloud endpoints. Returns false for any other path. */
export async function handleRelayCloudHttp(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  store: RelayCloudStore;
  hub: CloudRelayHub;
}): Promise<boolean> {
  const method = opts.req.method ?? 'GET';
  const path = (opts.req.url ?? '/').split('?')[0];
  if (![REMOTE_CLOUD_PATH, REMOTE_CLOUD_ENROLL_PATH, REMOTE_CLOUD_FORGET_PATH, REMOTE_CLOUD_BOOTSTRAP_PATH].includes(path)) return false;
  const token = bearerToken(opts.req);
  const accountId = opts.store.accountFor({ accountToken: token });
  if (!accountId) {
    sendJson(opts.res, 401, { ok: false, error: 'sign in required' });
    return true;
  }
  if (method === 'GET' && path === REMOTE_CLOUD_PATH) {
    sendJson(opts.res, 200, { ok: true, hosts: opts.hub.list(accountId) });
    return true;
  }
  if (method !== 'POST' || path === REMOTE_CLOUD_PATH) {
    sendJson(opts.res, 405, { ok: false, error: 'method not allowed' });
    return true;
  }
  let body: Record<string, unknown>;
  try {
    body = await readBody(opts.req);
  } catch {
    sendJson(opts.res, 400, { ok: false, error: 'invalid request' });
    return true;
  }
  // The credential may have been revoked while the body arrived: authorize again at the mutation.
  const nowAccount = opts.store.accountFor({ accountToken: token });
  if (nowAccount !== accountId) {
    sendJson(opts.res, 401, { ok: false, error: 'sign in required' });
    return true;
  }
  if (path === REMOTE_CLOUD_BOOTSTRAP_PATH) {
    const result = opts.store.setBootstrapKey(token, typeof body.deviceId === 'string' ? body.deviceId.trim() : '', body.bootstrapKey);
    sendJson(opts.res, result.ok ? 200 : 409, result.ok ? { ok: true } : { ok: false, error: result.message });
    return true;
  }
  if (path === REMOTE_CLOUD_ENROLL_PATH) {
    const result = opts.store.enroll(token, body.label, body.bootstrapKey);
    if (!result.ok) {
      sendJson(opts.res, 409, { ok: false, error: result.message });
      return true;
    }
    sendJson(opts.res, 200, result);
    return true;
  }
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
  const device = deviceId ? opts.store.device(deviceId) : null;
  if (!device || device.accountId !== accountId) {
    sendJson(opts.res, 404, { ok: false, error: 'cloud host not found' });
    return true;
  }
  opts.hub.announceRemoval(device.deviceId, accountId, 'account');
  opts.store.forget(device.deviceId);
  opts.hub.forgotten(device.deviceId, 'This cloud host was removed from the account.');
  sendJson(opts.res, 200, { ok: true });
  return true;
}

function cloudRows(value: unknown): CloudHostRow[] {
  if (!Array.isArray(value)) return [];
  const out: CloudHostRow[] = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.deviceId !== 'string' || !r.deviceId.trim()) continue;
    out.push({
      deviceId: r.deviceId.trim(),
      deviceLabel: typeof r.deviceLabel === 'string' ? r.deviceLabel : 'Cloud',
      identityKey: typeof r.identityKey === 'string' ? r.identityKey : '',
      online: r.online === true,
      ownerBound: r.ownerBound === true,
      createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
    });
  }
  return out;
}

async function cloudFetch(
  fetchImpl: typeof fetch | undefined,
  url: string,
  accountToken: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await (fetchImpl ?? fetch)(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${accountToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    // fall through
  }
  if (!res.ok || parsed.ok !== true) {
    const error = typeof parsed.error === 'string' ? parsed.error : `HTTP ${res.status}`;
    throw new Error(error);
  }
  return parsed;
}

/** Cloud hosts on the signed-in account. `origin` is the relay's https origin. */
export async function listRemoteCloudHosts(opts: {
  accountToken: string;
  origin: string;
  fetchImpl?: typeof fetch;
}): Promise<CloudHostRow[]> {
  const body = await cloudFetch(opts.fetchImpl, `${opts.origin.replace(/\/+$/, '')}${REMOTE_CLOUD_PATH}`, opts.accountToken);
  return cloudRows(body.hosts);
}

/** `device_enroll` for a new cloud host, anchored to the owner secret's bootstrap key. */
export async function enrollRemoteCloudHost(opts: {
  accountToken: string;
  origin: string;
  label: string;
  bootstrapKey: string;
  fetchImpl?: typeof fetch;
}): Promise<{ deviceId: string; enrollToken: string; expiresAt: number }> {
  const body = await cloudFetch(opts.fetchImpl, `${opts.origin.replace(/\/+$/, '')}${REMOTE_CLOUD_ENROLL_PATH}`, opts.accountToken, {
    label: opts.label,
    bootstrapKey: opts.bootstrapKey,
  });
  if (typeof body.deviceId !== 'string' || typeof body.enrollToken !== 'string' || typeof body.expiresAt !== 'number') {
    throw new Error('The relay sent an incomplete enrollment.');
  }
  return { deviceId: body.deviceId, enrollToken: body.enrollToken, expiresAt: body.expiresAt };
}

/** `deploy --re-pair`: anchor owner-bound to the new owner secret (only before approval). */
export async function setRemoteCloudBootstrap(opts: {
  accountToken: string;
  origin: string;
  deviceId: string;
  bootstrapKey: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  await cloudFetch(opts.fetchImpl, `${opts.origin.replace(/\/+$/, '')}${REMOTE_CLOUD_BOOTSTRAP_PATH}`, opts.accountToken, {
    deviceId: opts.deviceId,
    bootstrapKey: opts.bootstrapKey,
  });
}

/** Sign the cloud host out of the relay and drop the relay's copies. */
export async function forgetRemoteCloudHost(opts: {
  accountToken: string;
  origin: string;
  deviceId: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  await cloudFetch(opts.fetchImpl, `${opts.origin.replace(/\/+$/, '')}${REMOTE_CLOUD_FORGET_PATH}`, opts.accountToken, {
    deviceId: opts.deviceId,
  });
}

/** `/health` → features. `deploy` refuses a relay without both. */
export async function relayCloudFeatures(origin: string, fetchImpl?: typeof fetch): Promise<string[]> {
  const res = await (fetchImpl ?? fetch)(`${origin.replace(/\/+$/, '')}/health`);
  const body = (await res.json().catch(() => ({}))) as { features?: unknown };
  return Array.isArray(body.features) ? body.features.filter((f): f is string => typeof f === 'string') : [];
}
