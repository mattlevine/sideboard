import { existsSync, readFileSync } from 'node:fs';
import { isOptionalServiceId, OPTIONAL_SERVICE_IDS, type OptionalServiceId } from '../integrations/optional-services.js';
import { appSettingsPath, loadAppSettings } from '../store/app-settings.js';
import { readConnectorCloudChoices } from '../store/connector-cloud-choices.js';
import { secretVaultIssue } from '../store/secret-vault.js';
import { connectionItemId } from './connection-item.js';
import { carriesFlyToken, carriesGithubToken } from './github/credentials.js';
import { readPushed } from './mac-pushed-state.js';
import { cloudHostApproved, readMacCloudState, updateMacCloudState } from './mac-state.js';

/**
 * This Mac's connected Vercel and Supabase tokens, and which of them go to the
 * cloud host (docs/system/self-hosted-cloud.md §28). Everything that sends
 * text to the cloud asks here, so a shared token is not also sent as a raw
 * copy: in an env file, under a Settings → Environment key, or in a chat.
 * Pushing and revoking is mac-connectors.ts.
 */

export type ConnectionTokens = Partial<Record<OptionalServiceId, string>>;

/** Shorter than any vendor's token, and short enough to match ordinary words. */
const MIN_TOKEN = 8;

/** Null: the settings or the vault cannot be read, which must not look like Disconnect. */
export function readConnectionTokens(): ConnectionTokens | null {
  try {
    const path = appSettingsPath();
    if (existsSync(path)) JSON.parse(readFileSync(path, 'utf8'));
    if (secretVaultIssue()) return null;
    const { vercelToken, supabaseAccessToken } = loadAppSettings().integrations;
    const vercel = vercelToken?.trim();
    const supabase = supabaseAccessToken?.trim();
    return { ...(vercel ? { vercel } : {}), ...(supabase ? { supabase } : {}) };
  } catch {
    return null;
  }
}

/** Tokens connected at any time while this process ran. In memory only, never written. */
const seen = new Set<string>();

/**
 * Every token that is or was connected. A chat or a file that holds one is
 * still starred after Disconnect or a new token, until the app restarts.
 */
export function knownConnectionTokens(): string[] {
  for (const token of Object.values(readConnectionTokens() ?? {})) if (token.length >= MIN_TOKEN) seen.add(token);
  return [...seen];
}

/** Does the cloud host take connected tokens? As it said when this Mac last reached it. */
export const connectionsListed = (dir: string): boolean => readMacCloudState(dir).stack?.connectionsListed === true;

export function noteConnectionsListed(listed: boolean, dir: string): void {
  if (connectionsListed(dir) !== listed) updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), connectionsListed: listed } }), dir);
}

/** A GitHub, Fly or Sprites token pasted as a connector token never goes (§2.5). */
export const connectionCannotMove = (token: string): boolean => carriesGithubToken(token) || carriesFlyToken(token);

function setHeld(dir: string, ids: string[]): void {
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), connectionsHeld: ids } }), dir);
}

/**
 * On a host approved before connections were shared, one already connected
 * then is not sent until the person has read the notice. Call only for a host
 * that lists the feature: the first call takes the list of what was connected.
 */
export function connectionHeld(service: OptionalServiceId, dir: string): boolean {
  const stack = readMacCloudState(dir).stack;
  if (!cloudHostApproved(dir) || stack?.connectionsNoticeAt) return false;
  const entry = readPushed(dir)[connectionItemId(service)];
  if (entry && !entry.unshared) return false;
  let held = stack?.connectionsHeld as string[] | undefined;
  if (!held) {
    const tokens = readConnectionTokens();
    if (!tokens) return true;
    held = OPTIONAL_SERVICE_IDS.filter((id) => tokens[id]);
    setHeld(dir, held);
  }
  return held.includes(service);
}

/** The person chose this one themselves (Share, This Mac only off): it need not wait. */
export function releaseConnection(service: string, dir: string): void {
  if (!isOptionalServiceId(service) || !connectionsListed(dir) || !connectionHeld(service, dir)) return;
  setHeld(dir, ((readMacCloudState(dir).stack?.connectionsHeld ?? []) as string[]).filter((id) => id !== service));
}

/**
 * The token this service sends to the cloud host, or null when it sends none:
 * a host that does not list the feature, not connected, This Mac only, removed
 * by the person, waiting for Got it, or choices that cannot be read.
 */
export function sharedConnectionToken(service: OptionalServiceId, dir: string, tokens = readConnectionTokens()): string | null {
  const token = tokens?.[service];
  if (!token || !connectionsListed(dir) || connectionCannotMove(token)) return null;
  const choices = readConnectorCloudChoices();
  if (!choices || choices.macOnly.includes(service) || choices.removed.includes(service)) return null;
  return connectionHeld(service, dir) ? null : token;
}

/**
 * The token values to leave out of env files and Settings → Environment keys:
 * those of shared connections. With choices that cannot be read, every one,
 * since a This Mac only may be among them and nothing is shared then.
 */
export function withheldConnectionTokens(dir: string): string[] {
  if (!connectionsListed(dir)) return [];
  if (!readConnectorCloudChoices()) return knownConnectionTokens();
  const tokens = readConnectionTokens();
  if (!tokens) return knownConnectionTokens();
  return OPTIONAL_SERVICE_IDS.flatMap((id) => {
    const token = sharedConnectionToken(id, dir, tokens);
    return token && token.length >= MIN_TOKEN ? [token] : [];
  });
}

/**
 * The token values starred in what is copied of a chat: every connected one,
 * shared or not, once the host takes connections. A copy of a chat needs no
 * token, and this way This Mac only never sends one up in an old chat again.
 */
export const chatConnectionTokens = (dir: string): string[] => (connectionsListed(dir) ? knownConnectionTokens() : []);
