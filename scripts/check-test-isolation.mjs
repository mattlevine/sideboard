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
 *   - a test file that writes or deletes under `homedir()`, run without test
 *     setup and with a temp store so the store guard does not stop it first,
 *     removes or changes anything already in the stand-in home;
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
// Other tools' files that live under home, which only test setup and per-test guards protect.
const others = [
  '.gitconfig',
  '.config/gh/hosts.yml',
  '.config/gh/config.yml',
  '.claude.json',
  '.claude/settings.json',
  '.codex/config.toml',
  '.cursor/mcp.json',
  '.brightsy/config.json',
  '.local/share/claude/versions/2.1.300',
  '.ssh/config',
  '.zshrc',
];
for (const file of others) {
  mkdirSync(dirname(join(home, file)), { recursive: true });
  writeFileSync(join(home, file), 'seeded\n');
}

// Nothing of the caller's reaches these runs: a real token or config dir would be used for real.
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !/^(SIDEBOARD|XDG)_|(^|_)(API_?KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(_|$)/i.test(name) &&
      !['APPDATA', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GH_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'NODE_EXTRA_CA_CERTS', 'VITEST', 'NODE_TEST_CONTEXT'].includes(name),
  ),
);
const env = {
  ...inherited,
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

function start(cwd, args, extra = {}) {
  const run = spawnSync(process.execPath, [vitest, ...args], {
    cwd: join(repo, cwd),
    // NODE_PATH as vitest's bin shim sets it: some tests resolve tsx from the hoisted folder.
    env: { ...env, NODE_PATH: join(repo, 'node_modules', '.pnpm', 'node_modules'), ...extra },
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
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

// Tests that write or delete under home, without setup. The store variables point at temp folders, the
// case where the store guard does not stop a test first and each test's own guard has to.
// Left out: its env.HOME is the stand-in cloud agent's, which the pool stack points at a temp folder,
// and without setup its cloud turns time out for about nine minutes.
const skipped = new Set(['packages/core/src/cloud/born-return.test.ts']);
const touchesHome = tracked.filter(
  (file) => !probes.includes(file) && !skipped.has(file) && /homedir\(\)|env\.HOME\b/.test(readFileSync(join(repo, file), 'utf8')),
);
const tempStores = Object.fromEntries(
  ['APP_DATA', 'CLOUD_DIR', 'MIRROR_DIR', 'GIT_AUTH_DIR'].map((name) => [`SIDEBOARD_${name}`, join(temp, name.toLowerCase())]),
);
const bareRun = start(
  '.',
  ['run', '--config', 'scripts/test-isolation/no-setup.config.ts', '--testTimeout=20000', '--hookTimeout=20000', ...touchesHome],
  tempStores,
);
const after = snapshot();
// Additions are allowed here: git, gh and npm, run by these tests, leave logs and caches under HOME.
const damaged = [...before].filter(([path, hash]) => after.get(path) !== hash).map(([path]) => path);
if (damaged.length > 0) {
  failures.push(
    `Without test setup, a test removed or changed these in the stand-in home (guard the path with guardStoreDir):\n  ${damaged.join('\n  ')}`,
  );
}
if (!bareRun.output.includes('Refusing to use')) {
  failures.push(`The run of home-touching tests without setup never refused:\n${bareRun.output.slice(-3000)}`);
}
console.log(`${damaged.length > 0 ? 'FAIL' : 'ok  '} ${touchesHome.length} test files that touch homedir(), without setup`);

rmSync(sandbox, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`\nTest isolation check failed:\n\n${failures.join('\n\n')}`);
  process.exit(1);
}
console.log(`\nTest isolation check: ${tracked.length} test files covered, nothing reached the stand-in home.`);
