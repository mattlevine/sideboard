import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { constrainedTls, type ProxyTls } from './github-ca.js';
import { carryIntercept, type Intercept, type InterceptOptions } from './github-intercept.js';
import { CONNECTION_CERT_DOMAINS, connectionServiceOf, type WorkspaceBoot } from './wire.js';

/**
 * The sandbox side of the connected Vercel and Supabase accounts
 * (docs/system/self-hosted-cloud.md §28.4): while the cloud host lists
 * `connections`, the egress proxy ends TLS for every name of the two vendors'
 * APIs and carries each request to the host, whatever credential it has: the
 * host's rules are what keep the cloud from deleting a project. While it does
 * not list them, those names are spliced like any other.
 */

export type ConnectionsCarry = { tls: ProxyTls; listed: () => boolean };

/**
 * What a machine's proxy needs. None for an automation's, which has its own
 * rules (automation-intercept.ts), or for an open prompt run's, which holds no
 * token. A sealed prompt run's carries the names whatever the host lists: its
 * tokens are the host's (host-prompt-automation-keys.ts).
 */
export function connectionsCarry(boot: Pick<WorkspaceBoot, 'automation' | 'promptAutomation'>, flag: string): ConnectionsCarry | undefined {
  const run = boot.promptAutomation;
  if (boot.automation || (run && !run.sealed)) return undefined;
  return { tls: constrainedTls('Sideboard connections proxy (this machine only)', CONNECTION_CERT_DOMAINS), listed: run ? () => true : () => existsSync(flag) };
}

/** The workspace host records what the cloud host said at connect, for the proxy to read. */
export function noteConnections(flag: string, listed: boolean): void {
  if (!listed) return void rmSync(flag, { force: true });
  mkdirSync(dirname(flag), { recursive: true });
  writeFileSync(flag, '', { mode: 0o644 });
}

export function connectionIntercept(opts: InterceptOptions): Intercept {
  return carryIntercept(opts, { matches: (name) => connectionServiceOf(name) !== null, fallback: 'api.vercel.com', refused: 'not a vendor host' });
}
