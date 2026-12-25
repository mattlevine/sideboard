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

  it('still load in chat markdown', () => {
    const html = renderToStaticMarkup(createElement(MarkdownMessage, { text }));
    expect(html).toContain('<img');
  });
});
