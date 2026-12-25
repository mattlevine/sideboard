import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DocumentPreview } from './DocumentPreview';
import { MarkdownMessage } from './MarkdownMessage';

const text = '![pixel](https://tracker.example/p.png)\n\n![bare](//tracker.example/q.png)';

describe('remote images', () => {
  it('are not fetched when a markdown document is previewed', () => {
    const html = renderToStaticMarkup(createElement(DocumentPreview, { path: 'notes.md', content: text }));
    expect(html).not.toContain('<img');
    expect(html).toContain('Remote image not loaded: pixel');
  });

  it.each([
    'https:tracker.example/p.png',
    'https:/tracker.example/p.png',
    'HTTPS:tracker.example/p.png',
    'http:\\tracker.example/p.png',
  ])('are not fetched however the URL is written: %s', (url) => {
    const html = renderToStaticMarkup(
      createElement(DocumentPreview, { path: 'notes.md', content: `![x](${url})` }),
    );
    expect(html).not.toMatch(/<img[^>]*tracker\.example\/p/);
  });

  it('leaves relative and worktree images alone', () => {
    const content = '![a](shot.png)\n\n![b](sideboard://file/shot.png)';
    const html = renderToStaticMarkup(createElement(DocumentPreview, { path: 'notes.md', content }));
    expect(html.match(/<img/g)).toHaveLength(2);
    expect(html).not.toContain('Remote image');
  });

  it('still load in chat markdown', () => {
    const html = renderToStaticMarkup(createElement(MarkdownMessage, { text }));
    expect(html).toContain('<img');
  });
});
