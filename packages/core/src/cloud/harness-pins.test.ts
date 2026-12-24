import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CLAUDE_CODE_VERSION, CODEX_VERSION, HARNESS_INSTALL_STEP, HARNESS_PREFIX } from './harness-pins.js';
import { hostSetupScript } from './sprites/host-sprite.js';
import { bundleDigest, templateSetupScript } from './sprites/template-setup.js';
import { EXEC_ARG_MAX } from './testing/fake-sprites.js';

/** Slice SL0 (docs/system/self-hosted-cloud.md §22.7): every cloud machine gets the same, pinned `claude` and `codex`. */

const bundle = { path: '/tmp/sideboard-workspace.tgz', sha256: bundleDigest(Buffer.from('b')) };
const dockerfile = (app: string) => readFileSync(fileURLToPath(new URL(`../../../../apps/${app}/Dockerfile`, import.meta.url)), 'utf8');

/** The install step run for real, against a stand-in npm that "installs" CLIs reporting `versions`. */
function install(versions: { claude: string; codex: string }) {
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
    exe(join(bin, 'node'), 'exit 0');
    exe(
      join(bin, 'npm'),
      `echo "$@" > "${dir}/npm-args"
printf '#!/bin/sh\\necho "${versions.claude} (Claude Code)"\\n' > "${prefix}/bin/claude"
printf '#!/bin/sh\\necho "codex-cli ${versions.codex}"\\n' > "${prefix}/bin/codex"
chmod 0755 "${prefix}/bin/claude" "${prefix}/bin/codex"`,
    );
    const script = `set -eu\n${HARNESS_INSTALL_STEP.replaceAll(HARNESS_PREFIX, prefix).replaceAll('/usr/local/bin', bin).replaceAll('/tmp/harness-install.log', join(dir, 'log'))}`;
    const r = spawnSync('sh', ['-c', script], { encoding: 'utf8' });
    return { status: r.status, stderr: r.stderr, args: readFileSync(join(dir, 'npm-args'), 'utf8').trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('SL0: pinned harness CLIs', () => {
  it('the Sprites template and the host Sprite setup install the pins and stop unless both report them', () => {
    expect(templateSetupScript(bundle)).toContain(HARNESS_INSTALL_STEP);
    expect(hostSetupScript(bundle)).toContain(HARNESS_INSTALL_STEP);
    const ok = install({ claude: CLAUDE_CODE_VERSION, codex: CODEX_VERSION });
    expect(ok).toMatchObject({ status: 0 });
    expect(ok.args).toContain(`@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} @openai/codex@${CODEX_VERSION}`);
    expect(install({ claude: '2.1.286', codex: CODEX_VERSION })).toMatchObject({ status: 1, stderr: expect.stringContaining(`claude is not ${CLAUDE_CODE_VERSION}`) });
    expect(install({ claude: CLAUDE_CODE_VERSION, codex: '0.159.2' })).toMatchObject({ status: 1, stderr: expect.stringContaining(`codex is not ${CODEX_VERSION}`) });
  });

  it('the template script still fits in one exec argument', () => {
    expect(Buffer.byteLength(templateSetupScript(bundle))).toBeLessThanOrEqual(EXEC_ARG_MAX);
  });

  it('the cloud host and workspace images install the same pins', () => {
    for (const app of ['cloud-host', 'workspace']) {
      const file = dockerfile(app);
      expect(file, app).toContain(`ARG CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}\n`);
      expect(file, app).toContain(`ARG CODEX_VERSION=${CODEX_VERSION}\n`);
      expect(file, app).toContain('npm install -g --omit=dev "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}"');
    }
  });
});
