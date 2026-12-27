import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from '../store/paths.js';
import {
  listBrightsyAccounts,
  performBrightsyAccountSwitch,
} from './accounts.js';
import {
  loadBrightsyConfig,
  saveBrightsyConfig,
  type BrightsyLocalConfig,
} from './config.js';
import {
  brightsyAccessTokenNeedsRefresh,
  ensureBrightsyLocalConfigFresh,
  ensureBrightsyOAuthClientId,
  refreshBrightsyAccessToken,
} from './oauth.js';

import type { ConnectedBrightsyTeamInfo } from './accounts.js';

/** Team connection stored in Sideboard (tokens for MCP + CLI sync). */
export interface ConnectedBrightsyTeam {
  id: string;
  slug: string;
  name: string;
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  endpoint?: string;
  /** RFC 7591 client id used to mint/refresh this team's tokens. */
  oauth_client_id?: string;
}

export type { ConnectedBrightsyTeamInfo };

function storePath(): string {
  return join(appDataDir(), 'brightsy-teams.json');
}

function readStore(): ConnectedBrightsyTeam[] {
  const path = storePath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      teams?: ConnectedBrightsyTeam[];
    };
    return Array.isArray(parsed.teams) ? parsed.teams : [];
  } catch {
    return [];
  }
}

function writeStore(teams: ConnectedBrightsyTeam[]): ConnectedBrightsyTeam[] {
  mkdirSync(appDataDir(), { recursive: true });
  const path = storePath();
  writeFileSync(path, `${JSON.stringify({ teams }, null, 2)}\n`, {
    mode: 0o600,
  });
  return teams;
}

export function listConnectedBrightsyTeams(): ConnectedBrightsyTeamInfo[] {
  return readStore().map(({ id, slug, name, expires_at }) => ({
    id,
    slug,
    name,
    expires_at,
  }));
}

export function getConnectedBrightsyTeamsRaw(): ConnectedBrightsyTeam[] {
  return readStore();
}

function teamFromCliSession(
  cfg: BrightsyLocalConfig,
  current: ConnectedBrightsyTeam,
): ConnectedBrightsyTeam {
  return {
    ...current,
    access_token: cfg.access_token,
    refresh_token: cfg.refresh_token ?? current.refresh_token,
    expires_at: cfg.expires_at ?? current.expires_at,
    endpoint: cfg.endpoint ?? current.endpoint,
    oauth_client_id: cfg.oauth_client_id ?? current.oauth_client_id,
    slug: cfg.account_slug || current.slug,
  };
}

/**
 * True when `a` is a live session that should replace `b` (fresh CLI login vs
 * a stale Sideboard team-store copy). Missing expiry counts as stale.
 */
export function brightsySessionShouldReplace(
  a: { access_token?: string; expires_at?: number },
  b: { access_token?: string; expires_at?: number },
): boolean {
  if (!a.access_token) return false;
  const aStale = brightsyAccessTokenNeedsRefresh(a.expires_at);
  const bStale =
    !b.access_token || brightsyAccessTokenNeedsRefresh(b.expires_at);
  if (!aStale && bStale) return true;
  if (aStale) return false;
  return (a.expires_at ?? 0) > (b.expires_at ?? 0);
}

/** Point ~/.brightsy at a Sideboard-connected team (CLI + Brightsy agent). */
export function applyConnectedTeamToCli(team: ConnectedBrightsyTeam): void {
  let base: Partial<BrightsyLocalConfig> = {};
  try {
    base = loadBrightsyConfig();
  } catch {
    // First write after connect may still have a valid file from login.
  }
  saveBrightsyConfig({
    ...base,
    access_token: team.access_token,
    refresh_token: team.refresh_token ?? base.refresh_token,
    expires_at: team.expires_at ?? base.expires_at,
    account_id: team.id,
    account_slug: team.slug,
    endpoint: team.endpoint ?? base.endpoint ?? 'https://brightsy.ai',
    oauth_client_id: team.oauth_client_id ?? base.oauth_client_id,
  } as BrightsyLocalConfig);
}

async function refreshTeamToken(
  team: ConnectedBrightsyTeam,
  opts?: { fetchImpl?: typeof fetch },
): Promise<void> {
  if (!team.refresh_token) return;
  const cfg = (() => {
    try {
      return loadBrightsyConfig();
    } catch {
      return null;
    }
  })();
  const endpoint = team.endpoint || 'https://brightsy.ai';
  const clientId = await ensureBrightsyOAuthClientId({
    endpoint,
    clientId: team.oauth_client_id || cfg?.oauth_client_id,
    fetchImpl: opts?.fetchImpl,
  });
  await refreshBrightsyAccessToken({
    endpoint,
    refreshToken: team.refresh_token,
    clientId,
    fetchImpl: opts?.fetchImpl,
    save: (grant) =>
      saveRefreshedTeam(team, {
        ...team,
        access_token: grant.access_token,
        refresh_token: grant.refresh_token || team.refresh_token,
        expires_at: grant.expires_at ?? team.expires_at,
        oauth_client_id: clientId,
      }),
  });
}

/**
 * Longest a caller waits for refreshes, however many teams are connected. A
 * Brightsy turn asks twice during setup, so this stays under half of 20s.
 */
export const BRIGHTSY_TEAM_REFRESH_BUDGET_MS = 7_000;

/**
 * Save one team's refreshed tokens. Re-reads the store because a refresh can
 * finish after the caller stopped waiting: a team disconnected or signed in
 * again in the meantime is left alone.
 */
function saveRefreshedTeam(
  before: ConnectedBrightsyTeam,
  after: ConnectedBrightsyTeam,
): void {
  const teams = readStore();
  const idx = teams.findIndex(
    (t) =>
      t.id === before.id &&
      t.access_token === before.access_token &&
      t.refresh_token === before.refresh_token,
  );
  if (idx < 0) return;
  teams[idx] = after;
  writeStore(teams);
}

async function refreshStoredTeamTokens(opts?: {
  fetchImpl?: typeof fetch;
}): Promise<void> {
  await ensureBrightsyLocalConfigFresh({ fetchImpl: opts?.fetchImpl });
  const cfg = (() => {
    try {
      return loadBrightsyConfig();
    } catch {
      return null;
    }
  })();
  // Side by side, so one slow team does not hold up the rest.
  await Promise.all(
    readStore().map(async (team) => {
      let current = team;
      try {
        // Backfill DCR client id even when the access token is still valid — MCP
        // env needs BRIGHTSY_OAUTH_CLIENT_ID before the hour-later refresh.
        if (!current.oauth_client_id?.trim()) {
          const clientId = await ensureBrightsyOAuthClientId({
            endpoint: current.endpoint || 'https://brightsy.ai',
            clientId: cfg?.oauth_client_id,
            fetchImpl: opts?.fetchImpl,
          });
          current = { ...current, oauth_client_id: clientId };
          saveRefreshedTeam(team, current);
        }
        if (current.refresh_token && brightsyAccessTokenNeedsRefresh(current.expires_at)) {
          await refreshTeamToken(current, opts);
        }
      } catch {
        // Brightsy unreachable for this team: keep its stored token.
      }
    }),
  );
}

let teamRefreshInFlight: Promise<void> | null = null;

/** Wait for the shared refresh, but no longer than the budget. Never rejects. */
async function awaitTeamRefresh(opts?: { fetchImpl?: typeof fetch }): Promise<void> {
  teamRefreshInFlight ??= refreshStoredTeamTokens(opts)
    .catch(() => undefined)
    .finally(() => {
      teamRefreshInFlight = null;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    teamRefreshInFlight,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, BRIGHTSY_TEAM_REFRESH_BUDGET_MS);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Ensure stored team tokens are fresh; returns teams ready for MCP env
 * injection. When Brightsy is slow or down, returns the stored tokens.
 */
export async function ensureConnectedBrightsyTeamTokens(opts?: {
  fetchImpl?: typeof fetch;
}): Promise<ConnectedBrightsyTeam[]> {
  await awaitTeamRefresh(opts);
  const next = readStore();
  if (next.length === 0) return [];
  let changed = false;
  // A fresh `brightsy login` / MCP OAuth writes ~/.brightsy/config.json. The
  // team store used to win on any token mismatch and clobber that login,
  // injecting expired tokens until the user signed in again.
  try {
    const cfg = loadBrightsyConfig();
    const idx = next.findIndex((t) => t.id === cfg.account_id);
    if (idx >= 0) {
      const active = next[idx]!;
      if (brightsySessionShouldReplace(cfg, active)) {
        next[idx] = teamFromCliSession(cfg, active);
        changed = true;
      } else if (
        active.access_token !== cfg.access_token &&
        !brightsyAccessTokenNeedsRefresh(active.expires_at)
      ) {
        applyConnectedTeamToCli(active);
      }
    }
  } catch {
    // Not logged in.
  }
  if (changed) writeStore(next);

  return next;
}

/**
 * Seed Sideboard's connected-team store from the current ~/.brightsy session
 * so CLI login and MCP selection stay one list.
 */
export function ensureCliTeamTracked(meta?: {
  id: string;
  slug: string;
  name: string;
}): ConnectedBrightsyTeamInfo[] {
  try {
    const cfg = loadBrightsyConfig();
    const existing = readStore();
    const idx = existing.findIndex((t) => t.id === cfg.account_id);
    if (idx >= 0) {
      const current = existing[idx]!;
      if (brightsySessionShouldReplace(cfg, current)) {
        existing[idx] = teamFromCliSession(cfg, current);
        writeStore(existing);
      }
      return listConnectedBrightsyTeams();
    }
    const team: ConnectedBrightsyTeam = {
      id: cfg.account_id,
      slug: meta?.slug || cfg.account_slug || cfg.account_id,
      name: meta?.name || cfg.account_slug || cfg.account_id,
      access_token: cfg.access_token,
      refresh_token: cfg.refresh_token,
      expires_at: cfg.expires_at,
      endpoint: cfg.endpoint,
      oauth_client_id: cfg.oauth_client_id,
    };
    writeStore([...existing, team]);
  } catch {
    // Not logged in.
  }
  return listConnectedBrightsyTeams();
}

/**
 * Connect a team for MCP + CLI: mint/store a team token and make it the
 * active ~/.brightsy session (Brightsy agent / CLI).
 */
export async function connectBrightsyTeam(
  accountIdOrSlug: string,
): Promise<ConnectedBrightsyTeamInfo[]> {
  const accounts = await listBrightsyAccounts();
  const target =
    accounts.find((a) => a.id === accountIdOrSlug) ??
    accounts.find((a) => a.slug === accountIdOrSlug);
  if (!target) {
    throw new Error(`Brightsy team not found: ${accountIdOrSlug}`);
  }

  const existing = readStore();
  const already = existing.find((t) => t.id === target.id);
  if (already) {
    // Re-selecting a connected team just makes it the CLI active session.
    applyConnectedTeamToCli(already);
    return listConnectedBrightsyTeams();
  }

  const { cfg: minted } = await performBrightsyAccountSwitch(target.id);

  const team: ConnectedBrightsyTeam = {
    id: target.id,
    slug: target.slug,
    name: target.name,
    access_token: minted.access_token,
    refresh_token: minted.refresh_token,
    expires_at: minted.expires_at,
    endpoint: minted.endpoint,
    oauth_client_id: minted.oauth_client_id,
  };
  // ~/.brightsy is already on this team — one selection drives CLI and MCP.
  writeStore([...existing, team]);
  return listConnectedBrightsyTeams();
}

export async function disconnectBrightsyTeam(
  accountIdOrSlug: string,
): Promise<ConnectedBrightsyTeamInfo[]> {
  const before = readStore();
  const removed = before.find(
    (t) => t.id === accountIdOrSlug || t.slug === accountIdOrSlug,
  );
  const teams = before.filter(
    (t) => t.id !== accountIdOrSlug && t.slug !== accountIdOrSlug,
  );
  writeStore(teams);

  if (removed) {
    try {
      const cfg = loadBrightsyConfig();
      if (cfg.account_id === removed.id) {
        if (teams[0]) {
          applyConnectedTeamToCli(teams[0]);
        }
      }
    } catch {
      // Not logged in.
    }
  }

  return listConnectedBrightsyTeams();
}

/** Sanitize slug for Claude MCP server / tool name segments. */
export function brightsyMcpServerName(slug: string): string {
  const cleaned = slug.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  return `brightsy_${cleaned || 'team'}`;
}
