import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  expandFileRefsInValue,
  parseWholeFileRef,
  resolveWholeFileRef,
} from './file-ref.js';
import { expandToolInputFileRefs, resolveFileRefContent } from './file-ref-node.js';

describe('parseWholeFileRef', () => {
  it('parses whole-string $file: refs', () => {
    expect(parseWholeFileRef('$file:/tmp/doc.html')).toBe('/tmp/doc.html');
    expect(parseWholeFileRef('$file:C:\\docs\\a.md')).toBe('C:\\docs\\a.md');
  });

  it('rejects non-whole-value content', () => {
    expect(parseWholeFileRef('see $file:/tmp/doc.html')).toBeNull();
    expect(parseWholeFileRef(' $file:/tmp/doc.html')).toBeNull();
    expect(parseWholeFileRef('$file:')).toBeNull();
    expect(parseWholeFileRef('/tmp/doc.html')).toBeNull();
  });
});

describe('resolveWholeFileRef / resolveFileRefContent', () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('reads html/markdown file bodies for whole-value refs', () => {
    dir = mkdtempSync(join(tmpdir(), 'sb-file-ref-'));
    const htmlPath = join(dir, 'page.html');
    const mdPath = join(dir, 'notes.md');
    writeFileSync(htmlPath, '<!DOCTYPE html><html><body><h1>Hi</h1></body></html>\n');
    writeFileSync(mdPath, '# Notes\n\nHello.\n');

    expect(resolveFileRefContent(`$file:${htmlPath}`)).toContain('<h1>Hi</h1>');
    expect(resolveFileRefContent(`$file:${mdPath}`)).toContain('# Notes');
  });

  it('leaves non-whole-value content unchanged', () => {
    const text = 'Inline $file:/tmp/x.html mention';
    expect(resolveFileRefContent(text)).toBe(text);
    expect(resolveWholeFileRef('<p>hi</p>', () => 'nope')).toBe('<p>hi</p>');
  });

  it('returns explicit error content for missing files', () => {
    const missing = '/tmp/sideboard-missing-file-ref-does-not-exist.html';
    const out = resolveFileRefContent(`$file:${missing}`);
    expect(out).toContain('Error: could not resolve $file: ref');
    expect(out).toContain(missing);
    expect(out).not.toMatch(/^\$file:/);
  });

  it('rejects relative paths', () => {
    const out = resolveFileRefContent('$file:relative/path.html');
    expect(out).toContain('Path must be absolute');
    expect(out).not.toMatch(/^\$file:/);
  });
});

describe('expandFileRefsInValue / expandToolInputFileRefs', () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('expands nested tool args', () => {
    dir = mkdtempSync(join(tmpdir(), 'sb-file-ref-nest-'));
    const path = join(dir, 'doc.html');
    writeFileSync(path, '<html><body>Nested</body></html>\n');
    const input = {
      toolName: 'present_artifact',
      args: { type: 'html', content: `$file:${path}`, title: 'Doc' },
    };
    const expanded = expandToolInputFileRefs(input) as typeof input;
    expect(expanded.args.content).toContain('Nested');
    expect(expanded.args.title).toBe('Doc');
  });

  it('passes through non-ref strings in deep walks', () => {
    const value = { note: 'keep $file:/tmp/x.html literal', n: 1 };
    expect(expandFileRefsInValue(value, () => 'x')).toEqual(value);
  });
});
