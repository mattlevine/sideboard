#!/usr/bin/env node
/**
 * Self-hosted cloud security checks (docs/system/self-hosted-cloud.md §16).
 *
 * Runs the test files that carry `(check N…)` in a test title, then prints a
 * markdown table: one row per checklist item, with every test that covers it
 * and its result. Paste the table into the slice's PR body.
 *
 *   node scripts/cloud-sec/checks.mjs                # S1 tests in core
 *   node scripts/cloud-sec/checks.mjs --out .context/cloud-sec/s1.md
 *
 * A check whose tests all say "relay half" or "log level" is reported as
 * partial: the rest of it is owned by a later PR in the slice.
 * Exit status is non-zero when any tagged test fails.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = join(import.meta.dirname, '..', '..');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const files = args.filter((a, i) => !a.startsWith('--') && i !== outIdx + 1);
const targets = files.length > 0 ? files : ['src/cloud', 'src/relay/cloud-relay.test.ts'];

const report = join(tmpdir(), `cloud-sec-${process.pid}.json`);
const run = spawnSync(
  'pnpm',
  ['--filter', '@sideboard-ai/core', 'exec', 'vitest', 'run', ...targets, '--reporter=json', `--outputFile=${report}`],
  { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] },
);
let results;
try {
  results = JSON.parse(readFileSync(report, 'utf8'));
} catch {
  console.error('vitest did not write a report');
  process.exit(run.status || 1);
} finally {
  rmSync(report, { force: true });
}

const TAG = /\(checks? ([0-9][0-9 ,and]*?)(?:,\s*([^)]*))?\)/gi;
const byCheck = new Map();
for (const file of results.testResults ?? []) {
  for (const test of file.assertionResults ?? []) {
    const title = test.title ?? '';
    for (const match of title.matchAll(TAG)) {
      const scope = (match[2] ?? '').trim();
      for (const n of match[1].split(/,|and/).map((s) => Number(s.trim())).filter(Boolean)) {
        const row = byCheck.get(n) ?? [];
        row.push({ title, status: test.status, scope, file: file.name.replace(`${ROOT}/`, ''), ms: test.duration });
        byCheck.set(n, row);
      }
    }
  }
}

const lines = ['| Check | Result | Covered by |', '|---|---|---|'];
let failed = false;
for (const n of [...byCheck.keys()].sort((a, b) => a - b)) {
  const rows = byCheck.get(n);
  const pass = rows.every((r) => r.status === 'passed');
  if (!pass) failed = true;
  const partial = rows.every((r) => /relay half|log level|host half/i.test(r.scope));
  const result = pass ? (partial ? 'pass (partial)' : 'pass') : 'FAIL';
  const covered = rows
    .map((r) => `${r.status === 'passed' ? '✓' : '✗'} \`${r.file.split('/').pop()}\` ${r.title.replace(TAG, '').trim()}${r.scope ? ` (${r.scope})` : ''}`)
    .join('<br>');
  lines.push(`| ${n} | ${result} | ${covered} |`);
}
const table = lines.join('\n');
console.log(`\n${table}\n`);
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${table}\n`);
}
process.exit(failed || run.status ? 1 : 0);
