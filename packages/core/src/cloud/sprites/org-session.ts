import { randomBytes } from 'node:crypto';
import type { SpritesApi, TokenInfo } from './sprites-api.js';

/**
 * A short-lived org token for one command (docs/system/self-hosted-cloud.md
 * §21.24d): `deploy`, `status`, Lock, `destroy`, the host adapter. The mint
 * returns no id, so each session's description carries its own nonce
 * (`<base> #<hex>`), and the session finds its one token by that exact
 * description. `close` revokes that token and nothing else, so a concurrent
 * command's token (the desktop's Lock while `cloud status` runs) keeps
 * working, and a failed revoke throws instead of passing silently.
 *
 * Audits exempt only the sessions this process has open (`liveSessionIds`):
 * from `open` until `close` is called. A session token whose revoke failed,
 * or one another process left behind, is listed like any other unexpected token.
 */

export type OrgSession = { api: SpritesApi; id: string; description: string; close(): Promise<void> };

const live = new Set<string>();

/** This process's open sessions: the only session tokens an audit does not flag. */
export const liveSessionIds = (): ReadonlySet<string> => live;

/** A session's description: `<base> #<12 hex>`. */
export const sessionDescription = (base: string): string => `${base} #${randomBytes(6).toString('hex')}`;

/** Whether a token's description is a Sideboard session's (for the audit's wording only; it is never exempt by this). */
export const isSessionToken = (t: Pick<TokenInfo, 'description'>): boolean => / #[0-9a-f]{12}$/.test(t.description);

export async function openOrgSession(mint: (description: string) => Promise<string>, api: (token: string) => SpritesApi, base: string): Promise<OrgSession> {
  const description = sessionDescription(base);
  const a = api(await mint(description));
  const mine = (await a.listTokens().catch(async (err: unknown) => {
    // Listing failed, so this token cannot be found to revoke later; it is still ours, and it is still live.
    throw new Error(`the org token "${description}" was minted but could not be listed (${err instanceof Error ? err.message : String(err)}); revoke it in the Sprites dashboard`);
  })).filter((t) => t.description === description && !t.revoked);
  if (mine.length !== 1) throw new Error(`the org token "${description}" is listed ${mine.length} times; revoke it in the Sprites dashboard`);
  const id = mine[0]!.id;
  live.add(id);
  let closed: Promise<void> | null = null;
  return {
    api: a,
    id,
    description,
    close: () => {
      // The command lets go of the session here, whether or not the revoke works (second review, 5): from now on an
      // audit in this process lists the token if it is still live, as it would from any other process.
      live.delete(id);
      return (closed ??= a.revokeToken(id).catch((err: unknown) => {
        closed = null; // a retry may succeed
        throw new Error(`could not revoke the org token "${description}" (${id}): ${err instanceof Error ? err.message : String(err)}`);
      }));
    },
  };
}

/** Run `fn` with a session and close it after, whatever `fn` did. A failed close is thrown, after `fn`'s own error if it had one. */
export async function withOrgSession<T>(mint: (description: string) => Promise<string>, api: (token: string) => SpritesApi, base: string, fn: (s: OrgSession) => Promise<T>): Promise<T> {
  const s = await openOrgSession(mint, api, base);
  let result: T;
  try {
    result = await fn(s);
  } catch (err) {
    await s.close().catch((closeErr: unknown) => {
      throw new AggregateError([err, closeErr], `${err instanceof Error ? err.message : String(err)}; and ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
    });
    throw err;
  }
  await s.close();
  return result;
}
