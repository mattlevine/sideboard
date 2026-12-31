import { loadAppSettings } from '../store/app-settings.js';
import { listEnvKeys } from '../store/env-vars.js';
import { connectorKindFor } from './cli/sprites-connectors.js';
import { withheldConnectionTokens } from './connection-tokens.js';
import { CONNECTION_TOKEN_REASON, connectionLeftOutNote } from './connection-item.js';
import { isWithheldFromCloud, leftOutNote, WITHHELD_CREDENTIAL_REASON } from './github/credentials.js';
import { cloudMcpServers, mcpLeftOutReason } from './mac-mcp.js';
import { needsHostSignIn } from './mac-mcp-share.js';
import { readMacCloudState } from './mac-state.js';
import { mcpItemId } from './mcp-item.js';
import type { Pushed } from './mac-pushed.js';

/**
 * Something the approval sheet (and later "Also in my cloud") can take to the
 * cloud: a Settings → Environment key, or a registered remote MCP server (S3).
 * `signIn`: an MCP server whose first push runs a second, cloud-only sign-in.
 * `cloudOnly`: the person marked it a separate key used only in the cloud
 * (§2.5 condition 1). Settings → Environment keys are shared with this Mac
 * unless marked, and a shared key is never released to a launch in preview.
 * An MCP server is never marked: its credentials stay on the cloud host.
 */
// connector: a Sprites Connector key (§21.23). leftOut: never sent as this key; a GitHub, Fly or Sprites token
// (§2.5, S4), or with `connection` a connected Vercel or Supabase token, which goes only as its connection (§28).
export type CloudCandidate = { id: string; key: string; project: string; pushed: boolean; cloudOnly: boolean; kind?: 'env' | 'mcp'; signIn?: boolean; connector?: boolean; leftOut?: boolean; connection?: boolean };

/** The chosen ids that can go, and those left out: refused one by one, and by name with their reason in the note. */
export function splitLeftOut(all: CloudCandidate[], ids: string[]): { rest: string[]; refused: { id: string; reason: string }[]; note: string } {
  const out = all.filter((c) => ids.includes(c.id) && c.leftOut);
  const names = (shared: boolean) => out.filter((c) => Boolean(c.connection) === shared).map((c) => c.key);
  return {
    rest: ids.filter((id) => !out.some((c) => c.id === id)),
    refused: out.map((c) => ({ id: c.id, reason: c.connection ? CONNECTION_TOKEN_REASON : WITHHELD_CREDENTIAL_REASON })),
    note: leftOutNote(names(false)) + connectionLeftOutNote(names(true)),
  };
}

/** Settings → Environment keys and remote MCP servers a project can take to the cloud. Names only. */
export function cloudCandidates(dir: string): CloudCandidate[] {
  const pushed = (readMacCloudState(dir).stack?.pushed ?? {}) as Pushed;
  const values = loadAppSettings().environment;
  const tokens = withheldConnectionTokens(dir) ?? []; // unreadable: nothing is sent (mac-pushed.ts)
  const env = listEnvKeys()
    .filter((k) => !k.ambiguous && !k.orphaned)
    .map((k): CloudCandidate => {
      const id = `env:${k.repoPath ?? ''}:${k.key}`;
      const value = values[k.key] ?? '';
      const withheld = isWithheldFromCloud(k.key, value);
      const shared = !withheld && tokens.some((token) => value.includes(token));
      return { id, key: k.key, project: k.repoPath ?? '', pushed: id in pushed && !pushed[id]!.unshared, cloudOnly: pushed[id]?.cloudOnly === true, kind: 'env', connector: Boolean(connectorKindFor(dir, k.key)), ...(withheld || shared ? { leftOut: true } : {}), ...(shared ? { connection: true } : {}) };
    });
  const mcp = cloudMcpServers(dir).map((s): CloudCandidate => {
    const id = mcpItemId(s.id);
    return {
      id,
      key: s.name,
      project: s.scope.kind === 'project' ? s.scope.repo : '',
      pushed: id in pushed && !pushed[id]!.unshared,
      cloudOnly: false,
      kind: 'mcp',
      signIn: needsHostSignIn(s, dir),
      ...(mcpLeftOutReason(s) ? { leftOut: true } : {}),
    };
  });
  return [...env, ...mcp];
}
