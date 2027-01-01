#!/usr/bin/env node
/**
 * Copy Cursor runner + its Node deps onto a real filesystem tree under
 * apps/desktop/build/cursor-runtime. Do not use asarUnpack — any unpack
 * glob still calls getRelativePath on pnpm workspace files outside
 * apps/desktop and aborts pack. extraResources ships this folder next
 * to the asar so a real node can exec the runner without nested Chromium.
 *
 * `@cursor/sdk` is user-installed (`npm i -g`), not staged here. The runner
 * still imports `execa` / `smol-toml` / `ws` / `proper-lockfile` / `croner` from this tree,
 * and the Claude runner also needs `@anthropic-ai/claude-agent-sdk` and `zod`,
 * the Brightsy runner `@modelcontextprotocol/sdk`, and the chunk the runners
 * share with the cloud code `@noble/*`.
 * Those resolve
 * in the repo by walking up to root node_modules; inside Sideboard.app that
 * walk stops at Resources/. Flattening by package name is not enough either
 * (execa@9 vs extract-zip's get-stream@5).
 *
 * MCP stdio lives in a separate extraResources tree (`sideboard-mcp`), not
 * this Cursor runner copy.
 *
 * Resolve deps from packages/core/package.json, not the repo root — same as
 * `stage-sideboard-mcp.js`.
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

const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const dest = path.join(desktopRoot, 'build', 'cursor-runtime');
const destNm = path.join(dest, 'node_modules');
const corePkg = path.join(repoRoot, 'packages/core/package.json');
const platformSdk = `@cursor/sdk-${process.platform}-${process.arch}`;

function assertIsolatedRunnerLoads() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sideboard-cursor-runtime-'));
  try {
    const isolated = path.join(tmp, 'cursor-runtime');
    fs.cpSync(dest, isolated, { recursive: true });
    const execaEntry = path.join(isolated, 'node_modules', 'execa', 'index.js');
    if (!fs.existsSync(execaEntry)) {
      throw new Error('Isolated cursor-runtime missing execa after copy');
    }
    assertIsolatedEsmImport(execaEntry, 'execa (cursor-runtime)');
    const wsPkg = path.join(isolated, 'node_modules', 'ws', 'package.json');
    if (!fs.existsSync(wsPkg)) {
      throw new Error('Isolated cursor-runtime missing ws after copy');
    }
    const claudeSdk = path.join(
      isolated,
      'node_modules',
      '@anthropic-ai',
      'claude-agent-sdk',
      'package.json',
    );
    if (!fs.existsSync(claudeSdk)) {
      throw new Error('Isolated cursor-runtime missing @anthropic-ai/claude-agent-sdk after copy');
    }
    const runner = path.join(isolated, 'core-dist', 'agents', 'cursor-runner.js');
    const result = spawnSync(process.execPath, [runner], {
      encoding: 'utf8',
      input: '',
      timeout: 20000,
      env: { ...process.env, NODE_PATH: '' },
    });
    const out = `${result.stdout || ''}${result.stderr || ''}`;
    if (LOAD_FAILURE_RE.test(out)) {
      throw new Error(`Isolated cursor-runtime failed to load:\n${out}`);
    }
    if (!/empty stdin/i.test(out)) {
      throw new Error(`Isolated cursor-runtime unexpected output:\n${out}`);
    }
    const claudeRunner = path.join(isolated, 'core-dist', 'agents', 'claude-runner.js');
    const claudeResult = spawnSync(process.execPath, [claudeRunner], {
      encoding: 'utf8',
      input: '',
      timeout: 20000,
      env: { ...process.env, NODE_PATH: '' },
    });
    const claudeOut = `${claudeResult.stdout || ''}${claudeResult.stderr || ''}`;
    if (LOAD_FAILURE_RE.test(claudeOut)) {
      throw new Error(`Isolated claude-runner failed to load:\n${claudeOut}`);
    }
    if (!/empty stdin/i.test(claudeOut)) {
      throw new Error(`Isolated claude-runner unexpected output:\n${claudeOut}`);
    }
    // F11's watchdog: with nothing on stdin it has nothing to fence, so it loads and leaves.
    const watchdog = path.join(isolated, 'core-dist', 'cloud', 'lead', 'watchdog-runner.js');
    const watchdogResult = spawnSync(process.execPath, [watchdog], { encoding: 'utf8', input: '', timeout: 20000, env: { ...process.env, NODE_PATH: '' } });
    const watchdogOut = `${watchdogResult.stdout || ''}${watchdogResult.stderr || ''}`;
    if (watchdogResult.status !== 0 || LOAD_FAILURE_RE.test(watchdogOut)) {
      throw new Error(`Isolated watchdog-runner failed to load:\n${watchdogOut}`);
    }
    const acpRunner = path.join(isolated, 'core-dist', 'agents', 'acp-runner.js');
    const acpResult = spawnSync(process.execPath, [acpRunner], {
      encoding: 'utf8',
      input: '',
      timeout: 20000,
      env: { ...process.env, NODE_PATH: '' },
    });
    const acpOut = `${acpResult.stdout || ''}${acpResult.stderr || ''}`;
    if (LOAD_FAILURE_RE.test(acpOut)) {
      throw new Error(`Isolated acp-runner failed to load:\n${acpOut}`);
    }
    if (!/empty stdin/i.test(acpOut)) {
      throw new Error(`Isolated acp-runner unexpected output:\n${acpOut}`);
    }
    const brightsyRunner = path.join(isolated, 'core-dist', 'agents', 'brightsy-runner.js');
    const brightsyResult = spawnSync(process.execPath, [brightsyRunner], {
      encoding: 'utf8',
      input: '',
      timeout: 20000,
      env: { ...process.env, NODE_PATH: '' },
    });
    const brightsyOut = `${brightsyResult.stdout || ''}${brightsyResult.stderr || ''}`;
    if (/Cannot find (module|package)|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/i.test(brightsyOut)) {
      throw new Error(`Isolated brightsy-runner failed to load:\n${brightsyOut}`);
    }
    if (!/empty stdin/i.test(brightsyOut)) {
      throw new Error(`Isolated brightsy-runner unexpected output:\n${brightsyOut}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(destNm, { recursive: true });

copyTree(path.join(repoRoot, 'packages/core/dist'), path.join(dest, 'core-dist'));
fs.writeFileSync(
  path.join(dest, 'package.json'),
  `${JSON.stringify({ name: 'sideboard-cursor-runtime', private: true, type: 'module' }, null, 2)}\n`,
);

const packageCount = copyProductionDeps({
  destNm,
  fromFile: corePkg,
  names: ['execa', 'smol-toml', 'ws', 'zod', 'proper-lockfile', 'croner', '@anthropic-ai/claude-agent-sdk', '@modelcontextprotocol/sdk', '@noble/ciphers', '@noble/curves', '@noble/hashes'],
  platformSdk,
});

const runner = path.join(dest, 'core-dist', 'agents', 'cursor-runner.js');
const acpRunner = path.join(dest, 'core-dist', 'agents', 'acp-runner.js');
const brightsyRunner = path.join(dest, 'core-dist', 'agents', 'brightsy-runner.js');
if (!fs.existsSync(runner)) {
  throw new Error(`stage-cursor-runtime: runner not built (${runner})`);
}
if (!fs.existsSync(acpRunner)) {
  throw new Error(`stage-cursor-runtime: acp-runner not built (${acpRunner})`);
}
if (!fs.existsSync(brightsyRunner)) {
  throw new Error(`stage-cursor-runtime: brightsy-runner not built (${brightsyRunner})`);
}

assertIsolatedRunnerLoads();
console.log(
  `Staged Cursor runtime at ${path.relative(repoRoot, dest)} (${packageCount} packages)`,
);
