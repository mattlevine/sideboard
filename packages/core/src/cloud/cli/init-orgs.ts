import type { FlyApi } from '../fly/fly-api.js';
import { withOrgSession } from '../sprites/org-session.js';
import type { SpritesDeployDeps } from './deploy-sprites.js';

/** The orgs `sideboard cloud init` works out itself, so the person does not have to find a slug. */

export type FlyIdentity = Pick<FlyApi, 'whoami' | 'personalOrgSlug'>;

/**
 * The Fly org's real slug. With none named, the only org the token can use. `personal`, which is what
 * `fly orgs list` shows, is mapped to the slug Fly's APIs take. `personal` in the answer is null when the
 * lookup failed, so whether the org is the person's own is not known.
 */
export async function resolveFlyOrg(fly: FlyIdentity, requested: string | undefined): Promise<{ org: string; personal: boolean | null }> {
  const { orgs } = await fly.whoami();
  const personal = (await fly.personalOrgSlug?.().catch(() => null)) ?? null;
  const asked = requested?.trim();
  let org = asked;
  if (!org) {
    if (orgs.length !== 1) throw new Error(`Pass --org <slug>. ${orgs.length ? `Your Fly token can use: ${orgs.join(', ')}` : 'Your Fly token lists no org'}.`);
    org = orgs[0]!;
  } else if (org === 'personal' && !orgs.includes(org) && personal) org = personal;
  if (!orgs.includes(org)) throw new Error(`Your Fly token cannot use org "${asked || org}". Orgs: ${orgs.join(', ')}`);
  return { org, personal: org === 'personal' ? true : personal === null ? null : org === personal };
}

/**
 * The Sprites org of a Fly org: the same slug, when Sprites takes it. Checked by minting a short-lived org
 * token, which is revoked before this returns. Null when Sprites refuses it, so nothing unchecked is written.
 */
export async function detectSpritesOrg(sprites: SpritesDeployDeps, flyOrg: string, stack: string, out: (line: string) => void): Promise<string | null> {
  try {
    const login = await sprites.flyLoginToken();
    return await withOrgSession((d) => sprites.mintOrgToken(login, flyOrg, d), sprites.api, `sideboard ${stack} init`, async () => flyOrg);
  } catch (err) {
    out(`Could not check for a Sprites org "${flyOrg}": ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
