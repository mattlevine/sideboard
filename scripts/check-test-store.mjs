#!/usr/bin/env node
/**
 * Proves a test run never writes to the store it was started with.
 *
 * Seeds a throwaway store (settings, an encrypted secrets file, a thread),
 * hashes it, runs the test command with SIDEBOARD_APP_DATA pointed at it, and
 * fails if any file was added, removed, or changed. Test setup
 * (packages/core/src/test-setup.ts) should have moved every test to its own
 * temp store, so the seeded one stays byte-identical.
 *
 *   node scripts/check-test-store.mjs                      # core tests
 *   node scripts/check-test-store.mjs -- pnpm --filter @sideboard-ai/desktop test
 *
 * Never point this at a real store; it only uses the one it seeds.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const dashDash = process.argv.indexOf('--');
const command =
  dashDash >= 0 ? process.argv.slice(dashDash + 1) : ['pnpm', '--filter', '@sideboard-ai/core', 'test'];

const store = mkdtempSync(join(tmpdir(), 'sb-store-check-'));
mkdirSync(join(store, 'threads'));
writeFileSync(
  join(store, 'settings.json'),
  `${JSON.stringify({ defaults: { agent: 'claude', notes: 'seeded' }, advanced: { maxConcurrent: 3 } }, null, 2)}\n`,
);
// An encrypted envelope, like a real vault: a test that reads it fails with "needs a vault key".
writeFileSync(
  join(store, 'secrets.json'),
  `${JSON.stringify({ v: 1, alg: 'aes-256-gcm', iv: 'AAAAAAAAAAAAAAAA', tag: 'AAAAAAAAAAAAAAAAAAAAAA==', data: 'AA==' })}\n`,
);
writeFileSync(join(store, 'threads', 'seeded-thread.json'), '{"id":"seeded-thread"}\n');

function snapshot(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) {
        out.set(`${relative(dir, path)}/`, 'dir');
        walk(path);
      } else {
        out.set(relative(dir, path), createHash('sha256').update(readFileSync(path)).digest('hex'));
      }
    }
  };
  walk(dir);
  return out;
}

const before = snapshot(store);
const run = spawnSync(command[0], command.slice(1), {
  stdio: 'inherit',
  env: { ...process.env, SIDEBOARD_APP_DATA: store },
});
const after = snapshot(store);

const changed = [];
for (const [path, hash] of before) {
  if (!after.has(path)) changed.push(`removed ${path}`);
  else if (after.get(path) !== hash) changed.push(`changed ${path}`);
}
for (const path of after.keys()) if (!before.has(path)) changed.push(`added ${path}`);
rmSync(store, { recursive: true, force: true });

if (changed.length > 0) {
  console.error(`\nTests wrote to the store SIDEBOARD_APP_DATA pointed at:\n  ${changed.join('\n  ')}`);
  console.error('Every test file should use the throwaway store from packages/core/src/test-setup.ts.');
  process.exit(1);
}
console.error(`\nStore check: ${before.size} seeded entries unchanged after \`${command.join(' ')}\`.`);
process.exit(run.status ?? 1);
