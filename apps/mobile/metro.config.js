const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

// pnpm puts packages behind symlinks into the workspace store. Metro's
// default lookup stops at apps/mobile/node_modules names and misses them.
config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];
config.resolver.unstable_enableSymlinks = true;
config.resolver.unstable_enablePackageExports = true;

// packages/core compiles with `module: NodeNext`, so its relative imports end
// in `.js` (`./client-flows.js`) while the file on disk is `.ts`. Metro has no
// `.js` -> `.ts` fallback, so the phone could not bundle any core module that
// imports a sibling (the whole `cloud/` tree). For a relative `.js` import from
// a TypeScript file, resolve it without the extension first (Metro then tries
// `sourceExts`: `.ts`, `.tsx`, ..., `.js`), and fall back to the name as
// written. CI bundles the phone (`pnpm --filter @sideboard-ai/mobile bundle`).
const upstreamResolve = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolve = upstreamResolve ?? context.resolveRequest;
  if (/^\.\.?\//.test(moduleName) && moduleName.endsWith('.js') && /\.tsx?$/.test(context.originModulePath)) {
    try {
      return resolve(context, moduleName.slice(0, -'.js'.length), platform);
    } catch {
      // Not a `.ts` sibling: resolve the specifier as written below.
    }
  }
  return resolve(context, moduleName, platform);
};

module.exports = config;
