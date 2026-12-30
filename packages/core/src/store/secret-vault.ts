import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './paths.js';
import { readSecureJson, VaultUnreadableError, writeSecureJson } from './secure-file.js';

export interface SettingsSecretVault {
  linearApiKey?: string;
  linearAccessToken?: string;
  linearRefreshToken?: string;
  linearClientSecret?: string;
  slackClientSecret?: string;
  slackAppToken?: string;
  remoteHostSecret?: string;
  /** X25519 seed for phone session encryption. Not sent to the relay. */
  remoteHostPrivateKey?: string;
  /** Token the paired phone proves inside the encrypted handshake. */
  remotePhoneToken?: string;
  remoteAccountToken?: string;
  githubPat?: string;
  abletimeAccessToken?: string;
  abletimeRefreshToken?: string;
  vercelToken?: string;
  supabaseAccessToken?: string;
  /** With a cloud host: Vercel and Supabase tokens since replaced or disconnected, which a copied chat still stars. */
  retiredConnectionTokens?: string[];
  environment?: Record<string, string>;
}

export function secretVaultPath(): string {
  return join(appDataDir(), 'secrets.json');
}

/** Keys of removed connectors (PostHog, Sentry: 2026-12-13). Purged from disk on the next load. */
const REMOVED_VAULT_KEYS = [
  'posthogPersonalApiKey',
  'posthogAccessToken',
  'posthogRefreshToken',
  'sentryAuthToken',
] as const;

/**
 * Throws `VaultUnreadableError` when `secrets.json` exists but cannot be read
 * (wrong or missing key, Keychain timeout, not JSON). An empty vault means the
 * file is absent. Callers must not save over a vault they could not load.
 */
export function loadSecretVault(): SettingsSecretVault {
  const path = secretVaultPath();
  const parsed = readSecureJson<SettingsSecretVault>(path);
  if (parsed === null && existsSync(path)) {
    throw new VaultUnreadableError(
      'secrets.json is not readable JSON. Sideboard left it untouched. Move it aside to start over.',
    );
  }
  if (!parsed || typeof parsed !== 'object') return {};
  const vault = normalizeVault(parsed);
  if (REMOVED_VAULT_KEYS.some((key) => key in parsed)) saveSecretVault(vault);
  return vault;
}

/** Why `secrets.json` cannot be read right now, or null when it can (or is absent). */
export function secretVaultIssue(): string | null {
  try {
    loadSecretVault();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function saveSecretVault(vault: SettingsSecretVault): void {
  writeSecureJson(secretVaultPath(), normalizeVault(vault));
}

/** The cloud host is gone: no old connected token is kept for it. */
export function forgetRetiredConnectionTokens(): void {
  try {
    const { retiredConnectionTokens, ...vault } = loadSecretVault();
    if (retiredConnectionTokens) saveSecretVault(vault);
  } catch {
    // Unreadable: the next settings save with no host drops them.
  }
}

function normalizeVault(raw: SettingsSecretVault): SettingsSecretVault {
  const out: SettingsSecretVault = {};
  if (typeof raw.linearApiKey === 'string' && raw.linearApiKey.trim()) {
    out.linearApiKey = raw.linearApiKey.trim();
  }
  if (typeof raw.linearAccessToken === 'string' && raw.linearAccessToken.trim()) {
    out.linearAccessToken = raw.linearAccessToken.trim();
  }
  if (typeof raw.linearRefreshToken === 'string' && raw.linearRefreshToken.trim()) {
    out.linearRefreshToken = raw.linearRefreshToken.trim();
  }
  if (typeof raw.linearClientSecret === 'string' && raw.linearClientSecret.trim()) {
    out.linearClientSecret = raw.linearClientSecret.trim();
  }
  if (typeof raw.slackClientSecret === 'string' && raw.slackClientSecret.trim()) {
    out.slackClientSecret = raw.slackClientSecret.trim();
  }
  if (typeof raw.slackAppToken === 'string' && raw.slackAppToken.trim()) {
    out.slackAppToken = raw.slackAppToken.trim();
  }
  if (typeof raw.remoteHostSecret === 'string' && raw.remoteHostSecret.trim()) {
    out.remoteHostSecret = raw.remoteHostSecret.trim();
  }
  if (typeof raw.remoteHostPrivateKey === 'string' && raw.remoteHostPrivateKey.trim()) {
    out.remoteHostPrivateKey = raw.remoteHostPrivateKey.trim();
  }
  if (typeof raw.remotePhoneToken === 'string' && raw.remotePhoneToken.trim()) {
    out.remotePhoneToken = raw.remotePhoneToken.trim();
  }
  if (typeof raw.remoteAccountToken === 'string' && raw.remoteAccountToken.trim()) {
    out.remoteAccountToken = raw.remoteAccountToken.trim();
  }
  if (typeof raw.githubPat === 'string' && raw.githubPat.trim()) {
    out.githubPat = raw.githubPat.trim();
  }
  if (typeof raw.abletimeAccessToken === 'string' && raw.abletimeAccessToken.trim()) {
    out.abletimeAccessToken = raw.abletimeAccessToken.trim();
  }
  if (typeof raw.abletimeRefreshToken === 'string' && raw.abletimeRefreshToken.trim()) {
    out.abletimeRefreshToken = raw.abletimeRefreshToken.trim();
  }
  if (typeof raw.vercelToken === 'string' && raw.vercelToken.trim()) {
    out.vercelToken = raw.vercelToken.trim();
  }
  if (typeof raw.supabaseAccessToken === 'string' && raw.supabaseAccessToken.trim()) {
    out.supabaseAccessToken = raw.supabaseAccessToken.trim();
  }
  if (Array.isArray(raw.retiredConnectionTokens)) {
    const retired = [...new Set(raw.retiredConnectionTokens.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())))];
    if (retired.length) out.retiredConnectionTokens = retired;
  }
  if (raw.environment && typeof raw.environment === 'object') {
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.environment)) {
      const k = key.trim();
      const v = typeof value === 'string' ? value.trim() : '';
      if (k && v) environment[k] = v;
    }
    if (Object.keys(environment).length > 0) out.environment = environment;
  }
  return out;
}
