#!/usr/bin/env node
/**
 * MITM relay for the S1 checks (docs/system/self-hosted-cloud.md §16, checks
 * 1, 2, 3, 8, 14, 15, 18). The logic lives in
 * packages/core/src/cloud/testing/mitm-relay.ts, where the in-process checks
 * use it directly; this script bundles the standalone entry with core's tsup
 * and runs it as its own process, so its capture and heap snapshot can be
 * searched for canaries.
 *
 *   node scripts/cloud-sec/mitm-relay.mjs --upstream ws://127.0.0.1:8787/remote [--impersonate] [--out dir]
 *   kill -USR2 <pid>   # write <out>/capture.jsonl and <out>/heap.heapsnapshot
 */
import { spawnSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
// Inside core's node_modules, so the bundle resolves `ws` and the noble libraries from there.
const outDir = join(ROOT, 'packages', 'core', 'node_modules', '.cache', 'cloud-sec');

export function bundleMitm() {
  mkdirSync(outDir, { recursive: true });
  const built = spawnSync(
    'pnpm',
    ['--filter', '@sideboard-ai/core', 'exec', 'tsup', 'src/cloud/testing/mitm-main.ts', '--format', 'esm', '--out-dir', outDir, '--silent', '--no-dts'],
    { cwd: ROOT, stdio: 'inherit' },
  );
  if (built.status !== 0) throw new Error('could not bundle the MITM relay');
  return join(outDir, 'mitm-main.js');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const entry = bundleMitm();
  const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], { stdio: 'inherit', cwd: join(ROOT, 'packages', 'core') });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGUSR2']) process.on(sig, () => child.kill(sig));
  child.on('exit', (code) => process.exit(code ?? 0));
}
