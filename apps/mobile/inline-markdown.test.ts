import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { bulletLines, parseInlineRuns } from './inline-markdown';
import { taskListPlugin } from './task-lists';

const require = createRequire(new URL('./package.json', import.meta.url));
const MarkdownIt = createRequire(require.resolve('react-native-markdown-display'))('markdown-it');

/** Same options as chatMarkdown in chat-markdown.ts. */
const markdown = MarkdownIt({ typographer: true, linkify: true }).use(taskListPlugin);

const runs = (source: string) => parseInlineRuns(markdown, source);

describe('ask inline markdown on the phone', () => {
  it('leaves plain text as one run', () => {
    expect(runs('Ship it now')).toEqual([{ text: 'Ship it now' }]);
  });

  it('styles code spans, bold, italics, and strikethrough', () => {
    expect(runs('Run `pnpm test` **first**, then *maybe* ~~skip~~')).toEqual([
      { text: 'Run ' },
      { text: 'pnpm test', code: true },
      { text: ' ' },
      { text: 'first', bold: true },
      { text: ', then ' },
      { text: 'maybe', italic: true },
      { text: ' ' },
      { text: 'skip', strike: true },
    ]);
  });

  it('keeps a link as link text with its href', () => {
    expect(runs('See [the PR](https://github.com/o/r/pull/1) for **why**')).toEqual([
      { text: 'See ' },
      { text: 'the PR', href: 'https://github.com/o/r/pull/1' },
      { text: ' for ' },
      { text: 'why', bold: true },
    ]);
  });

  it('turns bullet lines into "• " and keeps line breaks', () => {
    expect(bulletLines('Pick one:\n- `a`\n* b')).toBe('Pick one:\n• `a`\n• b');
    expect(runs('Pick one:\n- `a`\n- b')).toEqual([
      { text: 'Pick one:\n• ' },
      { text: 'a', code: true },
      { text: '\n• b' },
    ]);
  });
});
