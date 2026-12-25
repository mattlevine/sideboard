import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLAUDE_CODE_VERSION, CODEX_VERSION } from '../cloud/harness-pins.js';
import { CLAUDE_CODE_RESUME_PEER, CODEX_RESUME_PEER, RESUME_CLAUDE_VERSIONS, RESUME_CODEX_VERSIONS } from './resume-versions.js';

const newer = (a: string, b: string) => {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
};

describe('the versions the resume test runs', () => {
  it('are the cloud\'s pin and a newer peer, for each CLI', () => {
    expect(RESUME_CLAUDE_VERSIONS).toEqual([CLAUDE_CODE_VERSION, CLAUDE_CODE_RESUME_PEER]);
    expect(RESUME_CODEX_VERSIONS).toEqual([CODEX_VERSION, CODEX_RESUME_PEER]);
    expect(newer(CLAUDE_CODE_RESUME_PEER, CLAUDE_CODE_VERSION)).toBe(true);
    expect(newer(CODEX_RESUME_PEER, CODEX_VERSION)).toBe(true);
  });

  it('are the ones scripts/install-resume-clis.sh reads out of the source (one place to bump)', () => {
    const root = join(import.meta.dirname, '../../../..');
    const script = readFileSync(join(root, 'scripts/install-resume-clis.sh'), 'utf8');
    // Run just its `const` reader against the real files, with npm swapped for a recorder.
    const reader = /^const\(\) \{[\s\S]*?^\}/m.exec(script)![0];
    const dir = mkdtempSync(join(tmpdir(), 'sb-versions-'));
    try {
      writeFileSync(join(dir, 'read.sh'), `ROOT=${JSON.stringify(root)}\n${reader}\nfor n in CLAUDE_CODE_VERSION:cloud/harness-pins.ts CODEX_VERSION:cloud/harness-pins.ts CLAUDE_CODE_RESUME_PEER:mirror/resume-versions.ts CODEX_RESUME_PEER:mirror/resume-versions.ts; do const "\${n%%:*}" "\${n#*:}"; done\n`);
      const out = execFileSync('bash', [join(dir, 'read.sh')], { encoding: 'utf8' }).trim().split('\n');
      expect(out).toEqual([CLAUDE_CODE_VERSION, CODEX_VERSION, CLAUDE_CODE_RESUME_PEER, CODEX_RESUME_PEER]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
