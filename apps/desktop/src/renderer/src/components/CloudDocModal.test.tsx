import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudRow, MacCloudStatus } from '@sideboard-ai/core';
import { CloudDocModal } from './CloudDocModal';
import { NeedsYouCloudRows } from './NeedsYouCloudRows';

const status = { view: { kind: 'none' } } as MacCloudStatus;
const row = {
  workspaceId: 'ws-a',
  title: 'Cloud work',
  chats: { c: { chatId: 'c', docs: [{ id: 'artifact:r', kind: 'artifact', title: 'Report' }], notes: [{ id: 'n', reason: 'blocked', message: 'No bucket access' }] } },
  asks: {},
  answered: {},
} as unknown as CloudRow & { answered: Record<string, string> };

describe('what a cloud chat presented, on the Mac', () => {
  it('lists its documents and its note on the workspace’s row', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloudRows, { status, rows: [row], refresh: () => {} }));
    expect(html).toContain('>Report</button>');
    expect(html).toContain('For your orchestrator: No bucket access');
  });

  it('shows cloud HTML in a frame that runs no script and loads nothing', () => {
    const html = renderToStaticMarkup(createElement(CloudDocModal, { doc: { id: 'artifact:r', kind: 'artifact', title: 'Report', type: 'html', content: '<script>x()</script>' }, onClose: () => {} }));
    expect(html).toContain('sandbox=""');
    expect(html).toContain('default-src &#x27;none&#x27;');
    // Only inside the frame's document, escaped: never as markup of this window.
    expect(html).not.toContain('<script>');
  });

  it('opens the Files pane itself for a files request', () => {
    const doc = { id: 'files:f', kind: 'files' as const, title: 'Files', type: 'markdown' as const, content: 'note', files: { datasource: 'brightsy' as const, path: '/docs' } };
    const html = renderToStaticMarkup(createElement(CloudDocModal, { doc, onClose: () => {} }));
    expect(html).toContain('class="cloud-doc-files"');
    expect(html).toContain('Loading files');
    expect(html).not.toContain('note');
  });
});
