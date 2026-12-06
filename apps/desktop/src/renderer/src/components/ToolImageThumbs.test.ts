import { describe, expect, it } from 'vitest';
import type { MessagePart } from '@sideboard-ai/core';
import { inlineImagePaths, toolImagePaths } from './ToolImageThumbs';

const wt = '/Users/me/ws/repo';
const tool = (id: string, filePath: string, status: string): MessagePart =>
  ({ type: 'tool', id, name: 'Read', filePath, status }) as unknown as MessagePart;

describe('toolImagePaths', () => {
  it('keeps finished worktree images once, in order', () => {
    const parts = [
      tool('1', `${wt}/.context/cli/a.png`, 'done'),
      tool('2', `${wt}/src/App.tsx`, 'done'),
      tool('3', `${wt}/.context/cli/a.png`, 'done'),
      tool('4', 'docs/b.jpg', 'done'),
    ];
    expect(toolImagePaths(parts, wt)).toEqual(['.context/cli/a.png', 'docs/b.jpg']);
  });

  it('skips running and failed tools and images outside the worktree', () => {
    const parts = [
      tool('1', `${wt}/a.png`, 'running'),
      tool('2', `${wt}/b.png`, 'error'),
      tool('3', '/tmp/c.png', 'done'),
    ];
    expect(toolImagePaths(parts, wt)).toEqual([]);
  });

  it('skips an image the reply already draws inline', () => {
    const parts = [
      tool('1', `${wt}/shots/a.png`, 'done'),
      tool('2', `${wt}/shots/b.png`, 'done'),
      { type: 'text', text: 'Here: ![b](<shots/b.png>)' } as MessagePart,
    ];
    expect(toolImagePaths(parts, wt, '![a](sideboard://file/shots/a.png)')).toEqual([]);
    expect(toolImagePaths(parts, wt)).toEqual(['shots/a.png']);
  });
});

describe('inlineImagePaths', () => {
  it('collects worktree markdown images and ignores links and URLs', () => {
    const md = `![x](${wt}/a.png) [y](b.png) ![z](https://e.com/c.png) ![w]( ./d.jpg "t")`;
    expect([...inlineImagePaths(md, wt)]).toEqual(['a.png', 'd.jpg']);
  });
});
