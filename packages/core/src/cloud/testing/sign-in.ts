import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { FAKE_SETUP_TOKEN } from '../../mirror/testing/fake-model-server.js';
import type { CloudHost } from '../host/cloud-host.js';
import { SIGN_IN_ENV, signInItemId, type SignInService } from '../sign-in.js';
import { fakeCodexAuth } from './fake-codex.js';
import type { AgentSpawner } from '../workspace/workspace-host.js';

/** Every file under `dir` whose bytes hold `text`. */
export function filesHolding(dir: string, text: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) walk(path);
      else if (stat?.isFile() && readFileSync(path).includes(text)) hits.push(path);
    }
  };
  walk(dir);
  return hits;
}

/**
 * A cloud host that already holds the person's sign-ins (made-up ones), as any set-up stack does: without one
 * no Claude or Codex turn starts (§22.8 D4). Written straight into the vault, so no journal or audit entry changes.
 */
export function seedSignIn(host: CloudHost, services: readonly SignInService[] = ['claude', 'codex']): void {
  const vault = host.store.vault();
  const added = services
    .filter((service) => !vault.items.some((i) => i.id === signInItemId(service)))
    .map((service) => ({ id: signInItemId(service), project: '', name: SIGN_IN_ENV[service], kind: 'sign-in' as const, harness: service, version: 1, value: service === 'claude' ? FAKE_SETUP_TOKEN : fakeCodexAuth(), cloudOnly: true, ...(service === 'codex' ? { refreshedAt: Date.now() } : {}) }));
  if (added.length) host.store.saveVault({ ...vault, items: [...vault.items, ...added] });
}

export type Spawned = { env: Record<string, string>; killed: boolean };

/** A stand-in agent CLI: records what it was started with, prints `say`, and waits for a kill when `hold`. */
export function standIn(into: Spawned[], behavior: () => { say?: string; hold?: boolean } = () => ({})): AgentSpawner {
  return {
    spawn: (spec) => {
      const { say, hold } = behavior();
      const run: Spawned = { env: spec.env, killed: false };
      into.push(run);
      let end: (code: number) => void = () => {};
      const exit = hold ? new Promise<number>((resolve) => (end = resolve)) : Promise.resolve(say ? 1 : 0);
      return {
        stdout: Readable.from(say ? [`${say}\n`] : []),
        stderr: Readable.from([]),
        exit,
        kill: () => {
          run.killed = true;
          end(143);
        },
      };
    },
    killAll: async () => {},
  };
}
