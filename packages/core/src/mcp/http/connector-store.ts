import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from '../../store/paths.js';
import type { ConnectorScope } from './connector-policy.js';
import type { ConnectorGrant, RegisteredClient } from './connector-auth.js';

/** One issued token, keyed elsewhere by its sha256. */
export type TokenRow = { grantId: string; scopes: ConnectorScope[]; expiresAt: number; kind: 'access' | 'refresh' };

/** What persists across restarts. Tokens are keyed by sha256, never stored raw. */
export type ConnectorState = {
  v: 1;
  clients: RegisteredClient[];
  grants: ConnectorGrant[];
  tokens: Array<TokenRow & { hash: string }>;
};

export type ConnectorStateStore = {
  load(): ConnectorState | null;
  save(state: ConnectorState): void;
};

export function connectorStatePath(): string {
  return join(appDataDir(), 'remote-connectors.json');
}

/** `remote-connectors.json` in app data, written atomically with mode 0600. */
export function fileConnectorStateStore(path = connectorStatePath()): ConnectorStateStore {
  return {
    load() {
      if (!existsSync(path)) return null;
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ConnectorState>;
        if (raw.v !== 1) return null;
        return {
          v: 1,
          clients: Array.isArray(raw.clients) ? raw.clients : [],
          grants: Array.isArray(raw.grants) ? raw.grants : [],
          tokens: Array.isArray(raw.tokens) ? raw.tokens : [],
        };
      } catch {
        return null;
      }
    },
    save(state) {
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    },
  };
}
