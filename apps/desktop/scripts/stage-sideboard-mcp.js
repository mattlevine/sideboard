#!/usr/bin/env node
/**
 * Copy CLI/core MCP onto a real filesystem tree under
 * apps/desktop/build/sideboard-mcp. extraResources ships this next to the
 * asar so packaged agents and other apps spawn `node …/run-stdio.js` — never
 * Sideboard.app as Node.
 *
 * Copying only `better-sqlite3` is not enough: tsup leaves `@modelcontextprotocol/sdk`,
 * `execa`, `zod`, etc. as runtime imports. Those resolve in the
 * repo by walking up to root node_modules; inside Sideboard.app that walk
 * stops at Resources/. Rebuild sqlite for the **bundled** official Node ABI
 * (not Homebrew Current on PATH) after the copy.
 *
 * Flattening by package name is not enough either: execa@9 needs ESM
 * get-stream@9 (`getStreamAsArray`) while extract-zip needs CJS get-stream@5.
 *
 * `cli-dist` (the bundled `sideboard` CLI) imports chalk, commander, ora, and
 * `@sideboard-ai/core`. Stage the CLI's own production deps too, and point
 * `node_modules/@sideboard-ai/core` at the staged `core-dist` with a one-line
 * re-export — never a second copy of core.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  LOAD_FAILURE_RE,
  assertIsolatedEsmImport,
  copyTree,
  copyProductionDeps,
} = require('./stage-node-deps.js');
const { bundledNodeDestBin, stageBundledNode } = require('./stage-bundled-node.js');

const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const dest = path.join(desktopRoot, 'build', 'sideboard-mcp');
const destNm = path.join(dest, 'node_modules');
const corePkgJson = path.join(repoRoot, 'packages/core/package.json');
const cliPkgJson = path.join(repoRoot, 'packages/cli/package.json');
const CORE_PKG_NAME = '@sideboard-ai/core';

function findNpmCliJs() {
  try {
    return require.resolve('npm/bin/npm-cli.js');
  } catch {
    // not resolvable from this node
  }
  const which = spawnSync('which', ['npm'], { encoding: 'utf8' });
  const npmBin = which.stdout.trim();
  if (which.status === 0 && npmBin) {
    const prefix = spawnSync(npmBin, ['prefix', '-g'], { encoding: 'utf8' });
    if (prefix.status === 0) {
      const cli = path.join(prefix.stdout.trim(), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (fs.existsSync(cli)) return cli;
    }
  }
  throw new Error('stage-sideboard-mcp: cannot find npm/bin/npm-cli.js to rebuild sqlite');
}

function rebuildBetterSqlite3ForBundledNode(nodeBin) {
  const sqliteDir = path.join(destNm, 'better-sqlite3');
  if (!fs.existsSync(path.join(sqliteDir, 'package.json'))) {
    throw new Error('stage-sideboard-mcp: better-sqlite3 missing after copy');
  }
  const target = spawnSync(nodeBin, ['-p', 'process.versions.node'], { encoding: 'utf8' });
  if (target.status !== 0 || !target.stdout.trim()) {
    throw new Error(`stage-sideboard-mcp: bundled node -p process.versions.node failed:\n${target.stderr}`);
  }
  const env = { ...process.env };
  delete env.npm_config_runtime;
  delete env.npm_config_target;
  env.npm_config_runtime = 'node';
  env.npm_config_target = target.stdout.trim();
  // Run npm's CLI *with* the bundled binary so lifecycle scripts (prebuild-install)
  // see that Node's ABI — Homebrew npm's shebang would rebuild for Cellar node.
  const result = spawnSync(nodeBin, [findNpmCliJs(), 'run', 'install'], {
    cwd: sqliteDir,
    encoding: 'utf8',
    env,
  });
  if (result.status !== 0) {
    throw new Error(
      `stage-sideboard-mcp: better-sqlite3 bundled-node rebuild failed:\n${result.stdout || ''}${result.stderr || ''}`,
    );
  }
  // node-gyp leaves Mach-O .o files under obj.target. codesign --timestamp
  // rejects them ("A timestamp was expected but was not found") and fails the pack.
  pruneSqliteObjects(sqliteDir);
}

function pruneSqliteObjects(sqliteDir) {
  fs.rmSync(path.join(sqliteDir, 'build', 'Release', 'obj.target'), { recursive: true, force: true });
  fs.rmSync(path.join(sqliteDir, 'build', 'Release', '.deps'), { recursive: true, force: true });
  const buildDir = path.join(sqliteDir, 'build');
  if (!fs.existsSync(buildDir)) return;
  const stack = [buildDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith('.o')) fs.rmSync(full);
    }
  }
}

function assertIsolatedMcpLoads(nodeBin) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sideboard-mcp-stage-'));
  try {
    const isolated = path.join(tmp, 'sideboard-mcp');
    fs.cpSync(dest, isolated, { recursive: true });
    const mcp = path.join(isolated, 'core-dist', 'mcp', 'run-stdio.js');
    const sqlite = spawnSync(
      nodeBin,
      [
        '-e',
        `require('module').createRequire(${JSON.stringify(mcp)})('better-sqlite3'); console.log('sqlite-ok');`,
      ],
      {
        encoding: 'utf8',
        timeout: 20000,
        env: { ...process.env, NODE_PATH: '' },
      },
    );
    const sqliteOut = `${sqlite.stdout || ''}${sqlite.stderr || ''}`;
    if (sqlite.status !== 0 || !/sqlite-ok/.test(sqliteOut)) {
      throw new Error(`Isolated MCP better-sqlite3 failed to load:\n${sqliteOut}`);
    }

    const execaEntry = path.join(isolated, 'node_modules', 'execa', 'index.js');
    if (!fs.existsSync(execaEntry)) {
      throw new Error('Isolated MCP missing execa after copy');
    }
    assertIsolatedEsmImport(execaEntry, 'execa (MCP)');

    const result = spawnSync(nodeBin, [mcp], {
      encoding: 'utf8',
      input: '',
      timeout: 8000,
      env: {
        ...process.env,
        NODE_PATH: '',
        SIDEBOARD_APP_DATA: path.join(tmp, 'app-data'),
      },
    });
    const out = `${result.stdout || ''}${result.stderr || ''}`;
    if (LOAD_FAILURE_RE.test(out)) {
      throw new Error(`Isolated MCP run-stdio failed to load:\n${out}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * `@sideboard-ai/core` for `cli-dist`: a tiny package whose entry re-exports
 * the staged `core-dist/index.js`. Core has one export (`.`), so one file.
 */
function stageCoreShim() {
  const shimDir = path.join(destNm, ...CORE_PKG_NAME.split('/'));
  fs.rmSync(shimDir, { recursive: true, force: true });
  fs.mkdirSync(shimDir, { recursive: true });
  const corePkg = JSON.parse(fs.readFileSync(corePkgJson, 'utf8'));
  fs.writeFileSync(
    path.join(shimDir, 'package.json'),
    `${JSON.stringify(
      {
        name: CORE_PKG_NAME,
        version: corePkg.version,
        private: true,
        type: 'module',
        exports: { '.': './index.js' },
      },
      null,
      2,
    )}\n`,
  );
  const target = path.relative(shimDir, path.join(dest, 'core-dist', 'index.js')).split(path.sep).join('/');
  fs.writeFileSync(path.join(shimDir, 'index.js'), `export * from '${target}';\n`);
}

function tail(text, max = 4000) {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

/**
 * Run the staged (or packaged) `cli-dist/index.js` the way the self-improvement
 * loop does: bundled node, no NODE_PATH, an empty app-data dir, from a copy
 * outside the repo so module resolution cannot walk up into workspace
 * node_modules. Throws unless `--version` and `history signals --since 1d`
 * both exit 0.
 *
 * @param {string} nodeBin bundled node binary
 * @param {string} mcpRoot a `sideboard-mcp` directory (build/ or Resources/)
 */
function assertIsolatedCliRuns(nodeBin, mcpRoot) {
  // Spawned with cwd: tmp — a relative node path would resolve against the temp dir.
  const node = path.resolve(nodeBin);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sideboard-cli-stage-'));
  try {
    const isolated = path.join(tmp, 'sideboard-mcp');
    fs.cpSync(mcpRoot, isolated, { recursive: true, verbatimSymlinks: true });
    const cli = path.join(isolated, 'cli-dist', 'index.js');
    if (!fs.existsSync(cli)) {
      throw new Error(`Isolated CLI entry missing (${cli})`);
    }
    const appData = path.join(tmp, 'app-data');
    fs.mkdirSync(appData, { recursive: true });
    const env = { ...process.env, NODE_PATH: '', SIDEBOARD_APP_DATA: appData };
    const runs = [
      { label: '--version', args: ['--version'], expect: /^\d+\.\d+\.\d+/ },
      { label: 'history signals --since 1d', args: ['history', 'signals', '--since', '1d'], expect: /Local history/ },
    ];
    for (const run of runs) {
      const result = spawnSync(node, [cli, ...run.args], {
        cwd: tmp,
        encoding: 'utf8',
        timeout: 30000,
        env,
      });
      const stdout = result.stdout || '';
      const stderr = result.stderr || '';
      if (
        result.status !== 0 ||
        !run.expect.test(stdout.trim()) ||
        LOAD_FAILURE_RE.test(stderr)
      ) {
        throw new Error(
          `Isolated CLI \`${run.label}\` failed (exit ${result.status}${result.signal ? `, ${result.signal}` : ''}${result.error ? `, ${result.error.message}` : ''}):\n${tail(`${stderr}${stdout}`)}`,
        );
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  await stageBundledNode();
  const nodeBin = bundledNodeDestBin();
  if (!fs.existsSync(nodeBin)) {
    throw new Error(`stage-sideboard-mcp: bundled Node missing (${nodeBin})`);
  }

  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(destNm, { recursive: true });

  copyTree(path.join(repoRoot, 'packages/core/dist'), path.join(dest, 'core-dist'));
  copyTree(path.join(repoRoot, 'packages/cli/dist'), path.join(dest, 'cli-dist'));
  const detachedSrc = path.join(repoRoot, 'scripts/detached-job.cjs');
  const detachedDest = path.join(dest, 'scripts/detached-job.cjs');
  if (!fs.existsSync(detachedSrc)) {
    throw new Error(`stage-sideboard-mcp: missing ${detachedSrc}`);
  }
  fs.mkdirSync(path.dirname(detachedDest), { recursive: true });
  fs.copyFileSync(detachedSrc, detachedDest);
  fs.writeFileSync(
    path.join(dest, 'package.json'),
    `${JSON.stringify({ name: 'sideboard-mcp', private: true, type: 'module' }, null, 2)}\n`,
  );

  const corePkg = JSON.parse(fs.readFileSync(corePkgJson, 'utf8'));
  const packageCount = copyProductionDeps({
    destNm,
    fromFile: corePkgJson,
    names: Object.keys(corePkg.dependencies || {}),
  });
  const cliPkg = JSON.parse(fs.readFileSync(cliPkgJson, 'utf8'));
  const cliPackageCount = copyProductionDeps({
    destNm,
    fromFile: cliPkgJson,
    names: Object.keys(cliPkg.dependencies || {}).filter((name) => name !== CORE_PKG_NAME),
  });
  stageCoreShim();

  rebuildBetterSqlite3ForBundledNode(nodeBin);
  assertIsolatedMcpLoads(nodeBin);
  assertIsolatedCliRuns(nodeBin, dest);

  const mcp = path.join(dest, 'core-dist', 'mcp', 'run-stdio.js');
  const mcpHttp = path.join(dest, 'core-dist', 'mcp', 'run-http.js');
  const cli = path.join(dest, 'cli-dist', 'index.js');
  if (!fs.existsSync(mcp) || !fs.existsSync(mcpHttp) || !fs.existsSync(cli)) {
    throw new Error(`stage-sideboard-mcp: MCP or CLI entry missing (${mcp}, ${mcpHttp}, ${cli})`);
  }

  console.log(
    `Staged Sideboard MCP at ${path.relative(repoRoot, dest)} (${packageCount + cliPackageCount} packages)`,
  );
}

module.exports = { assertIsolatedCliRuns };

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
