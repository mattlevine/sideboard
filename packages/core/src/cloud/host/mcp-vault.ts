import { createHash, randomBytes } from 'node:crypto';
import type { VaultBackend } from '../../integrations/mcp-vault-backend.js';
import type { McpServerRecord } from '../../store/mcp-servers.js';
import type { McpOAuthErrorKind, McpOAuthWriteExpect, McpServerOAuthSecrets } from '../../store/mcp-servers-oauth.js';
import { localMcpItemReason, publicOnlyFetch } from '../mcp-address.js';
import { withheldMcpReason } from '../github/credentials.js';
import { parseCloudMcpServerValue, type CloudMcpPolicy, type CloudMcpServerValue, type McpGrantSecrets } from '../mcp-item.js';
import type { CloudHostStore, HostMcpGrant, Vault, VaultItem } from './host-store.js';

/**
 * The cloud host's {@link VaultBackend} (docs/system/self-hosted-cloud.md §13,
 * S3): #579's broker, over the sealed cloud vault instead of the Mac's store.
 *
 * - **Servers** are the vault's `mcp` items (pushed from the Mac with "Also in
 *   my cloud", §6.2), one per server, owned by a project or by every project
 *   (''), each revocable by its version like any vault item.
 * - **The grant** is the cloud host's own. A push carries a sign-in made for
 *   this host only; from then on this host refreshes it and keeps the result
 *   in `vault.mcp.grants`, so the Mac's grant and this one never share a
 *   rotating refresh token. A later push with a new sign-in replaces it; a
 *   push without one (a header change) keeps it.
 * - **Local and private addresses** (M1, §23.4) are refused: a stored item
 *   that names one is never listed, launched or refreshed, and every request
 *   this host makes for a server goes to a public address or not at all.
 * - **Policy** (`vault.mcp.policy`) is set by the person's devices: a server's
 *   on/off switch, tool list and marks, and each project's `mcp-write` mode.
 *
 * Every vault write and wipe (a push, a revoke, Lock) invalidates the cache and
 * tells the broker, which closes what the change withdrew.
 */

const EMPTY_POLICY: CloudMcpPolicy = { servers: {}, projects: {} };

type Server = { item: VaultItem; value: CloudMcpServerValue; record: McpServerRecord; grant: CurrentGrant | null };
type CurrentGrant = { secrets: McpGrantSecrets; version: string; state: 'connected' | 'needs-auth'; basedOn: number };
type Refused = { id: string; version: number; reason: string };
type Loaded = { servers: Map<string, Server>; policy: CloudMcpPolicy; refused: Refused[] };

/** The version name of a grant as pushed (before this host refreshed it). */
function pushedVersion(item: VaultItem): string {
  return createHash('sha256').update(`${item.id}@${item.version}`).digest('hex').slice(0, 16);
}

/** This host's grant when it continues the latest pushed sign-in; else the pushed one. */
function currentGrant(item: VaultItem, value: CloudMcpServerValue, host: HostMcpGrant | undefined): CurrentGrant | null {
  if (host && host.url === value.url && (!value.grant || host.basedOn >= item.version)) {
    return { secrets: host.secrets, version: host.version, state: host.state, basedOn: host.basedOn };
  }
  if (value.grant) return { secrets: value.grant, version: pushedVersion(item), state: 'connected', basedOn: item.version };
  return null;
}

/** A grant inside an item's value (an item stored before the host took grants over at push time). */
function itemGrant(item: VaultItem): McpGrantSecrets | null {
  if (item.kind !== 'mcp') return null;
  return parseCloudMcpServerValue(item.value)?.grant ?? null;
}

/** One entry per grant (by refresh token, else access token). */
function distinct(grants: McpGrantSecrets[]): McpGrantSecrets[] {
  const seen = new Set<string>();
  return grants.filter((g) => {
    const key = g.refreshToken ?? g.accessToken;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Every grant this vault holds, refreshed or as pushed (§2.7, §6.3): what
 * Lock revokes upstream before the vault is wiped.
 */
export function effectiveMcpGrants(vault: Vault): McpGrantSecrets[] {
  return distinct([...Object.values(vault.mcp?.grants ?? {}).map((g) => g.secrets), ...vault.items.flatMap((i) => itemGrant(i) ?? [])]);
}

/**
 * After a revoke removed items: drop the grants of servers that are gone,
 * and return every grant they held (this host's, and any still in a removed
 * item's value) to be revoked upstream.
 */
export function pruneMcpGrants(prev: Vault, keep: VaultItem[]): { next: Vault; dropped: McpGrantSecrets[] } {
  const next: Vault = { ...prev, items: keep };
  const live = new Set(keep.filter((i) => i.kind === 'mcp').map((i) => i.id.replace(/^mcp:/, '')));
  const dropped: McpGrantSecrets[] = prev.items.filter((i) => !keep.includes(i)).flatMap((i) => itemGrant(i) ?? []);
  const kept: Record<string, HostMcpGrant> = {};
  for (const [id, grant] of Object.entries(prev.mcp?.grants ?? {})) {
    if (live.has(id)) kept[id] = grant;
    else dropped.push(grant.secrets);
  }
  if (prev.mcp?.grants) next.mcp = { ...prev.mcp, grants: kept };
  return { next, dropped: distinct(dropped) };
}

/**
 * A push was accepted: each stored `mcp` item that carries a sign-in hands it
 * to this host at once, as its grant, in the same sealed write (S3). The item
 * keeps no copy. A later push without a sign-in (a header change) therefore
 * keeps the grant, whether or not it was ever refreshed. Returns the grants a
 * new sign-in replaced, to be revoked upstream.
 */
export function adoptPushedMcpGrants(vault: Vault, stored: string[], now: number): { next: Vault; replaced: McpGrantSecrets[] } {
  const grants = { ...(vault.mcp?.grants ?? {}) };
  const replaced: McpGrantSecrets[] = [];
  const items = vault.items.map((item) => {
    if (item.kind !== 'mcp' || !stored.includes(item.id)) return item;
    const value = parseCloudMcpServerValue(item.value);
    if (!value?.grant) return item;
    const prior = grants[value.serverId];
    if (prior) replaced.push(prior.secrets);
    grants[value.serverId] = { basedOn: item.version, url: value.url, version: randomBytes(8).toString('hex'), state: 'connected', at: now, secrets: value.grant };
    const { grant: _grant, ...rest } = value;
    return { ...item, value: JSON.stringify(rest) };
  });
  return { next: { ...vault, items, mcp: { ...vault.mcp, grants } }, replaced: distinct(replaced) };
}

export class CloudVaultBackend implements VaultBackend {
  readonly id = 'cloud';
  readonly fetch: typeof fetch = (input, init) => publicOnlyFetch(input as string | URL, init);
  private cache: Loaded | null = null;
  private readonly listeners = new Set<(servers: McpServerRecord[]) => void>();

  constructor(
    private readonly store: CloudHostStore,
    private readonly now: () => number = Date.now,
  ) {
    store.onVaultChanged(() => {
      this.cache = null;
      const list = this.list();
      for (const listener of this.listeners) listener(list);
    });
  }

  private load(): Loaded {
    if (this.cache) return this.cache;
    let vault: Vault;
    try {
      vault = this.store.vault();
    } catch {
      vault = { v: 1, items: [] };
    }
    const policy = vault.mcp?.policy ?? EMPTY_POLICY;
    const servers = new Map<string, Server>();
    const refused: Refused[] = [];
    for (const item of vault.items) {
      if (item.kind !== 'mcp') continue;
      const value = parseCloudMcpServerValue(item.value);
      if (!value || item.id !== `mcp:${value.serverId}`) continue;
      const grant = currentGrant(item, value, vault.mcp?.grants?.[value.serverId]);
      // An item stored before this rule, or by an older Mac: kept in the vault (revoke and Lock still reach its grant), never used.
      const why = localMcpItemReason({ ...value, ...(grant ? { grant: grant.secrets } : {}) }) ?? withheldMcpReason(value);
      if (why) {
        refused.push({ id: item.id, version: item.version, reason: why });
        continue;
      }
      const record: McpServerRecord = {
        id: value.serverId,
        name: value.name,
        enabled: policy.servers[value.serverId]?.enabled ?? true,
        scope: item.project ? { kind: 'project', repo: item.project } : { kind: 'all' },
        transport: 'http',
        url: value.url,
        ...(value.headers && Object.keys(value.headers).length ? { headerKeys: Object.keys(value.headers) } : {}),
        secretsVersion: String(item.version),
        ...(grant
          ? {
              oauth: {
                state: grant.state,
                version: grant.version,
                ...(grant.secrets.expiresAt ? { expiresAt: new Date(grant.secrets.expiresAt).toISOString() } : {}),
                at: new Date(this.now()).toISOString(),
              },
            }
          : {}),
      };
      servers.set(value.serverId, { item, value, record, grant });
    }
    this.cache = { servers, policy, refused };
    return this.cache;
  }

  list(): McpServerRecord[] {
    return [...this.load().servers.values()].map((s) => s.record);
  }

  /** Stored servers this host will not use, and why. */
  refused(): Refused[] {
    return this.load().refused;
  }

  /** The policy the person's devices set. */
  policy(): CloudMcpPolicy {
    return this.load().policy;
  }

  /** The owning project of a server ('' for every project). */
  projectOf(serverId: string): string | null {
    const s = this.load().servers.get(serverId);
    return s ? s.item.project : null;
  }

  onChanged(listener: (servers: McpServerRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  allowedFor(record: McpServerRecord, project: string | null): boolean {
    return record.scope.kind === 'all' || (project !== null && record.scope.repo === project);
  }

  /** The header values of exactly this record's version; none if the server moved on since. */
  staticHeaders(record: McpServerRecord): Record<string, string> {
    const current = this.load().servers.get(record.id);
    if (!current || current.record.secretsVersion !== record.secretsVersion || current.value.url !== record.url) return {};
    return current.value.headers ?? {};
  }

  readOAuth(record: Pick<McpServerRecord, 'id' | 'oauth'>): McpServerOAuthSecrets | null {
    const grant = this.load().servers.get(record.id)?.grant;
    if (!grant || !record.oauth || grant.version !== record.oauth.version) return null;
    return grant.secrets as McpServerOAuthSecrets;
  }

  private writeGrant(id: string, expect: { version: string; url?: string }, next: (grant: CurrentGrant, server: Server) => HostMcpGrant): McpServerRecord | null {
    const server = this.load().servers.get(id);
    if (!server?.grant || server.grant.version !== expect.version) return null;
    if (expect.url !== undefined && server.value.url !== expect.url) return null;
    const vault = this.store.vault();
    const grant = next(server.grant, server);
    this.store.saveVault({ ...vault, mcp: { ...vault.mcp, grants: { ...(vault.mcp?.grants ?? {}), [id]: grant } } });
    return this.load().servers.get(id)?.record ?? null;
  }

  writeOAuth(id: string, secrets: McpServerOAuthSecrets, expect: McpOAuthWriteExpect): McpServerRecord | null {
    if (expect.version === null) return null;
    return this.writeGrant(id, { version: expect.version, url: expect.url }, (grant, server) => ({
      basedOn: grant.basedOn,
      url: server.value.url,
      version: randomBytes(8).toString('hex'),
      state: 'connected',
      at: this.now(),
      secrets: secrets as McpGrantSecrets,
    }));
  }

  markNeedsSignIn(id: string, kind: McpOAuthErrorKind, version: string): void {
    const current = this.load().servers.get(id)?.grant;
    if (!current || current.state === 'needs-auth') return;
    this.writeGrant(id, { version }, (grant, server) => ({
      basedOn: grant.basedOn,
      url: server.value.url,
      version: grant.version,
      state: 'needs-auth',
      errorKind: kind,
      at: this.now(),
      secrets: grant.secrets,
    }));
  }
}
