import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PeerNote } from '@sideboard-ai/core';
import { PeerNoteLine } from './PeerNoteLine';
import { NOOP_CHAT_PREVIEW } from '../lib/chat-preview-context';

describe('PeerNoteLine', () => {
  it('names the sender as a link and says whether it was read', () => {
    const note: PeerNote = { id: 'n1', fromId: 'docs', fromTitle: 'Docs cleanup', text: 'Heads-up: renaming relay.ts', ts: '2026-12-04T10:00:00.000Z' };
    const html = renderToStaticMarkup(createElement(PeerNoteLine, { note, preview: NOOP_CHAT_PREVIEW }));
    expect(html).toContain('Note from');
    expect(html).toContain('Docs cleanup orchestrator');
    expect(html).toContain('Heads-up: renaming relay.ts');
    expect(html).toContain('waiting for the next turn');
    const read = renderToStaticMarkup(
      createElement(PeerNoteLine, { note: { ...note, deliveredAt: '2026-12-04T10:05:00.000Z' }, preview: NOOP_CHAT_PREVIEW }),
    );
    expect(read).toContain('read on its next turn');
  });
});
