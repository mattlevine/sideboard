import { describe, expect, it } from 'vitest';
import { parseSideboardFileLink } from './file-link';

describe('parseSideboardFileLink', () => {
  it('reads an absolute path, so a tap asks the Mac and gets an answer', () => {
    expect(parseSideboardFileLink('sideboard://file//Users/alex/some-folder/notes.txt#L3')).toEqual({
      path: '/Users/alex/some-folder/notes.txt',
      startLine: 3,
    });
  });

  it('keeps a relative path and rejects `..`', () => {
    expect(parseSideboardFileLink('sideboard://file/apps/a.ts')).toEqual({ path: 'apps/a.ts' });
    expect(parseSideboardFileLink('sideboard://file/../notes.txt')).toBeNull();
  });
});
