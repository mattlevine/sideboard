import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudRow, MacCloudStatus } from '@sideboard-ai/core';
import { rowDocId } from '@sideboard/cloud-docs';
import { CloudDocModal } from './CloudDocModal';
import { NeedsYouCloudRows } from './NeedsYouCloudRows';
import { CloudShownList } from './NeedsYouCloudShown';

const status = { view: { kind: 'none' } } as MacCloudStatus;
// The row, as the journal has it: ids only.
const chat = { chatId: 'c', docs: [{ id: rowDocId('artifact:r'), kind: 'artifact' as const }], notes: [{ id: 'n', reason: 'blocked' as const }] } as unknown as CloudRow['chats'][string];
const row = { workspaceId: 'ws-a', title: 'Cloud work', chats: { c: chat }, asks: {}, answered: {} } as unknown as CloudRow & { answered: Record<string, string> };

describe('what a cloud chat presented, on the Mac', () => {
  it('lists what the row names before its titles are read', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloudRows, { status, rows: [row], refresh: () => {} }));
    expect(html).toContain('<button type="button" disabled="">Artifact</button>');
    expect(html).toContain('For your orchestrator: a note in the chat');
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

  it('shows cloud HTML in a frame that runs no script and loads nothing', () => {
    const html = renderToStaticMarkup(createElement(CloudDocModal, { doc: { id: 'artifact:r', kind: 'artifact', title: 'Report', type: 'html', content: '<script>x()</script>' }, onClose: () => {} }));
    expect(html).toContain('sandbox=""');
    expect(html).toContain('default-src &#x27;none&#x27;');
    // Only inside the frame's document, escaped: never as markup of this window.
    expect(html).not.toContain('<script>');
  });
});
