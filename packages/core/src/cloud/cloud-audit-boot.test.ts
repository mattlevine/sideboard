import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { nextAuditEntry, type AuditEntry } from './audit-log.js';

/**
 * The default `xs` cloud host has 256 MB. Loading the whole audit log, it was
 * killed at boot by about 150,000 entries. This writes far more, as one file
 * from before the log was bounded, and boots a real host on it with a 64 MB
 * heap: the 154 MB file alone is more than twice that, and the records parsed
 * whole take several times it. (The 256 MB container measurements are in the
 * cloud security review.)
 */

const RECORDS = 600_000;
const HEAP_MB = 64;

const core = join(dirname(fileURLToPath(import.meta.url)), '../..');

async function bundleChild(out: string): Promise<void> {
  const require = createRequire(import.meta.url);
  const esbuild = createRequire(require.resolve('tsup'))('esbuild') as { build(options: Record<string, unknown>): Promise<unknown> };
  await esbuild.build({ entryPoints: [join(core, 'src/cloud/testing/audit-boot-child.ts')], bundle: true, platform: 'node', format: 'esm', packages: 'external', outfile: out, logLevel: 'silent' });
}

function writeOldLog(dir: string): number {
  const bodies = openSync(join(dir, 'audit.jsonl'), 'w');
  const spine = openSync(join(dir, 'audit-spine.jsonl'), 'w');
  let last: AuditEntry | null = null;
  let body = '';
  let rows = '';
  for (let i = 1; i <= RECORDS; i++) {
    last = nextAuditEntry(last, 'ws-dns-refused', { name: `n${i}.example.com`, count: 1, machine: '1234567890abcd', workspace: 'ws-0123456789abcdef' }, i);
    body += `${JSON.stringify(last)}\n`;
    rows += `${last.seq} ${last.hash}\n`;
    if (i % 5000 === 0 || i === RECORDS) {
      writeSync(bodies, body);
      writeSync(spine, rows);
      body = '';
      rows = '';
    }
  }
  closeSync(bodies);
  closeSync(spine);
  return statSync(join(dir, 'audit.jsonl')).size;
}

describe('a 256 MB cloud host and a very large audit log', () => {
  it(`boots on ${RECORDS.toLocaleString('en-US')} records, then boots again on what it kept`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-boot-'));
    // Beside node_modules, so the bundle's external imports resolve.
    const build = join(core, 'node_modules/.cache/audit-boot-test');
    mkdirSync(build, { recursive: true });
    try {
      const child = join(build, `child-${process.pid}.mjs`);
      await bundleChild(child);
      expect(writeOldLog(dir)).toBeGreaterThan(128 * 1024 * 1024);
      const key = randomBytes(32).toString('hex');
      const boot = (on = dir) =>
        JSON.parse(execFileSync(process.execPath, [`--max-old-space-size=${HEAP_MB}`, child, on, key], { encoding: 'utf8' }).trim().split('\n').at(-1)!) as {
          bootMs: number;
          recheckMs: number;
          head: number;
          firstHeld: number;
          corrupt: number;
          dropped: number;
          maxRssMb: number;
        };
      // For the log only: peak resident memory counts Node's own code and read buffers, and differs
      // by platform. The heap limit is what this test holds the host to.
      const empty = mkdtempSync(join(tmpdir(), 'audit-boot-empty-'));
      const baseline = boot(empty);
      rmSync(empty, { recursive: true, force: true });
      console.log('empty volume', baseline);
      const first = boot();
      console.log('first boot', first);
      const second = boot();
      console.log('second boot', second);
      for (const run of [first, second]) {
        expect(run.corrupt).toBe(0);
        // A device waits 10 s for an audit answer.
        expect(run.recheckMs).toBeLessThan(5000);
        expect(run.head).toBeGreaterThan(RECORDS);
        // Past the disk cap the oldest went, and every one of them is counted.
        expect(run.dropped).toBeGreaterThan(0);
        expect(run.dropped).toBe(run.firstHeld - 1);
      }
      expect(second.dropped).toBeGreaterThanOrEqual(first.dropped);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(build, { recursive: true, force: true });
    }
  }, 180_000);
});
