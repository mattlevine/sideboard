import { connectionItemId, isOptionalServiceId, optionalServiceSpec, type OptionalServiceId } from '../integrations/optional-services.js';

/**
 * A Settings → Connectors CLI token (Vercel, Supabase) as the cloud host holds
 * it (docs/system/self-hosted-cloud.md §28): a vault item of kind `connector`,
 * named by the variable its CLI reads. It is shared by every project.
 */

/** `welcome.features`: this host takes connected tokens and gives no launch a raw copy. No host lists it yet. */
export const CONNECTIONS_FEATURE = 'connections';

const PREFIX = 'connector:';

export { connectionItemId };

export const isConnectionItem = (itemId: string): boolean => itemId.startsWith(PREFIX);

export function connectionServiceOf(itemId: string): OptionalServiceId | null {
  const id = isConnectionItem(itemId) ? itemId.slice(PREFIX.length) : '';
  return isOptionalServiceId(id) ? id : null;
}

export const CONNECTION_TOKEN_REASON = 'it holds a token your cloud gets from Settings → Connectors, so no other copy of it is sent';

/** What the approval says about keys left out because a shared connection carries their token: names only. */
export const connectionLeftOutNote = (names: string[]): string =>
  names.length ? ` Left out, because your cloud gets their token from Settings → Connectors: ${[...new Set(names)].join(', ')}.` : '';

/** `VERCEL_TOKEN` or `SUPABASE_ACCESS_TOKEN`: the item's name on the host. */
export const connectionEnvName = (service: OptionalServiceId): string => optionalServiceSpec(service).envKey;
