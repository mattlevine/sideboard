import type { SpritesApi } from '../sprites/sprites-api.js';

/**
 * The Sprites fixture's teardown, scoped to one run (review blocker 3): only
 * what this run made, never another stack's. Everything it makes is named
 * under its random stack prefix (`sbsp-<hex>-…`: templates, workspaces,
 * recoveries, probes) or recorded in its state (the connector's id), and every
 * token it or its stack mints names the stack in its description. Another
 * `sbsp-` stack in the same org is left alone.
 */

export type RunScope = { stack: string; connectorIds: string[] };
export type DownReport = { destroyed: string[]; deletedConns: string[]; deletedGrants: string[]; revoked: string[]; leftSprites: string[]; leftConns: string[]; leftGrants: string[]; leftTokens: string[]; ok: boolean };

const mineSprite = (r: RunScope, name: string) => name.startsWith(`${r.stack}-`);
const mineConn = (r: RunScope, c: { id: string; name: string }) => r.connectorIds.includes(c.id) || c.name.includes(r.stack);
const mineToken = (r: RunScope, description: string) => description.includes(r.stack);
/** The run's grants (§21.24): `<stack>-link`, and anything else it named under its stack. */
const mineGrant = (r: RunScope, id: string) => id.startsWith(`${r.stack}-`);

/**
 * Destroy, delete and revoke this run's resources with `api`, then verify with
 * `verify` (a fresh token) that none is left. `self`: descriptions of the two
 * teardown tokens, revoked last by the caller. `settleMs`: how long the list
 * may lag a destroy (measured once over 90 s).
 */
export async function downScoped(api: SpritesApi, verify: SpritesApi, r: RunScope, o: { self: string[]; settleMs?: number; log?: (line: string) => void }): Promise<DownReport> {
  const log = o.log ?? (() => {});
  const destroyed: string[] = [];
  for (const sp of await api.listSprites()) {
    if (!mineSprite(r, sp.name)) continue;
    await api.destroySprite(sp.name).then(() => (destroyed.push(sp.name), log(`destroyed ${sp.name}`)), (e: Error) => log(`${sp.name}: ${e.message}`));
  }
  const deletedGrants: string[] = [];
  for (const g of await api.listGrants()) if (mineGrant(r, g.id)) await api.deleteGrant(g.service, g.id).then(() => (deletedGrants.push(g.id), log(`deleted grant ${g.id}`)), (e: Error) => log(`grant ${g.id}: ${e.message}`));
  const deletedConns: string[] = [];
  for (const c of await api.listConnections()) if (mineConn(r, c)) await api.deleteConnection(c.id).then(() => (deletedConns.push(c.id), log(`deleted connection ${c.id}`)), () => {});
  const revoked: string[] = [];
  for (const t of await api.listTokens()) {
    if (t.revoked || !mineToken(r, t.description) || o.self.includes(t.description)) continue;
    await api.revokeToken(t.id).then(() => (revoked.push(t.id), log(`revoked ${t.description}`)), () => {});
  }
  let leftSprites: string[] = [];
  for (const t0 = Date.now(); ; await new Promise((res) => setTimeout(res, 5000))) {
    leftSprites = (await verify.listSprites()).filter((x) => mineSprite(r, x.name)).map((x) => x.name);
    if (leftSprites.length === 0 || Date.now() - t0 >= (o.settleMs ?? 180_000)) break;
  }
  const leftConns = (await verify.listConnections()).filter((c) => mineConn(r, c)).map((c) => c.id);
  const leftGrants = (await verify.listGrants()).filter((g) => mineGrant(r, g.id)).map((g) => g.id);
  const leftTokens = (await verify.listTokens()).filter((t) => !t.revoked && mineToken(r, t.description) && !o.self.includes(t.description)).map((t) => t.description);
  return { destroyed, deletedConns, deletedGrants, revoked, leftSprites, leftConns, leftGrants, leftTokens, ok: leftSprites.length === 0 && leftConns.length === 0 && leftGrants.length === 0 && leftTokens.length === 0 };
}
