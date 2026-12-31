import { createHash } from 'node:crypto';
import { OPTIONAL_SERVICE_IDS, type OptionalServiceId } from '../../integrations/optional-services.js';
import { connectionEnvName, connectionItemId, connectionServiceOf } from '../connection-item.js';
import type { Vault, VaultItem } from './host-store.js';

/**
 * No raw copy of a connected token is released (docs/system/self-hosted-cloud.md
 * §28.3). While a connection is held, a key under its variable's name or holding
 * its value stays here. After it is turned off, disconnected or replaced, the
 * value stays withheld: the host keeps its hash, not the token.
 */

/** What a bearer token may hold; anything else cannot be put in a header. */
const SENDABLE = /^[\x21-\x7e]+$/;
const MAX_RETIRED = 100;

export function heldConnections(items: readonly VaultItem[], revoked: ReadonlySet<string>): Map<OptionalServiceId, string> {
  const held = new Map<OptionalServiceId, string>();
  for (const service of OPTIONAL_SERVICE_IDS) {
    const item = items.find((i) => i.id === connectionItemId(service));
    if (item && item.kind === 'connector' && item.name === connectionEnvName(service) && !revoked.has(`${item.id}@${item.version}`) && SENDABLE.test(item.value)) held.set(service, item.value);
  }
  return held;
}

/** How a token that is no longer held is remembered: never the token itself. */
export const tokenHash = (value: string) => createHash('sha256').update(value.trim()).digest('base64url');

/** The value, and each run a token could be inside it (a URL, `Bearer …`). */
const runsOf = (value: string): string[] => [value.trim(), ...value.split(/[^A-Za-z0-9_-]+/)].filter((run) => run.length >= 8);

/** `vault` with the values of the connections in `gone` remembered as withheld. */
export function retireConnections(vault: Vault, gone: readonly VaultItem[]): Vault {
  const added = gone.filter((i) => i.kind === 'connector' && connectionServiceOf(i.id)).map((i) => tokenHash(i.value));
  if (added.length === 0) return vault;
  return { ...vault, retiredConnections: [...new Set([...(vault.retiredConnections ?? []), ...added])].slice(-MAX_RETIRED) };
}

/** Whether `value` holds a connected token, held now or once. */
export function holdsConnectionToken(value: string, held: ReadonlyMap<OptionalServiceId, string>, retired: readonly string[] = []): boolean {
  if ([...held.values()].some((token) => value.includes(token))) return true;
  if (retired.length === 0) return false;
  const gone = new Set(retired);
  return runsOf(value).some((run) => gone.has(tokenHash(run)));
}

/** Whether this key may not be released: a connection's own name while it is held, or a connected token inside. */
export function isRawConnectionCopy(item: Pick<VaultItem, 'name' | 'value'>, held: ReadonlyMap<OptionalServiceId, string>, retired: readonly string[] = []): boolean {
  return [...held.keys()].some((service) => item.name === connectionEnvName(service)) || holdsConnectionToken(item.value, held, retired);
}
