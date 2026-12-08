import { describe, expect, it } from 'vitest';
import type { MessagePart, ThreadMessage } from '../types/thread.js';
import { inlineImagePaths, latestTurnImagePath, toolImagePaths, worktreeImagePath } from './tool-images.js';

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

  it('returns nothing without parts', () => {
    expect(toolImagePaths(undefined, wt)).toEqual([]);
  });
});

describe('worktreeImagePath', () => {
  it('accepts sideboard links, relative paths, and absolute paths inside the worktree', () => {
    expect(worktreeImagePath('sideboard://file/a/b.png', wt)).toBe('a/b.png');
    expect(worktreeImagePath('sideboard://file/docs/a%20b.webp#L1', wt)).toBe('docs/a b.webp');
    expect(worktreeImagePath('shots/a%20b.png', wt)).toBe('shots/a b.png');
    expect(worktreeImagePath('./shot.jpg?x=1', wt)).toBe('shot.jpg');
    expect(worktreeImagePath(`${wt}/x.png`, `${wt}/`)).toBe('x.png');
  });

  it('rejects URLs, escapes, outside paths, and non-images', () => {
    expect(worktreeImagePath('sideboard://file/../etc/passwd.png', wt)).toBeNull();
    expect(worktreeImagePath('sideboard://file/apps/a.ts', wt)).toBeNull();
    expect(worktreeImagePath('file:///Users/me/ws/repo/a.png', wt)).toBeNull();
    expect(worktreeImagePath('/tmp/a.png', wt)).toBeNull();
    expect(worktreeImagePath('~/a.png', wt)).toBeNull();
    expect(worktreeImagePath('a/../../b.png', wt)).toBeNull();
  });
});

describe('inlineImagePaths', () => {
  it('collects worktree markdown images and ignores links and URLs', () => {
    const md = `![x](${wt}/a.png) [y](b.png) ![z](https://e.com/c.png) ![w]( ./d.jpg "t")`;
    expect([...inlineImagePaths(md, wt)]).toEqual(['a.png', 'd.jpg']);
  });
});

describe('latestTurnImagePath', () => {
  const user = (text: string, origin?: 'continue'): ThreadMessage => ({
    role: 'user',
    text,
    ts: 't',
    ...(origin ? { origin } : {}),
  });
  const agent = (parts: MessagePart[], text = ''): ThreadMessage => ({ role: 'agent', text, parts, ts: 't' });

  it('returns the last image a tool touched since the person last spoke', () => {
    const messages = [
      user('first'),
      agent([tool('1', `${wt}/old.png`, 'done')]),
      user('second'),
      agent([tool('2', `${wt}/.context/cli/a.png`, 'done')]),
      user('keep going', 'continue'),
      agent([tool('3', `${wt}/.context/cli/b.png`, 'done'), tool('4', `${wt}/src/x.ts`, 'done')]),
    ];
    expect(latestTurnImagePath(messages, wt)).toBe('.context/cli/b.png');
  });

  it('does not reach back to an older turn', () => {
    const messages = [
      user('first'),
      agent([tool('1', `${wt}/old.png`, 'done')]),
      user('second'),
      agent([tool('2', `${wt}/src/x.ts`, 'done')], 'Which one?'),
    ];
    expect(latestTurnImagePath(messages, wt)).toBeNull();
  });

  it('keeps an image the reply draws inline (Needs you never renders the reply)', () => {
    const messages = [
      user('go'),
      agent([tool('1', `${wt}/shots/a.png`, 'done')]),
      agent([tool('2', `${wt}/shots/b.png`, 'done')], 'Here: ![b](shots/b.png)'),
    ];
    expect(latestTurnImagePath(messages, wt)).toBe('shots/b.png');
  });

  it('counts a re-touched path at its last touch', () => {
    const messages = [
      user('go'),
      agent([
        tool('1', `${wt}/shot.png`, 'done'),
        tool('2', `${wt}/other.png`, 'done'),
        tool('3', `${wt}/shot.png`, 'done'),
      ]),
    ];
    expect(latestTurnImagePath(messages, wt)).toBe('shot.png');
  });

  it('ignores a running or failed tool', () => {
    const messages = [
      user('go'),
      agent([tool('1', `${wt}/a.png`, 'done'), tool('2', `${wt}/b.png`, 'running'), tool('3', `${wt}/c.png`, 'error')]),
    ];
    expect(latestTurnImagePath(messages, wt)).toBe('a.png');
  });

  it('returns null without messages', () => {
    expect(latestTurnImagePath(undefined, wt)).toBeNull();
    expect(latestTurnImagePath([], wt)).toBeNull();
  });
});
