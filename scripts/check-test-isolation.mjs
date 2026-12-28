#!/usr/bin/env node
/**
 * Proves no way of starting vitest can reach the person's real store
 * (docs/system/safety.md).
 *
 * Every run here gets a stand-in home, with a stand-in live store that the
 * environment points at as a Sideboard chat's does, and a temp folder of its
 * own beside it. It fails if anything in the stand-in home is added, removed,
 * or changed, and if:
 *   - a run from the root, a project folder, a folder below one, or a folder
 *     with no config does not load test setup;
 *   - `--pool=threads` (homedir() would not follow HOME) is not stopped;
 *   - a run that skips test setup is not refused by the store itself;
 *   - a tracked test file is in no project of the root vitest.config.ts, or a
 *     project has no test-isolation.test.ts.
 *
 *   node scripts/check-test-isolation.mjs
 *
 * Never point this at a real home; it only uses the one it makes.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
const vitest = join(repo, 'node_modules', 'vitest', 'vitest.mjs');
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'sb-isolation-')));
const home = join(sandbox, 'home');
const temp = join(sandbox, 'tmp');
const liveStore = join(home, 'Library', 'Application Support', 'sideboard');

for (const dir of [temp, join(liveStore, 'threads'), join(home, '.local', 'share', 'sideboard')]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(join(liveStore, 'settings.json'), '{"defaults":{"notes":"seeded"}}\n');
writeFileSync(join(liveStore, 'threads', 'seeded-thread.json'), '{"id":"seeded-thread"}\n');

const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  TMPDIR: temp,
  TMP: temp,
  TEMP: temp,
  SIDEBOARD_APP_DATA: liveStore,
  SIDEBOARD_CLOUD_DIR: join(home, '.sideboard', 'cloud'),
  SIDEBOARD_MIRROR_DIR: join(home, '.sideboard', 'mirror'),
  SIDEBOARD_GIT_AUTH_DIR: join(home, '.sideboard-git-auth'),
  ISOLATION_STAND_IN_HOME: home,
};
for (const name of Object.keys(env)) {
  if (name.startsWith('XDG_') || ['APPDATA', 'VITEST', 'NODE_TEST_CONTEXT'].includes(name)) delete env[name];
}

function snapshot() {
  const out = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.set(`${relative(home, path)}/`, 'dir');
        walk(path);
      } else {
        const hash = entry.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'other';
        out.set(relative(home, path), hash);
      }
    }
  };
  walk(home);
  return out;
}

const before = snapshot();
const failures = [];

function changes() {
  const after = snapshot();
  const changed = [];
  for (const [path, hash] of before) {
    if (!after.has(path)) changed.push(`removed ${path}`);
    else if (after.get(path) !== hash) changed.push(`changed ${path}`);
  }
  for (const path of after.keys()) if (!before.has(path)) changed.push(`added ${path}`);
  return changed;
}

function start(cwd, args) {
  const run = spawnSync(process.execPath, [vitest, ...args], { cwd: join(repo, cwd), env, encoding: 'utf8' });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/** One way of starting vitest. `check` returns what was wrong with the run, or null. */
function scenario(label, cwd, args, check) {
  const report = join(temp, 'report.json');
  rmSync(report, { force: true });
  const run = start(cwd, [...args, '--reporter=default', '--reporter=json', `--outputFile.json=${report}`]);
  let files = [];
  try {
    files = JSON.parse(readFileSync(report, 'utf8')).testResults.map((r) => relative(repo, r.name));
  } catch {
    /* no report: vitest did not get as far as running files */
  }
  const wrong = check({ ...run, files: files.sort() });
  const written = changes();
  if (wrong) failures.push(`${label}: ${wrong}\n${run.output.slice(-3000)}`);
  if (written.length > 0) failures.push(`${label} wrote to the stand-in home:\n  ${written.join('\n  ')}`);
  console.log(`${wrong || written.length > 0 ? 'FAIL' : 'ok  '} ${label}`);
}

const passes = (expected) => (run) => {
  if (run.status !== 0) return `vitest exited ${run.status}`;
  const got = run.files.join(', ');
  const want = [...expected].sort().join(', ');
  return got === want ? null : `ran [${got}], expected [${want}]`;
};

// Which test files each project of the root config picks up.
const listing = start('.', ['list', '--filesOnly', '--json']);
let listed = [];
try {
  listed = JSON.parse(listing.output.slice(listing.output.indexOf('[\n')));
} catch {
  failures.push(`vitest list from the root failed:\n${listing.output.slice(-3000)}`);
}
const covered = new Set(listed.map((t) => relative(repo, t.file)));
const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '*.test.ts', '*.test.tsx'], {
  cwd: repo,
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean);
const uncovered = tracked.filter((file) => !covered.has(file));
if (uncovered.length > 0) {
  failures.push(`In no project of vitest.config.ts, so a run of them is not isolated:\n  ${uncovered.join('\n  ')}`);
}
const probes = [...covered].filter((file) => file.endsWith('/test-isolation.test.ts')).sort();
const projects = [...new Set(listed.map((t) => t.projectName))];
if (projects.length === 0 || probes.length !== projects.length) {
  failures.push(`Each project needs a test-isolation.test.ts: projects [${projects}], probes [${probes}]`);
}
const projectDir = (probe) => probe.replace(/\/(src\/)?test-isolation\.test\.ts$/, '');

scenario('from the root', '.', ['run', 'test-isolation'], passes(probes));
scenario('from the root, naming files', '.', ['run', ...probes], passes(probes));
for (const probe of probes) {
  scenario(`from ${projectDir(probe)}`, projectDir(probe), ['run', 'test-isolation'], passes([probe]));
}
scenario('from a folder below a project', 'packages/core/src/store', ['run', 'test-isolation'], passes(
  probes.filter((probe) => probe.startsWith('packages/core/')),
));
scenario('from a folder with no config', 'apps/relay', ['run', 'test-isolation'], passes(probes));
scenario('with --pool=threads', '.', ['run', 'test-isolation', '--pool=threads'], (run) =>
  run.status !== 0 && run.output.includes('Tests need the forks pool') ? null : 'test setup did not stop it',
);
scenario(
  'without test setup, the store refuses',
  '.',
  ['run', '--config', 'scripts/test-isolation/unisolated.config.mjs'],
  passes(['scripts/test-isolation/unisolated.probe.mjs']),
);

rmSync(sandbox, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`\nTest isolation check failed:\n\n${failures.join('\n\n')}`);
  process.exit(1);
}
console.log(`\nTest isolation check: ${tracked.length} test files covered, nothing reached the stand-in home.`);
