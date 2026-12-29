import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudRow, MacCloudStatus } from '@sideboard-ai/core';
import { rowDocId } from '@sideboard/cloud-docs';
import { CloudDocModal } from './CloudDocModal';
import { MarkdownMessage } from './MarkdownMessage';
import { NeedsYouCloudRows } from './NeedsYouCloudRows';
import { CloudShownList } from './NeedsYouCloudShown';

const status = { view: { kind: 'none' } } as MacCloudStatus;
// The row, as the journal has it: ids only.
const chat = { chatId: 'c', docs: [{ id: rowDocId('artifact:r'), kind: 'artifact' as const }], notes: [{ id: 'n', reason: 'blocked' as const }] } as unknown as CloudRow['chats'][string];
// Cloud-only work is listed while it has something to answer.
const asks = { q: { askId: 'q', chatId: 'c', header: 'Ship it?', options: [], resolvedBy: null, answer: null, at: 1, resolvedAt: null } };
const row = { workspaceId: 'ws-a', title: 'Cloud work', chats: { c: chat }, asks, answered: {} } as unknown as CloudRow & { answered: Record<string, string> };

describe('what a cloud chat presented, on the Mac', () => {
  it('lists what the row names before its titles are read', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloudRows, { status, rows: [row], refresh: () => {} }));
    expect(html).toContain('<button type="button" disabled="">Artifact</button>');
    expect(html).toContain('For your orchestrator: a note in the chat');
  });

  it('lists nothing once it has nothing to answer, or for a chat this Mac has', () => {
    for (const quiet of [{ ...row, asks: {} }, { ...row, own: { c: 'thread-1' } }]) {
      expect(renderToStaticMarkup(createElement(NeedsYouCloudRows, { status, rows: [quiet], refresh: () => {} }))).toBe('');
    }
  });

  it('shows the titles and notes read from the chat', () => {
    const shown = { docs: [{ id: 'artifact:r', kind: 'artifact' as const, title: 'Report', type: 'markdown' as const, content: 'x' }], notes: [{ id: 'n', reason: 'blocked' as const, message: 'No bucket access' }] };
    const html = renderToStaticMarkup(createElement(CloudShownList, { chat, shown, onOpen: () => {} }));
    expect(html).toContain('>Report</button>');
    expect(html).toContain('For your orchestrator: No bucket access');
  });

  it('loads no remote image from a cloud document', () => {
    const doc = { id: 'artifact:r', kind: 'artifact' as const, title: 'Report', type: 'markdown' as const, content: '![tracker](https://example.com/who-opened.png)' };
    const html = renderToStaticMarkup(createElement(CloudDocModal, { doc, onClose: () => {} }));
    expect(html).not.toContain('<img');
    expect(html).toContain('Remote image not loaded: tracker');
  });

  it('draws no diagram in a cloud document, however its fence is written', () => {
    const chart = 'flowchart LR\n  A@{ "img": "https:example.com/x.png" }';
    for (const content of [`\`\`\`mermaid\n${chart}\n\`\`\``, `\`\`\`&#109;ermaid\n${chart}\n\`\`\``, `- \`\`\`mermaid\n  ${chart.replace('\n', '\n  ')}\n  \`\`\``]) {
      const doc = { id: 'artifact:r', kind: 'artifact' as const, title: 'Report', type: 'markdown' as const, content };
      // The same markdown is a diagram elsewhere, so this is the flag and not the parser.
      expect(renderToStaticMarkup(createElement(MarkdownMessage, { text: content }))).toContain('md-mermaid');
      const html = renderToStaticMarkup(createElement(CloudDocModal, { doc, onClose: () => {} }));
      expect(html).not.toContain('md-mermaid');
      expect(html).toContain('flowchart');
    }
  });

  it('shows cloud HTML in a frame that runs no script and loads nothing', () => {
    const html = renderToStaticMarkup(createElement(CloudDocModal, { doc: { id: 'artifact:r', kind: 'artifact', title: 'Report', type: 'html', content: '<script>x()</script>' }, onClose: () => {} }));
    expect(html).toContain('sandbox=""');
    expect(html).toContain('default-src &#x27;none&#x27;');
    // Only inside the frame's document, escaped: never as markup of this window.
    expect(html).not.toContain('<script>');
  });
});
