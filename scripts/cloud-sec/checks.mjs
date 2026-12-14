#!/usr/bin/env node
/**
 * Self-hosted cloud security checks (docs/system/self-hosted-cloud.md §16).
 *
 * Runs the tests tagged `(check N…)` and prints one row for every S1 check,
 * 1 to 34. A check with no passing test fails the run, unless the slice being
 * reported does not own it yet (`--slice s1a` reports rows S1b owns as
 * "not in this slice", and so on).
 *
 *   node scripts/cloud-sec/checks.mjs --slice s1b [--out file] [test paths…]
 *
 * Tags:
 *   (check 7)                       the test covers the whole check
 *   (check 5, host half)            one half; the row passes only when every
 *                                   half in HALVES for that check is present
 *   (check 11, partial: <reason>)   covered only in part, for that reason
 *   (check 22, relay half)          S1a's relay share of a check
 * Exit status is non-zero when a tagged test fails or a row this slice owns is
 * missing or incomplete without a stated reason.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = join(import.meta.dirname, '..', '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : null;
};
const outPath = flag('--out');
const slice = flag('--slice') ?? 's1c';
const files = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--out' && args[i - 1] !== '--slice');
const targets = files.length > 0 ? files : ['src/cloud', 'src/relay/cloud-relay.test.ts', 'src/relay/cloud-relay-review.test.ts', 'src/relay/cloud-evidence.test.ts', 'src/remote/phone-cloud.test.ts'];

/** Checks whose full proof needs more than one place; the row passes only with every half. */
const HALVES = {
  5: ['host half', 'fly half'],
  6: ['mac half', 'fly half'],
  8: ['local half', 'fly half'],
  9: ['local half', 'fly half'],
  19: ['host half', 'fly half'],
  22: ['host half', 'fly half'],
};
/** The slice that completes each check. Earlier slices report it as not theirs yet. */
/**
 * S1's checks: 1–24, plus 25–34 from the §19.1 wire contract (#598): the
 * journal, snapshot, reconnect order and audit chain, receipts, approvals,
 * mixed versions, admission, the outbox without secrets (S1b), and relay
 * evidence after forgetting (S1a).
 */
const CHECKS = 34;
const OWNER = Object.fromEntries(Array.from({ length: CHECKS }, (_, i) => [i + 1, HALVES[i + 1] ? 's1c' : 's1b']));
OWNER[34] = 's1a';
const ORDER = ['s1a', 's1b', 's1c'];
const owned = (n) => ORDER.indexOf(slice) >= ORDER.indexOf(OWNER[n]);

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
        row.push({ title, status: test.status, scope, file: file.name.replace(`${ROOT}/`, '') });
        byCheck.set(n, row);
      }
    }
  }
}

const lines = ['| Check | Result | Covered by |', '|---|---|---|'];
let failed = run.status !== 0;
for (let n = 1; n <= CHECKS; n++) {
  const rows = byCheck.get(n) ?? [];
  const passing = rows.filter((r) => r.status === 'passed');
  const anyFailed = rows.some((r) => r.status === 'failed');
  const full = passing.some((r) => !r.scope);
  const halves = HALVES[n] ?? [];
  const haveHalves = halves.length > 0 && halves.every((h) => passing.some((r) => r.scope.toLowerCase() === h));
  const reasons = [...new Set(passing.filter((r) => r.scope.startsWith('partial:')).map((r) => r.scope.slice('partial:'.length).trim()))];
  let result;
  if (anyFailed) result = 'FAIL';
  else if (passing.length === 0) result = owned(n) ? 'MISSING' : `not in ${slice} (${OWNER[n]})`;
  else if (full || haveHalves) result = reasons.length ? `pass, with a known gap: ${reasons.join('; ')}` : 'pass';
  else if (reasons.length) result = `partial: ${reasons.join('; ')}`;
  else result = owned(n) ? 'INCOMPLETE' : `partial (rest in ${OWNER[n]})`;
  if (result === 'FAIL' || result === 'MISSING' || result === 'INCOMPLETE') failed = true;
  // A test run once per kind (an each-table) is listed once.
  const covered = [
    ...new Set(rows.map((r) => `${r.status === 'passed' ? '✓' : r.status === 'failed' ? '✗' : '(not run)'} \`${r.file.split('/').pop()}\` ${r.title.replace(TAG, '').trim()}${r.scope && !r.scope.startsWith('partial:') ? ` (${r.scope})` : ''}`)),
  ].join('<br>');
  lines.push(`| ${n} | ${result} | ${covered || '—'} |`);
}
const table = lines.join('\n');
console.log(`\n${table}\n`);
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${table}\n`);
}
process.exit(failed ? 1 : 0);
