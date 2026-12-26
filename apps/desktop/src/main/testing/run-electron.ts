/** Launch a throwaway Electron app for a `*.electron.test.ts`, and read what it wrote. */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { build, transformWithEsbuild, type Rollup } from 'vite';

export const require = createRequire(import.meta.url);
const run = promisify(execFile);

const electronInstalled = existsSync(join(dirname(require.resolve('electron/package.json')), 'path.txt'));

/** False where Electron cannot open a window. `REQUIRE_ELECTRON_TEST=1` (CI) never skips. */
export const canRunElectron =
  process.env.REQUIRE_ELECTRON_TEST === '1' ||
  (electronInstalled && (process.platform !== 'linux' || Boolean(process.env.DISPLAY)));

export function harnessDir(): string {
  return mkdtempSync(join(tmpdir(), 'sb-nav-'));
}

/** A source file under `src/`, as JavaScript the harness can load. */
export async function compiled(path: string, format: 'esm' | 'cjs' | 'iife', globalName?: string): Promise<string> {
  const file = join(__dirname, '../..', path);
  const { code } = await transformWithEsbuild(readFileSync(file, 'utf8'), file, {
    loader: 'ts',
    format,
    ...(globalName ? { globalName } : {}),
  });
  return code;
}

/** `renderer/src/testing/external-link-page.tsx` and what it imports, as one script. */
export async function pageScript(): Promise<string> {
  const src = join(__dirname, '../..');
  const out = (await build({
    configFile: false,
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    mode: 'production',
    esbuild: { jsx: 'automatic', jsxDev: false },
    resolve: { alias: { '@sideboard/mcp-ui': join(src, '../../../packages/core/src/mcp-ui/client.ts') } },
    build: {
      write: false,
      minify: false,
      lib: { entry: join(src, 'renderer/src/testing/external-link-page.tsx'), formats: ['iife'], name: 'page' },
    },
  })) as Rollup.RollupOutput[];
  return out[0]!.output[0].code;
}

/** The app's own CSP, so a test cannot pass on a stricter page than ships. */
export function appCsp(): string {
  return readFileSync(join(__dirname, '../../renderer/index.html'), 'utf8').match(
    /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/,
  )![0];
}

export async function runElectron<T>(dir: string, job: object): Promise<T> {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'nav-harness', main: 'main.mjs' }));
  writeFileSync(join(dir, 'job.json'), JSON.stringify(job));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const flags = process.platform === 'linux' ? ['--no-sandbox'] : [];
  await run(require('electron') as unknown as string, [...flags, dir], { env, timeout: 90_000 });
  return JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')) as T;
}
