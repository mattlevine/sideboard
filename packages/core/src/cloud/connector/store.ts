import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudScope } from './policy.js';

/**
 * What the cloud host keeps for its assistant connector (§17.1), in the trusted
 * process only: registered clients, grants, and issued tokens keyed by SHA-256
 * (never raw). Written atomically and fsynced, so a revoke is on disk before
 * the host acknowledges it (§17.5 "commit, then acknowledge").
 */

export type ConnectorClient = {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none';
  grant_types: string[];
  response_types: string[];
  /** A CIMD client: the client_id is that URL, fetched from an allowed host. */
  metadataFetchedAt?: number;
};

export type ConnectorGrant = {
  id: string;
  clientId: string;
  /** Self-reported (DCR), or from a metadata document on an allowed host (CIMD). */
  clientName: string;
  verified: boolean;
  redirectHost: string;
  scopes: CloudScope[];
  /** Project refs (`projectRef`) this grant reaches. */
  projects: string[];
  resource: string;
  createdAt: number;
  /** The device that approved it. */
  approvedBy: string;
  lastUsedAt?: number;
  revokedAt?: number;
  revokedBy?: string;
  /** Workspace creates in the last 24 hours (S3b check 9). */
  creates?: number[];
};

export type ConnectorToken = { hash: string; grantId: string; scopes: CloudScope[]; expiresAt: number; kind: 'access' | 'refresh' };

export type AssistantsSettings = {
  on: boolean;
  /** Project refs a new consent proposes. Empty: every project the host knows. */
  projects: string[];
  dailyCreates: number;
  /** Who last changed this (a device key), and when. */
  changedBy?: string;
  changedAt?: number;
};

/** A parked `/authorize`, kept across a restart until it expires (10 minutes). The browser's cookie is kept hashed. */
export type StoredConsent = {
  authRequestId: string;
  shortCode: string;
  decoys: [string, string];
  clientId: string;
  clientName: string;
  verified: boolean;
  redirectUri: string;
  redirectHost: string;
  state?: string;
  scopes: CloudScope[];
  projects: string[];
  codeChallenge: string;
  resource: string;
  issuer: string;
  createdAt: number;
  waitNonceHash: string;
};

export type ConnectorFile = {
  v: 1;
  pending?: StoredConsent[];
  settings: AssistantsSettings;
  clients: ConnectorClient[];
  grants: ConnectorGrant[];
  tokens: ConnectorToken[];
};

export const CONNECTOR_FILE = 'connector.json';

export function emptyConnectorFile(dailyCreates: number): ConnectorFile {
  return { v: 1, settings: { on: false, projects: [], dailyCreates }, clients: [], grants: [], tokens: [] };
}

export class ConnectorFileStore {
  readonly path: string;
  constructor(dir: string) {
    this.path = join(dir, CONNECTOR_FILE);
  }

  load(dailyCreates: number): ConnectorFile {
    if (!existsSync(this.path)) return emptyConnectorFile(dailyCreates);
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<ConnectorFile>;
      if (raw.v !== 1) return emptyConnectorFile(dailyCreates);
      const s = (raw.settings ?? {}) as Partial<AssistantsSettings>;
      return {
        v: 1,
        settings: {
          on: s.on === true,
          projects: Array.isArray(s.projects) ? s.projects.filter((p): p is string => typeof p === 'string') : [],
          dailyCreates: typeof s.dailyCreates === 'number' && s.dailyCreates >= 1 ? Math.floor(s.dailyCreates) : dailyCreates,
          ...(typeof s.changedBy === 'string' ? { changedBy: s.changedBy } : {}),
          ...(typeof s.changedAt === 'number' ? { changedAt: s.changedAt } : {}),
        },
        clients: Array.isArray(raw.clients) ? raw.clients : [],
        grants: Array.isArray(raw.grants) ? raw.grants : [],
        tokens: Array.isArray(raw.tokens) ? raw.tokens : [],
        pending: Array.isArray(raw.pending) ? raw.pending : [],
      };
    } catch {
      // Unreadable: fail closed. No grant survives a file the host cannot read.
      return emptyConnectorFile(dailyCreates);
    }
  }

  save(file: ConnectorFile): void {
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
    const fd = openSync(tmp, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
  }
}
