'use strict';

/**
 * electron-builder `afterPack`: fail the pack, before signing and publishing,
 * when a bundled runtime cannot run. electron-builder 26 leaves the top-level
 * `node_modules` of an `extraResources` folder out unless it is listed as its
 * own entry, and the build still succeeds without it.
 */
const fs = require('fs');
const path = require('path');
const { assertIsolatedCliRuns } = require('./stage-sideboard-mcp.js');

/** macOS 13, the oldest Electron 45 runs on. electron-updater compares Darwin versions. */
const MINIMUM_DARWIN_VERSION = '22.0.0';

/**
 * Put `minimumSystemVersion` in latest-mac.yml so a Mac on macOS 12 is not
 * offered an app it cannot open. The builder copies `releaseInfo` into that
 * file, but its config schema has no such key, so it is set here, after the
 * config was validated.
 */
function gateUpdateFeed(config) {
  config.releaseInfo = { ...config.releaseInfo, minimumSystemVersion: MINIMUM_DARWIN_VERSION };
}

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  gateUpdateFeed(context.packager.config);
  const resources = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents/Resources',
  );
  const required = [
    'sideboard-mcp/node_modules/@modelcontextprotocol/sdk/package.json',
    'sideboard-mcp/node_modules/better-sqlite3/prebuilds/darwin-arm64.node',
    'cursor-runtime/node_modules/@anthropic-ai/claude-agent-sdk/package.json',
    'cursor-runtime/node_modules/execa/package.json',
  ];
  const missing = required.filter((file) => !fs.existsSync(path.join(resources, file)));
  if (missing.length > 0) {
    throw new Error(`after-pack: packaged resources are missing:\n${missing.join('\n')}`);
  }
  // Imports resolve only inside the packaged folder, run by the bundled Node.
  assertIsolatedCliRuns(path.join(resources, 'node/bin/node'), path.join(resources, 'sideboard-mcp'));
};
