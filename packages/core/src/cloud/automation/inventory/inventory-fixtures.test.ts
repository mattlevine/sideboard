/** The fixtures write under the home folder, so they refuse one that a run did not throw away. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { greenhouse, madeUpJob, write } from './inventory-fixtures.js';

let sandbox = '';

afterEach(() => {
  vi.unstubAllEnvs();
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

describe('the made-up jobs, in a run that skipped test setup', () => {
  it('write nothing in a home outside the temp folder', () => {
    sandbox = mkdtempSync(join(tmpdir(), 'fixture-home-'));
    const home = join(sandbox, 'home');
    const own = join(home, 'jobs', '1', 'seen.json');
    mkdirSync(join(home, 'jobs', '1'), { recursive: true });
    mkdirSync(join(sandbox, 'tmp'));
    writeFileSync(own, 'kept\n');
    // A stand-in home beside a temp folder of its own, as scripts/check-test-isolation.mjs has it.
    vi.stubEnv('HOME', home);
    vi.stubEnv('TMPDIR', join(sandbox, 'tmp'));

    expect(() => madeUpJob({ 'seen.json': '{}\n' }, (root) => `ls ${root}`)).toThrow(/Refusing/);
    expect(() => greenhouse()).toThrow(/Refusing/);
    expect(() => write(own, '{}\n')).toThrow(/Refusing/);

    expect(readFileSync(own, 'utf8')).toBe('kept\n');
    for (const made of ['scratch', 'work', '.claude']) expect(existsSync(join(home, made))).toBe(false);
  });
});
