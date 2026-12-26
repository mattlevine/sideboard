import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FAKE_SETUP_TOKEN } from '../../mirror/testing/fake-model-server.js';
import type { CloudHost } from '../host/cloud-host.js';
import { CLAUDE_TOKEN_ENV, signInItemId } from '../sign-in.js';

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
 * A cloud host that already holds the Claude sign-in (a made-up token), as any set-up stack does: without one
 * no Claude turn starts (§22.8 D4). Written straight into the vault, so no journal or audit entry changes.
 */
export function seedSignIn(host: CloudHost): void {
  const vault = host.store.vault();
  if (vault.items.some((i) => i.id === signInItemId('claude'))) return;
  host.store.saveVault({ ...vault, items: [...vault.items, { id: signInItemId('claude'), project: '', name: CLAUDE_TOKEN_ENV, kind: 'sign-in', harness: 'claude', version: 1, value: FAKE_SETUP_TOKEN, cloudOnly: true }] });
}
