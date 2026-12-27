import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exportHandback } from './handback-export.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(join(dir, 'checkout', '.env'), 0o600);
    } catch {
      // not made
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('F11: what a cloud workspace sends back', () => {
  it('says when its env files cannot be read, rather than leaving them out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'handback-export-'));
    dirs.push(dir);
    const checkout = join(dir, 'checkout');
    mkdirSync(checkout);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: checkout });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(checkout, 'a.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    writeFileSync(join(checkout, '.env'), 'A=2\n');
    chmodSync(join(checkout, '.env'), 0o000);

    const answer = await exportHandback({ checkoutDir: checkout, home: join(dir, 'home'), have: null, sessions: [], delivered: { '.env': 'x'.repeat(64) } });
    expect(answer.ok).toBe(true);
    expect(answer.env).toEqual([]);
    expect(answer.envError).toMatch(/EACCES|permission/i);
  });
});
