/**
 * The Codex CLI's `auth.json` for a ChatGPT login
 * (docs/system/self-hosted-cloud.md §22.3, slice SL3). The host alone holds the
 * whole file; a workspace gets it with an empty refresh token, which Codex
 * accepts but cannot renew. No Node APIs.
 */

export type CodexAuth = Record<string, unknown> & { tokens: Record<string, unknown> & { id_token: string; access_token: string; refresh_token: string } };

const MAX_BYTES = 64 * 1024;

const isToken = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !/\s/.test(value);

/**
 * A renewable ChatGPT login, or null. An API key in the file (the CLI's token
 * exchange can add one) is dropped: a cloud turn uses the subscription only
 * (§22.8 D4).
 */
export function parseCodexAuth(raw: unknown): CodexAuth | null {
  if (typeof raw !== 'string' || raw.length > MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const auth = parsed as CodexAuth;
  const tokens = auth?.tokens;
  if (!tokens || typeof tokens !== 'object' || !isToken(tokens.id_token) || !isToken(tokens.access_token) || !isToken(tokens.refresh_token)) return null;
  return { ...auth, OPENAI_API_KEY: null, tokens: { ...tokens } };
}

const text = <K extends string>(key: K, value: unknown): { [name in K]?: string } => (typeof value === 'string' ? ({ [key]: value } as { [name in K]?: string }) : {});

/**
 * The copy a workspace gets: the fields Codex reads for a ChatGPT login and no
 * others, so nothing a later CLI adds to the file goes with it. The refresh
 * token's field stays, empty: without it Codex cannot read the file.
 */
export function sandboxCodexAuth(auth: CodexAuth): string {
  const { id_token, access_token, account_id } = auth.tokens;
  return JSON.stringify({ OPENAI_API_KEY: null, ...text('auth_mode', auth.auth_mode), tokens: { id_token, access_token, refresh_token: '', ...text('account_id', account_id) }, ...text('last_refresh', auth.last_refresh) });
}

/** When an access token (a JWT) ends, in ms; null when it does not say. */
export function tokenExpiry(token: string): number | null {
  try {
    const claims = JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}
