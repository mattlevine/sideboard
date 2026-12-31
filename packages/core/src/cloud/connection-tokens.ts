import { existsSync, readFileSync } from 'node:fs';
import { isOptionalServiceId, type OptionalServiceId } from '../integrations/optional-services.js';
import { appSettingsPath, loadAppSettings } from '../store/app-settings.js';
import { readConnectorCloudChoices } from '../store/connector-cloud-choices.js';
import { envRevision, stampEnvRevisions } from '../store/env-revisions.js';
import { loadSecretVault, secretVaultIssue } from '../store/secret-vault.js';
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

/** Tokens this process has read, so a vault that stops reading does not unstar them. */
const seen = new Set<string>();

/** Tokens a Disconnect or a new one replaced, kept in the vault (app-settings.ts). */
function retiredTokens(): string[] {
  try {
    return loadSecretVault().retiredConnectionTokens ?? [];
  } catch {
    return [];
  }
}

/**
 * Every token that is or was connected. A chat or a file that holds one is
 * still starred after Disconnect or a new token, and after a restart.
 */
export function knownConnectionTokens(): string[] {
  for (const token of [...Object.values(readConnectionTokens() ?? {}), ...retiredTokens()]) if (token.length >= MIN_TOKEN) seen.add(token);
  return [...seen];
}

/** Does the cloud host take connected tokens? As it said when this Mac last reached it. */
export const connectionsListed = (dir: string): boolean => readMacCloudState(dir).stack?.connectionsListed === true;

export function noteConnectionsListed(listed: boolean, dir: string): void {
  if (connectionsListed(dir) !== listed) updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), connectionsListed: listed } }), dir);
}

/** A GitHub, Fly or Sprites token pasted as a connector token never goes (§2.5). */
export const connectionCannotMove = (token: string): boolean => carriesGithubToken(token) || carriesFlyToken(token);

/** By service, the revision of the token the person released (env-revisions.ts). Never a value. */
type Released = Partial<Record<OptionalServiceId, string>>;

/**
 * On a host approved before connections were shared, none is sent until the
 * person has read the notice: not one connected then, and not one connected
 * while the notice is still showing. A token already sent, or one the person
 * chose to share, stays; another one in its place waits like the first.
 */
export function connectionHeld(service: OptionalServiceId, dir: string): boolean {
  const stack = readMacCloudState(dir).stack;
  if (!cloudHostApproved(dir) || stack?.connectionsNoticeAt) return false;
  const id = connectionItemId(service);
  const revision = envRevision(id);
  if (!revision) return true;
  const entry = readPushed(dir)[id];
  if (entry && !entry.unshared && entry.revision === revision) return false;
  return (stack?.connectionsReleased as Released | undefined)?.[service] !== revision;
}

/** The person chose this token themselves (Share, This Mac only off): it need not wait. */
export function releaseConnection(service: string, dir: string): void {
  if (!isOptionalServiceId(service) || !connectionsListed(dir) || !connectionHeld(service, dir)) return;
  const id = connectionItemId(service);
  if (!envRevision(id)) stampEnvRevisions([id]);
  const revision = envRevision(id)!;
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), connectionsReleased: { ...((s.stack?.connectionsReleased ?? {}) as Released), [service]: revision } } }), dir);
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

/** What Settings and the mirror say while {@link withheldConnectionTokens} cannot answer. */
export const CONNECTIONS_UNREADABLE = 'Your connections can’t be read, so nothing is copied';

/**
 * The token values no copy may carry, in an env file, a Settings → Environment
 * key or a chat: every connected one, shared or not, once the host takes
 * connections, so This Mac only, a removal or a Disconnect never sends one up
 * another way. Null when they cannot be read: nothing can be checked, so
 * nothing that would need it goes.
 */
export function withheldConnectionTokens(dir: string): string[] | null {
  if (!connectionsListed(dir)) return [];
  return readConnectionTokens() ? knownConnectionTokens() : null;
}
