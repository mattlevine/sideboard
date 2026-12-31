import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BRIGHTSY_VERSION, CLAUDE_CODE_VERSION, CODEX_VERSION, CONNECTION_CLI_INSTALL_STEP, CONNECTION_CLI_PREFIX, COPILOT_VERSION, CURSOR_SDK_VERSION, HARNESS_INSTALL_STEP, HARNESS_PREFIX, OPENCODE_VERSION, SUPABASE_CLI_VERSION, VERCEL_CLI_VERSION } from './harness-pins.js';
import { CLOUD_HARNESS_IDS } from './harnesses.js';
import { hostSetupScript } from './sprites/host-sprite.js';
import { bundleDigest, templateSetupScript } from './sprites/template-setup.js';
import { EXEC_ARG_MAX } from './testing/fake-sprites.js';

/** Slice SL0 (docs/system/self-hosted-cloud.md §22.7): every cloud machine gets the same, pinned `claude` and `codex`. */

const bundle = { path: '/tmp/sideboard-workspace.tgz', sha256: bundleDigest(Buffer.from('b')) };
const dockerfile = (app: string) => readFileSync(fileURLToPath(new URL(`../../../../apps/${app}/Dockerfile`, import.meta.url)), 'utf8');

/** Each pinned CLI, how its stand-in prints its version, and the name the install's failure gives it. */
const REPORTS = {
  claude: (v: string) => `${v} (Claude Code)`,
  codex: (v: string) => `codex-cli ${v}`,
  opencode: (v: string) => v,
  copilot: (v: string) => `GitHub Copilot CLI ${v}.\nRun 'copilot update' to check for updates.`,
  brightsy: (v: string) => v,
} as const;
const PINS = { claude: CLAUDE_CODE_VERSION, codex: CODEX_VERSION, opencode: OPENCODE_VERSION, copilot: COPILOT_VERSION, brightsy: BRIGHTSY_VERSION, '@cursor/sdk': CURSOR_SDK_VERSION };
type Versions = Record<keyof typeof PINS, string>;

/** The install step run for real, against a stand-in npm that "installs" CLIs reporting `versions`. */
function install(versions: Versions) {
  const dir = mkdtempSync(join(tmpdir(), 'harness-pins-'));
  try {
    const bin = join(dir, 'bin');
    const prefix = join(dir, 'prefix');
    mkdirSync(bin);
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    const exe = (path: string, body: string) => {
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
    };
    // The real node, behind a file of its own, so `dirname $(readlink -f node)` finds the stand-in npm beside it.
    exe(join(bin, 'node'), `exec "${process.execPath}" "$@"`);
    // What npm "installs": a copy of each CLI's stand-in, which prints what that CLI prints for --version.
    mkdirSync(join(dir, 'stubs'));
    for (const tool of Object.keys(REPORTS) as (keyof typeof REPORTS)[]) exe(join(dir, 'stubs', tool), `cat <<'EOF_VERSION'\n${REPORTS[tool](versions[tool])}\nEOF_VERSION`);
    exe(
      join(bin, 'npm'),
      `echo "$@" > "${dir}/npm-args"
cp ${dir}/stubs/* "${prefix}/bin/"
mkdir -p "${prefix}/lib/node_modules/@cursor/sdk" && echo '{"version":"${versions['@cursor/sdk']}"}' > "${prefix}/lib/node_modules/@cursor/sdk/package.json"`,
    );
    const script = `set -eu\n${HARNESS_INSTALL_STEP.replaceAll(HARNESS_PREFIX, prefix).replaceAll('/usr/local/bin', bin).replaceAll('/tmp/harness-install.log', join(dir, 'log'))}`;
    const r = spawnSync('sh', ['-c', script], { encoding: 'utf8' });
    return { status: r.status, stderr: r.stderr, args: readFileSync(join(dir, 'npm-args'), 'utf8').trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('SL0 and H0: pinned harness CLIs', () => {
  it('the Sprites template and the host Sprite setup install the pins and stop unless every CLI reports its own', () => {
    expect(templateSetupScript(bundle)).toContain(HARNESS_INSTALL_STEP);
    expect(hostSetupScript(bundle)).toContain(HARNESS_INSTALL_STEP);
    const ok = install({ ...PINS });
    expect(ok).toMatchObject({ status: 0 });
    for (const [pkg, version] of [
      ['@anthropic-ai/claude-code', CLAUDE_CODE_VERSION],
      ['@openai/codex', CODEX_VERSION],
      ['opencode-ai', OPENCODE_VERSION],
      ['@github/copilot', COPILOT_VERSION],
      ['@brightsy/cli', BRIGHTSY_VERSION],
      ['@cursor/sdk', CURSOR_SDK_VERSION],
    ]) {
      expect(ok.args, pkg).toContain(`${pkg}@${version}`);
    }
    // One wrong version stops the setup, and the message names the CLI.
    for (const tool of Object.keys(PINS) as (keyof typeof PINS)[]) {
      const bad = install({ ...PINS, [tool]: '0.0.1' });
      expect(bad, tool).toMatchObject({ status: 1, stderr: expect.stringContaining(`${tool} is not ${PINS[tool]}`) });
    }
  });

  it('every harness the registry names has a pin here or says why not', () => {
    // Antigravity is the one without a pin: its installer is a script that updates itself (harness-pins.ts).
    const pinned = new Set(['claude', 'codex', 'opencode', 'copilot', 'brightsy', 'cursor']);
    for (const id of CLOUD_HARNESS_IDS) expect(pinned.has(id) || id === 'antigravity', id).toBe(true);
  });

it('the template script still fits in one exec argument', () => {
    expect(Buffer.byteLength(templateSetupScript(bundle))).toBeLessThanOrEqual(EXEC_ARG_MAX);
  });

  it('workspace machines, and only they, also get the pinned Vercel and Supabase CLIs', () => {
    expect(templateSetupScript(bundle)).toContain(CONNECTION_CLI_INSTALL_STEP);
    expect(hostSetupScript(bundle)).not.toContain(CONNECTION_CLI_PREFIX);
    const workspace = dockerfile('workspace');
    expect(workspace).toContain(`ARG VERCEL_CLI_VERSION=${VERCEL_CLI_VERSION}\n`);
    expect(workspace).toContain(`ARG SUPABASE_CLI_VERSION=${SUPABASE_CLI_VERSION}\n`);
    expect(workspace).toContain('npm install -g --omit=dev "vercel@${VERCEL_CLI_VERSION}" "supabase@${SUPABASE_CLI_VERSION}"');
    expect(dockerfile('cloud-host')).not.toContain('VERCEL_CLI_VERSION');
  });

  it('the cloud host and workspace images install the same pins', () => {
    for (const app of ['cloud-host', 'workspace']) {
      const file = dockerfile(app);
      expect(file, app).toContain(`ARG CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}\n`);
      expect(file, app).toContain(`ARG CODEX_VERSION=${CODEX_VERSION}\n`);
      expect(file, app).toContain(`ARG OPENCODE_VERSION=${OPENCODE_VERSION}\n`);
      expect(file, app).toContain(`ARG COPILOT_VERSION=${COPILOT_VERSION}\n`);
      expect(file, app).toContain(`ARG BRIGHTSY_VERSION=${BRIGHTSY_VERSION}\n`);
      expect(file, app).toContain(`ARG CURSOR_SDK_VERSION=${CURSOR_SDK_VERSION}\n`);
      expect(file, app).toContain('npm install -g --omit=dev "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" "opencode-ai@${OPENCODE_VERSION}" "@github/copilot@${COPILOT_VERSION}" "@brightsy/cli@${BRIGHTSY_VERSION}" "@cursor/sdk@${CURSOR_SDK_VERSION}"');
    }
  });
});
