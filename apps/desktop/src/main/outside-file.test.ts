import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { OUTSIDE_FILE_MAX_BYTES, readOutsideFile, statOutsideFile } from './outside-file';

const dir = mkdtempSync(join(tmpdir(), 'sideboard-outside-file-'));
const notes = join(dir, 'notes.txt');
writeFileSync(notes, 'hello\n');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('outside-file', () => {
  it('reads a file by absolute path and keeps that path', () => {
    expect(statOutsideFile(notes)).toBe('file');
    expect(readOutsideFile(notes)).toMatchObject({ path: notes, content: 'hello\n', binary: false });
  });

  it('tells a folder and a missing file apart', () => {
    expect(statOutsideFile(dir)).toBe('dir');
    expect(() => readOutsideFile(dir)).toThrow('Not a file');
    expect(statOutsideFile(join(dir, 'gone.txt'))).toBe('missing');
    expect(() => readOutsideFile(join(dir, 'gone.txt'))).toThrow('File not found');
  });

  it('takes absolute paths only', () => {
    expect(statOutsideFile('notes.txt')).toBe('missing');
    expect(() => readOutsideFile('notes.txt')).toThrow('File not found');
  });

  it('refuses a file too large to load', () => {
    const big = join(dir, 'big.log');
    writeFileSync(big, Buffer.alloc(OUTSIDE_FILE_MAX_BYTES + 1));
    expect(() => readOutsideFile(big)).toThrow('too large');
  });
});
