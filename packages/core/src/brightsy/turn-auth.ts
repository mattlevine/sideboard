/**
 * The login a Brightsy turn calls the API with: the chat's team when Sideboard
 * has it connected, else the CLI's current login. Unlike `brightsy chat`, a
 * turn takes the token itself and leaves `~/.brightsy` on whatever team the
 * person has selected.
 */
import { loadBrightsyConfig } from './config.js';
import { ensureConnectedBrightsyTeamTokens } from './connected-teams.js';

export type BrightsyTurnAuth = { endpoint: string; accountId: string; accessToken: string };

export async function brightsyAccessToken(accountId?: string): Promise<BrightsyTurnAuth> {
  const teams = await ensureConnectedBrightsyTeamTokens();
  const team = accountId ? teams.find((t) => t.id === accountId) : undefined;
  if (team) {
    return { endpoint: team.endpoint || 'https://brightsy.ai', accountId: team.id, accessToken: team.access_token };
  }
  const cfg = loadBrightsyConfig();
  if (accountId && cfg.account_id !== accountId) {
    throw new Error('This chat’s Brightsy team is not connected. Connect it in Settings, or pick another target.');
  }
  return { endpoint: cfg.endpoint || 'https://brightsy.ai', accountId: cfg.account_id, accessToken: cfg.access_token };
}
