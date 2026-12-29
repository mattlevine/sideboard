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
 *
 * S2 (`--slice s2a`, `s2b` or `s2d`) has its own numbering, 1 to 39, tagged
 * `(S2 check N, <half>)`. Its table is in s2-checks.mjs: each row names the
 * halves that prove it locally (in-process, Docker, the fake Fly) and, when
 * the rest needs a real Fly account, what only the fixture can show. Such a
 * row reads "partial (needs Fly)", never "pass".
 *
 * S3b (`--slice s3b-a` … `s3b-d`, or `s3b` for the whole stack) has 14 rows,
 * tagged `(s3b check N…)`, with `partial: <reason>` as above. Each row names
 * the stacked PR that completes it (S3B_OWNER); an earlier PR reports it as
 * "not in this slice". Row 14 needs S4 and is never S3b's.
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
const S2 = slice.startsWith('s2');
/** `--slice s3`: S3's checklist (§16 S3, checks 1–8) from tests tagged `(s3 check N…)`. */
const S3 = slice === 's3';
/** `--slice spa|spb|spc`: the Sprites provider's table (§21.13) from tests tagged `(SP check S2-2, <half>)`. */
const SP = /^sp[abc]$/.test(slice);
/** `--slice s3b-b` (or `s3b`): S3b's checklist (§16 S3b, checks 1–14). */
const S3B = slice === 's3b' || slice.startsWith('s3b-');
/** `--s2 s2a --s2-out file`: the S2 table from the same run as S1's (CI runs the Docker e2es once). */
const s2Also = S2 ? null : flag('--s2');
const s2Out = flag('--s2-out');
const files = args.filter((a, i) => !a.startsWith('--') && !['--out', '--slice', '--s2', '--s2-out'].includes(args[i - 1]));
const targets = files.length > 0 ? files : S3B ? ['src/cloud/s3b-connector.test.ts', 'src/cloud/s3b-shapes.test.ts', 'src/cloud/s3b-runner.test.ts', 'src/cloud/s3b-review.test.ts', 'src/cloud/s3b-phone.test.ts', 'src/cloud/s3b-lead.test.ts', 'src/cloud/s3b-lock-text.test.ts', 'src/cloud/e2e/connector-isolation-e2e.test.ts', 'src/cloud/e2e/s3b-edge-result.test.ts', 'src/relay/edge-http-cloud.test.ts'] : S2 || S3 || SP ? ['src/cloud'] : ['src/cloud', 'src/relay/cloud-relay.test.ts', 'src/relay/cloud-relay-review.test.ts', 'src/relay/cloud-evidence.test.ts', 'src/remote/phone-cloud.test.ts'];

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

/** A failure's first line. A timeout's is only `Error: STACK_TRACE_ERROR`, so it is said in words. */
const reason = (t) => {
  const line = String(t.failureMessages?.[0] ?? '').split('\n')[0];
  return line.includes('STACK_TRACE_ERROR') ? `timed out after ${Math.round(t.duration ?? 0)} ms` : line.slice(0, 300);
};

// A failure the tables cannot show (an untagged test, a file that did not load) is named here.
for (const file of results.testResults ?? []) {
  if (file.status === 'failed' && !(file.assertionResults ?? []).some((t) => t.status === 'failed')) console.error(`FAILED FILE ${file.name.replace(`${ROOT}/`, '')}: ${String(file.message ?? '').slice(0, 300)}`);
  for (const t of file.assertionResults ?? []) if (t.status === 'failed') console.error(`FAILED ${file.name.replace(`${ROOT}/`, '')} > ${t.fullName ?? t.title}: ${reason(t)}`);
}

const TAG_S1 = /\(checks? ([0-9][0-9 ,and]*?)(?:,\s*([^)]*))?\)/gi;
const TAG_S2 = /\(S2 checks? ([0-9][0-9 ,and]*?)(?:,\s*([^)]*))?\)/gi;
const TAG_S3 = /\(s3 checks? ([0-9][0-9 ,and]*?)(?:,\s*([^)]*))?\)/gi;
const TAG_S3B = /\(s3b checks? ([0-9][0-9 ,and]*?)(?:,\s*([^)]*))?\)/gi;
const TAG = S2 ? TAG_S2 : TAG_S1;
function collect(tag) {
  const byCheck = new Map();
  for (const file of results.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      const title = test.title ?? '';
      for (const match of title.matchAll(tag)) {
        const scope = (match[2] ?? '').trim();
        for (const n of match[1].split(/,|and/).map((s) => Number(s.trim())).filter(Boolean)) {
          const row = byCheck.get(n) ?? [];
          row.push({ title, status: test.status, scope, file: file.name.replace(`${ROOT}/`, '') });
          byCheck.set(n, row);
        }
      }
    }
  }
  return byCheck;
}
const byCheck = collect(TAG);

async function s2Report(s2slice, out) {
  const { s2Table } = await import('./s2-checks.mjs');
  const { table, failed } = s2Table({ slice: s2slice, byCheck: collect(TAG_S2), runFailed: run.status !== 0, tag: TAG_S2 });
  console.log(`\n${table}\n`);
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${table}\n`);
  }
  return failed;
}

if (S2) process.exit((await s2Report(slice, outPath)) ? 1 : 0);

/** S3's eight rows: pass, partial (with its stated reason), FAIL or MISSING. Every row is S3's own. */
function s3Report(out) {
  const rowsByCheck = collect(TAG_S3);
  const lines = ['| Check | Result | Covered by |', '|---|---|---|'];
  let bad = run.status !== 0;
  for (let n = 1; n <= 8; n++) {
    const rows = rowsByCheck.get(n) ?? [];
    const passing = rows.filter((r) => r.status === 'passed');
    const reasons = [...new Set(passing.filter((r) => r.scope.startsWith('partial:')).map((r) => r.scope.slice('partial:'.length).trim()))];
    const full = passing.some((r) => !r.scope.startsWith('partial:'));
    let result;
    if (rows.some((r) => r.status === 'failed')) result = 'FAIL';
    else if (passing.length === 0) result = 'MISSING';
    else if (full) result = reasons.length ? `pass, with a known gap: ${reasons.join('; ')}` : 'pass';
    else result = `partial: ${reasons.join('; ')}`;
    if (result === 'FAIL' || result === 'MISSING') bad = true;
    const covered = [...new Set(rows.map((r) => `${r.status === 'passed' ? '✓' : r.status === 'failed' ? '✗' : '(not run)'} \`${r.file.split('/').pop()}\` ${r.title.replace(TAG_S3, '').trim()}`))].join('<br>');
    lines.push(`| ${n} | ${result} | ${covered || '—'} |`);
  }
  const table = lines.join('\n');
  console.log(`\n${table}\n`);
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${table}\n`);
  }
  return bad;
}

if (S3) process.exit(s3Report(outPath) ? 1 : 0);

/** Tags with string ids: `(SP check S2-2, fake sprites)`, `(SP checks X-1 and X-2, fake sprites)`, `(SP check H-1, fake sprites)` (the host Sprite, §21.24). */
function collectSp() {
  const TAG_SP = /\(SP checks? ((?:S2|S4|X|H)-\d+(?:\s*(?:,|and)\s*(?:S2|S4|X|H)-\d+)*)(?:,\s*([^)]*))?\)/gi;
  const byId = new Map();
  for (const file of results.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      const title = test.title ?? '';
      for (const match of title.matchAll(TAG_SP)) {
        for (const id of match[1].split(/,|and/).map((x) => x.trim()).filter(Boolean)) {
          const row = byId.get(id) ?? [];
          row.push({ title, status: test.status, scope: (match[2] ?? '').trim(), file: file.name.replace(`${ROOT}/`, '') });
          byId.set(id, row);
        }
      }
    }
  }
  return byId;
}

if (SP) {
  const { spTable } = await import('./sp-checks.mjs');
  const { table, failed: spFailed } = spTable({ slice, byCheck: collectSp(), runFailed: run.status !== 0 });
  console.log(`\n${table}\n`);
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${table}\n`);
  }
  process.exit(spFailed ? 1 : 0);
}

/**
 * S3b's fourteen rows. The stacked PR that completes each (a: relay, b: host
 * connector, c: child, launcher and edge e2e, d: desktop, phone and the Lead's
 * phone, adopt_chat and the digest, e: the Lead's cloud companion). Row 14 is S4's (transcripts after egress rules).
 */
const S3B_OWNER = { 1: 's3b-c', 2: 's3b-b', 3: 's3b-b', 4: 's3b-b', 5: 's3b-c', 6: 's3b-b', 7: 's3b-c', 8: 's3b-c', 9: 's3b-b', 10: 's3b-c', 11: 's3b-b', 12: 's3b-e', 13: 's3b-b', 14: 'S4' };
const S3B_ORDER = ['s3b-a', 's3b-b', 's3b-c', 's3b-d', 's3b-e'];
function s3bReport(out) {
  const at = slice === 's3b' ? S3B_ORDER.length - 1 : S3B_ORDER.indexOf(slice);
  const rowsByCheck = collect(TAG_S3B);
  const lines = ['| Check | Result | Covered by |', '|---|---|---|'];
  let bad = run.status !== 0;
  for (let n = 1; n <= 14; n++) {
    const rows = rowsByCheck.get(n) ?? [];
    const passing = rows.filter((r) => r.status === 'passed');
    const reasons = [...new Set(passing.filter((r) => r.scope.startsWith('partial:')).map((r) => r.scope.slice('partial:'.length).trim()))];
    const full = passing.some((r) => !r.scope.startsWith('partial:'));
    const owner = S3B_OWNER[n];
    const ours = S3B_ORDER.includes(owner) && S3B_ORDER.indexOf(owner) <= at;
    let result;
    if (rows.some((r) => r.status === 'failed')) result = 'FAIL';
    else if (!ours) result = passing.length ? `partial so far (completed in ${owner})${reasons.length ? `: ${reasons.join('; ')}` : ''}` : `not in ${slice} (${owner})`;
    else if (passing.length === 0) result = 'MISSING';
    // A partial row's reason names the run that completes it; once that run passed too, the row is whole.
    else if (full) result = 'pass';
    else result = `partial: ${reasons.join('; ')}`;
    if (result === 'FAIL' || result === 'MISSING') bad = true;
    const covered = [...new Set(rows.map((r) => `${r.status === 'passed' ? '✓' : r.status === 'failed' ? '✗' : '(not run)'} \`${r.file.split('/').pop()}\` ${r.title.replace(TAG_S3B, '').trim()}`))].join('<br>');
    lines.push(`| ${n} | ${result} | ${covered || '—'} |`);
  }
  const table = lines.join('\n');
  console.log(`\n${table}\n`);
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${table}\n`);
  }
  return bad;
}

if (S3B) process.exit(s3bReport(outPath) ? 1 : 0);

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
if (s2Also && (await s2Report(s2Also, s2Out))) failed = true;
process.exit(failed ? 1 : 0);
