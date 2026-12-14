/**
 * `.claude/skills/pr-images/upload.mjs`: images reach a pull request only from
 * this checkout, and evidence pairs the same way as core (`listEvidencePairs`),
 * skips a pair with no UI change, and refuses folders outside `.context/`.
 * Every run is `--dry-run` with no `gh` on PATH, so nothing reaches GitHub.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listEvidencePairs } from './evidence.js';

const UPLOAD_MJS = resolve(__dirname, '../../../../.claude/skills/pr-images/upload.mjs');

/** A solid PNG, with an optional block of another color in the top-left corner. */
function png(width: number, height: number, rgb: number[], block?: { w: number; h: number; rgb: number[] }): Buffer {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = block && x < block.w && y < block.h ? block.rgb : rgb;
      raw.set([...c, 255], y * (width * 4 + 1) + 1 + x * 4);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

describe('upload.mjs', () => {
  let home = '';
  let project = '';
  const grey = [30, 30, 30];
  const badge = { w: 40, h: 12, rgb: [0, 120, 255] };
  /** An after shows a new badge unless `same`; a before never does. */
  const shot = (name: string, same = false) =>
    writeFileSync(join(project, '.context', 'evidence', name), png(400, 300, grey, name.endsWith('after.png') && !same ? badge : undefined));

  beforeEach(() => {
    // Real path: the script resolves the cwd, and /var is /private/var on macOS.
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-upload-mjs-')));
    project = join(home, 'project');
    mkdirSync(join(project, '.context', 'evidence'), { recursive: true });
    shot('1765400000000-review-tab-before.png');
    shot('1765400001000-review-tab-after.png');
    shot('1765400002000-proof-tab-before.png');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /** `displays` stands in for this Mac's screens (added to them, never replacing them). */
  function run(...args: string[]) {
    const out = spawnSync(process.execPath, [UPLOAD_MJS, ...args, '--repo', 'acme/app'], {
      cwd: project,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: home, SIDEBOARD_EXTRA_DISPLAY_SIZES: '1512x982,3024x1964' },
    });
    const line = out.stdout.trim().split('\n').pop() ?? '';
    return { code: out.status, json: line ? JSON.parse(line) : null, stderr: out.stderr };
  }
  const evidence = (...args: string[]) => run('evidence', '--pr', '61', ...args);

  it('evidence: each complete pair, paired like core, and a pair missing a side is skipped', async () => {
    const out = evidence('--dry-run');
    expect(out.code).toBe(0);
    const core = await listEvidencePairs(project, Infinity);
    expect(core.filter((p) => p.before && p.after).map((p) => p.label)).toEqual(['review-tab']);
    expect(out.json.wouldUpload).toEqual([
      expect.objectContaining({
        label: 'review-tab',
        caption: 'Review tab: before and after',
        wouldUpload: ['.context/evidence/1765400000000-review-tab-before.png', '.context/evidence/1765400001000-review-tab-after.png'],
      }),
    ]);
    expect(out.json.skipped).toEqual([{ label: 'proof-tab', reason: expect.stringMatching(/No after\. Capture evidence after with label proof-tab/) }]);
  });

  it('evidence: skips a pair whose after looks the same as its before', () => {
    shot('1765400004000-proof-tab-after.png', true);
    const out = evidence('--dry-run', '--label', 'proof-tab');
    expect(out.json.wouldUpload).toEqual([]);
    expect(out.json.skipped).toEqual([{ label: 'proof-tab', reason: expect.stringMatching(/looks the same as its before: no UI change/) }]);
  });

  it('evidence: refuses a folder outside .context/evidence and .context/cli, and a link out of it', () => {
    mkdirSync(join(project, 'shots'), { recursive: true });
    expect(evidence('--dir', 'shots', '--dry-run')).toMatchObject({ code: 1, stderr: expect.stringMatching(/not under \.context\/evidence/) });
    expect(evidence('--dir', join(home, 'project', '..'), '--dry-run').code).toBe(1);
    mkdirSync(join(project, '.context', 'cli'), { recursive: true });
    symlinkSync(join(project, 'shots'), join(project, '.context', 'cli', 'linked'));
    expect(evidence('--dir', '.context/cli/linked', '--dry-run')).toMatchObject({ code: 1, stderr: expect.stringMatching(/points outside/) });
  });

  it('upload: an image from this checkout goes out; one outside it is refused', () => {
    mkdirSync(join(project, '.context', 'cli'), { recursive: true });
    writeFileSync(join(project, '.context', 'cli', 'shot.png'), png(10, 10, grey));
    const ok = run('upload', '--pr', '55', '--caption', 'The card.', '--image', '.context/cli/shot.png', '--dry-run');
    expect(ok).toMatchObject({ code: 0, json: { dryRun: true, pr: 55, repo: 'acme/app', caption: 'The card.' } });
    writeFileSync(join(home, 'outside.png'), 'x');
    const out = run('upload', '--pr', '55', '--caption', 'Outside.', '--image', join(home, 'outside.png'), '--dry-run');
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/outside this checkout/);
  });

  it('upload and evidence both refuse a capture the size of a whole display', () => {
    mkdirSync(join(project, '.context', 'cli'), { recursive: true });
    writeFileSync(join(project, '.context', 'cli', 'full.png'), png(1512, 982, grey));
    const out = run('upload', '--pr', '55', '--caption', 'Whole screen.', '--image', '.context/cli/full.png', '--dry-run');
    expect(out).toMatchObject({ code: 1, stderr: expect.stringMatching(/1512×982, the size of a whole display/) });
    shot('1765400005000-proof-tab-after.png');
    writeFileSync(join(project, '.context', 'evidence', '1765400005000-proof-tab-after.png'), png(1512, 982, grey, badge));
    expect(evidence('--dry-run', '--label', 'proof-tab')).toMatchObject({ code: 1, stderr: expect.stringMatching(/size of a whole display/) });
  });

  it('upload refuses an image whose size it cannot read', () => {
    mkdirSync(join(project, '.context', 'cli'), { recursive: true });
    writeFileSync(join(project, '.context', 'cli', 'odd.png'), 'not really a png');
    const out = run('upload', '--pr', '55', '--caption', 'Odd.', '--image', '.context/cli/odd.png', '--dry-run');
    expect(out).toMatchObject({ code: 1, stderr: expect.stringMatching(/cannot read its size/) });
  });
});
